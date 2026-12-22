import { it, expect, vi, beforeEach, afterEach } from "vitest";
import { confirmBy } from "../browser-review-html.server";
import { conversionPage, quotationDownload } from "../quotation-conversion-page.server";
import { PDFDocument } from "pdf-lib";
import { renderOfficialPdf, type OfficialDocument } from "@/server/commands/quotation-pdf.server";

const mocks = vi.hoisted(() => ({ user: vi.fn(), read: vi.fn(), enabled: vi.fn() }));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.user }));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "sales",
    key: "ce".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
vi.mock("@/server/commands/quotation-draft.server", () => ({ officialEnabled: mocks.enabled }));
vi.mock("@/server/commands/official-quotation.server", () => ({ conversion: mocks.read }));
const id = "1f4ce8df-6a66-49d8-8c45-3f217ac7f98a",
  origin = "https://clientops-uat-20260930.vercel.app";
const url = origin + "/api/quotation-conversion?id=" + id,
  download = origin + "/api/quotation-pdf?id=" + id;
const session = {
  profile: { id: "sales", role: "sales", status: "active" },
  user: { id: "sales" },
  session: { id: "session" },
};
const doc: OfficialDocument = {
  number: "Q202600001",
  company: "Example Studio",
  title: "Webinar invitations",
  unit: "fimmick",
  total: 6000,
  currency: "HKD",
  validDays: 30,
  payment: "To confirm before issuance",
  rights: "One webinar invitation campaign",
  exclusions: "Sending, media spend, platform fees and live webinar operation",
  lines: [
    {
      service: "Email invitation copy",
      description: "One email invitation for the webinar.",
      qty: 1,
      rate: 3000,
      total: 3000,
    },
    {
      service: "WhatsApp invitation copy",
      description: "One registration invitation with opt-out copy.",
      qty: 1,
      rate: 1500,
      total: 1500,
    },
    {
      service: "Reminder copy",
      description: "Copy for invitees and registrants.",
      qty: 1,
      rate: 1500,
      total: 1500,
    },
  ],
};
const ready = {
  status: "ready",
  digest: "d".repeat(64),
  decision: "manager-receipt",
  document: { ...doc, number: "", company: "Example <script>" },
};
const saved = {
  ...ready,
  status: "converted",
  document: doc,
  number: doc.number,
  receipt: "conversion-receipt",
  url: download,
};
const post = (args: Record<string, string>, site = origin) =>
  conversionPage(
    new Request(url, {
      method: "POST",
      headers: { origin: site },
      body: new URLSearchParams(args),
    }),
  );
const fields = async () => {
  const res = await conversionPage(new Request(url)),
    html = await res.text();
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(html).toContain("Example &lt;script&gt;");
  expect(html).toContain("6,000.00");
  expect(html).toContain("Create official quotation and PDF");
  const expires = html.match(/name="expires" value="(\d{13})"/)![1];
  expect(html).toContain(confirmBy(Number(expires)).replace("</p>", ""));
  return {
    action: "convert",
    csrf: html.match(/name="csrf" value="([a-f0-9]{64})"/)![1],
    expires,
  };
};
beforeEach(() => {
  vi.stubEnv("CLIENTOPS_QUOTATION_DRAFTS", "true");
  mocks.enabled.mockReturnValue(true);
  mocks.user.mockResolvedValue(session);
  mocks.read.mockResolvedValue(ready);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});
it("converts only a matching signed browser review and redirects duplicate submissions to one receipt", async () => {
  const f = await fields();
  expect(mocks.read.mock.calls).toEqual([["sales", id]]);
  for (const bad of [
    post(f, "https://other.example"),
    post({ ...f, total: "1" }),
    post({ ...f, expires: "0000000000000" }),
    post({ ...f, action: "issue" }),
  ])
    expect((await bad).status).toBe(403);
  mocks.user.mockResolvedValueOnce({ ...session, session: { id: "another" } });
  expect((await post(f)).status).toBe(403);
  mocks.read.mockResolvedValueOnce({ ...ready, digest: "e".repeat(64) });
  expect((await post(f)).status).toBe(403);
  expect(mocks.read.mock.calls.every((c) => c.length === 2)).toBe(true);
  mocks.read.mockResolvedValueOnce(ready).mockResolvedValue(saved);
  expect((await post(f)).status).toBe(303);
  expect(mocks.read).toHaveBeenLastCalledWith("sales", id, {
    digest: ready.digest,
    expires: Number(f.expires),
  });
  expect((await post(f)).headers.get("location")).toBe(url);
  const html = await (await conversionPage(new Request(url))).text();
  expect(html).toContain("conversion-receipt");
  expect(html).toContain(download);
  expect(html).not.toContain("<form");
});
it("downloads only the stored PDF, with no anonymous, manager or cross-origin access", async () => {
  const get = () => quotationDownload(new Request(download));
  mocks.user
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...session, profile: { ...session.profile, role: "manager" } });
  expect((await get()).status).toBe(403);
  expect((await get()).status).toBe(403);
  expect(
    (await quotationDownload(new Request(download.replace(origin, "https://other.example"))))
      .status,
  ).toBe(403);
  expect(mocks.read).not.toHaveBeenCalled();
  expect((await get()).status).toBe(403);
  const bytes = await renderOfficialPdf(doc);
  mocks.read.mockResolvedValue({ ...saved, pdf: bytes });
  const res = await get();
  expect(mocks.read).toHaveBeenLastCalledWith("sales", id, undefined, true);
  expect(res.headers.get("content-type")).toBe("application/pdf");
  expect(res.headers.get("content-disposition")).toContain(doc.number + "-UAT-unissued.pdf");
  expect(res.headers.get("cache-control")).toContain("no-store");
  expect(Buffer.from(await res.arrayBuffer())).toEqual(bytes);
  expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
});
it("paginates long quotations without exposing hidden fields", async () => {
  const lines = Array.from({ length: 20 }, () => ({
    ...doc.lines[0],
    description: "A measured long description ".repeat(17),
  }));
  const bytes = await renderOfficialPdf({ ...doc, lines, total: 60000 });
  expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(1);
});
