import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PDFDocument } from "pdf-lib";
import { confirmBy } from "../browser-review-html.server";
import { guidedConversionPage, guidedQuotationDownload } from "../guided-quotation-pdf-page.server";
import { renderOfficialPdf, type OfficialDocument } from "@/server/commands/quotation-pdf.server";

const mocks = vi.hoisted(() => ({
  user: vi.fn(),
  read: vi.fn(),
  enabled: vi.fn(),
}));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.user }));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "sales",
    key: "ce".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
vi.mock("@/server/commands/guided-quotation-pdf.server", () => ({
  guidedQuotationPdfEnabled: mocks.enabled,
  guidedQuotationPdf: mocks.read,
}));
const id = "1f4ce8df-6a66-49d8-8c45-3f217ac7f98a",
  origin = "https://clientops-uat-20260930.vercel.app";
const url = origin + "/api/guided-quotation-conversion?id=" + id,
  download = origin + "/api/guided-quotation-pdf?id=" + id;
const session = {
  profile: { id: "sales", role: "sales", status: "active" },
  user: { id: "sales" },
  session: { id: "session" },
};
const doc: OfficialDocument = {
  number: "Q202600198",
  company: "Fictional <script> Studio",
  title: "December Lab WhatsApp campaign scope",
  unit: "fimmick",
  currency: "HKD",
  total: 900,
  validDays: 20000,
  validity: "Valid until 1 October 2099",
  payment: "30 days",
  rights: "Rehearsal use only",
  exclusions: "Sending and media spend",
  lines: [
    {
      service: "WhatsApp invitation",
      description: "Invitation copy",
      qty: 2,
      rate: 450,
      total: 900,
    },
  ],
};
const ready = {
  status: "ready",
  digest: "d".repeat(64),
  decision: "manager-receipt",
  number: doc.number,
  document: doc,
  url: download,
};
const saved = {
  ...ready,
  status: "converted",
  receipt: "pdf-conversion-receipt",
  officialStatus: "approved",
  issued: false,
};
const post = (args: Record<string, string>, site = origin) =>
  guidedConversionPage(
    new Request(url, {
      method: "POST",
      headers: { origin: site },
      body: new URLSearchParams(args),
    }),
  );
const fields = async () => {
  const response = await guidedConversionPage(new Request(url));
  const html = await response.text();
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(html).toContain("Fictional &lt;script&gt; Studio");
  expect(html).toContain("Valid until 1 October 2099");
  expect(html).toContain("UAT · Internal review");
  expect(html).toContain("Create official quotation PDF");
  expect(html).not.toContain("Fictional UAT rehearsal package");
  const expires = html.match(/name="expires" value="(\d{13})"/)![1];
  expect(html).toContain(confirmBy(Number(expires)).replace("</p>", ""));
  return {
    action: "convert",
    csrf: html.match(/name="csrf" value="([a-f0-9]{64})"/)![1],
    expires,
  };
};
beforeEach(() => {
  mocks.enabled.mockReturnValue(true);
  mocks.user.mockResolvedValue(session);
  mocks.read.mockResolvedValue(ready);
});
afterEach(() => {
  vi.resetAllMocks();
  vi.unstubAllEnvs();
});

it("creates only after the signed Sales browser confirms an unchanged approved quotation", async () => {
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
  expect(mocks.read.mock.calls.every((call) => call.length === 2)).toBe(true);
  mocks.read.mockResolvedValueOnce(ready).mockResolvedValue(saved);
  const created = await post(f);
  expect(created.status).toBe(303);
  expect(created.headers.get("location")).toBe(url);
  expect(mocks.read).toHaveBeenLastCalledWith("sales", id, {
    digest: ready.digest,
    expires: Number(f.expires),
  });
  const receipt = await (await guidedConversionPage(new Request(url))).text();
  expect(receipt).toContain("Official quotation PDF ready");
  expect(receipt).toContain("pdf-conversion-receipt");
  expect(receipt).toContain(download);
  expect(receipt).not.toContain('name="action"');
});

it("downloads only the stored PDF for the signed-in owner with no issuance headers or proof of sending", async () => {
  const get = () => guidedQuotationDownload(new Request(download));
  mocks.user
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ ...session, profile: { ...session.profile, role: "manager" } });
  expect((await get()).status).toBe(403);
  expect((await get()).status).toBe(403);
  expect(
    (await guidedQuotationDownload(new Request(download.replace(origin, "https://other.example"))))
      .status,
  ).toBe(403);
  expect((await guidedQuotationDownload(new Request(download, { method: "POST" }))).status).toBe(
    403,
  );
  expect(mocks.read).not.toHaveBeenCalled();
  const bytes = await renderOfficialPdf(doc);
  expect((await PDFDocument.load(bytes)).getPageCount()).toBe(1);
  mocks.read.mockResolvedValue({ ...saved, pdf: bytes });
  const response = await get();
  expect(mocks.read).toHaveBeenLastCalledWith("sales", id, undefined, true);
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/pdf");
  expect(response.headers.get("content-disposition")).toContain("Q202600198-UAT-unissued.pdf");
  expect(response.headers.get("cache-control")).toContain("no-store");
  expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes);
});

it("removes both links when the guided PDF flag is disabled", async () => {
  mocks.enabled.mockReturnValue(false);
  expect((await guidedConversionPage(new Request(url))).status).toBe(403);
  expect((await guidedQuotationDownload(new Request(download))).status).toBe(403);
  expect(mocks.read).not.toHaveBeenCalled();
});
