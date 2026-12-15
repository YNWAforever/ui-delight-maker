import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { guidedOutcomePage, guidedSendPage } from "../guided-quotation-followthrough-page.server";

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  sendReview: vi.fn(),
  send: vi.fn(),
  outcomeReview: vi.fn(),
  outcome: vi.fn(),
}));
vi.mock("@/lib/auth/neon-auth.server", () => ({ getNeonAuthSession: mocks.session }));
vi.mock("../lead-draft-access.server", () => ({
  leadConfig: () => ({
    owner: "owner",
    key: "cd".repeat(32),
    origin: "https://clientops-uat-20260930.vercel.app",
  }),
}));
vi.mock("@/server/commands/guided-quotation-followthrough.server", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/server/commands/guided-quotation-followthrough.server")
    >();
  return {
    ...actual,
    followthroughEnabled: () => true,
    sendReview: mocks.sendReview,
    recordManualSend: mocks.send,
    outcomeReview: mocks.outcomeReview,
    recordQuotationOutcome: mocks.outcome,
  };
});

const id = "1f4ce8df-6a66-49d8-8c45-3f217ac7f98a";
const session = {
  profile: { id: "owner", role: "sales", status: "active" },
  user: { id: "owner" },
  session: { id: "browser" },
};
const origin = "https://clientops-uat-20260930.vercel.app",
  sendUrl = origin + "/api/guided-quotation-send?id=" + id,
  outcomeUrl = origin + "/api/guided-quotation-outcome?id=" + id;
const quote = {
  quoteId: id,
  version: 1,
  versionId: "version",
  receipt: "issuance-receipt",
  reviewDigest: "ef".repeat(32),
  briefId: "brief",
  number: "Q202600198",
  document: {
    company: "Example Studio",
    title: "Webinar registration campaign",
    currency: "HKD",
    total: 4800,
    validity: "Valid until 31 December 2026",
  },
  validUntil: "2026-12-31",
  at: "2026-12-15T01:00:00.000Z",
  current: true,
};
const sendReview = {
  status: "ready",
  quote,
  existing: null,
  canCorrect: false,
  defaultFollowUpDate: "2026-12-17",
  earliestSentAt: quote.at,
};
const sendResult = {
  status: "recorded",
  sendId: "send",
  receiptId: "send-receipt",
  channel: "email",
  reportedSentAt: "2026-12-15T02:15:00.000Z",
  followUpTaskId: "task",
  followUpDate: "2026-12-17",
};
const outcomeReview = {
  status: "ready",
  quote,
  send: {
    id: "send",
    channel: "email",
    reported_sent_at: sendResult.reportedSentAt,
    external_reference: null,
    receipt_id: sendResult.receiptId,
    created_at: sendResult.reportedSentAt,
    superseded_at: null,
  },
  outcomes: [],
  latest: null,
  correctable: false,
  followup: { id: "follow", task_id: "task", due_date: "2026-12-17", last_outcome_id: null },
  defaultFollowUpDate: "2026-12-17",
};
const outcomeResult = {
  status: "recorded",
  outcomeId: "outcome",
  receiptId: "outcome-receipt",
  kind: "no_response",
  nextFollowUpDate: "2026-12-18",
  followUpTaskId: "task",
};

function fields(html: string) {
  return {
    csrf: html.match(/name="csrf" value="([a-f0-9]{64})"/)![1],
    review_id: html.match(/name="review_id" value="([0-9a-f-]{36})"/)![1],
    expires: html.match(/name="expires" value="(\d{13})"/)![1],
    binding: html.match(/name="binding" value="([^"]+)"/)![1],
  };
}
async function submit(url: string, data: Record<string, string>, source = origin) {
  return (url.includes("-send") ? guidedSendPage : guidedOutcomePage)(
    new Request(url, {
      method: "POST",
      body: new URLSearchParams({ action: "record", ...data }),
      headers: { origin: source },
    }),
  );
}
beforeEach(() => {
  mocks.session.mockResolvedValue(session);
  mocks.sendReview.mockResolvedValue(sendReview);
  mocks.send.mockResolvedValue(sendResult);
  mocks.outcomeReview.mockResolvedValue(outcomeReview);
  mocks.outcome.mockResolvedValue(outcomeResult);
});
afterEach(() => vi.resetAllMocks());

it("records an exact signed send and follow-up once", async () => {
  const html = await (await guidedSendPage(new Request(sendUrl))).text();
  expect(html).toContain("Sent recorded by Sales");
  expect(html).toContain("Q202600198");
  const proof = fields(html);
  const body = {
    ...proof,
    channel: "email",
    sent_date: "2026-12-15",
    sent_time: "10:15",
    follow_up_date: "2026-12-17",
    reference: "UAT-thread",
  };
  expect((await submit(sendUrl, { ...body, csrf: "0".repeat(64) })).status).toBe(403);
  expect((await submit(sendUrl, body, "https://other.example")).status).toBe(403);
  expect((await submit(sendUrl, { ...body, binding: "wrong" })).status).toBe(403);
  mocks.sendReview.mockResolvedValueOnce({
    ...sendReview,
    quote: { ...quote, versionId: "replacement" },
  });
  expect((await submit(sendUrl, body)).status).toBe(403);
  mocks.sendReview.mockResolvedValueOnce({
    ...sendReview,
    quote: { ...quote, reviewDigest: "ab".repeat(32) },
  });
  expect((await submit(sendUrl, body)).status).toBe(403);
  mocks.session.mockResolvedValueOnce({ ...session, session: { id: "changed" } });
  expect((await submit(sendUrl, body)).status).toBe(403);
  const response = await submit(sendUrl, body);
  expect(response.status).toBe(303);
  expect(mocks.send).toHaveBeenCalledWith("owner", id, {
    channel: "email",
    reportedSentAt: "2026-12-15T02:15:00.000Z",
    followUpDate: "2026-12-17",
    externalReference: "UAT-thread",
    correction: false,
    expectedSendId: "none",
    review: { digest: quote.reviewDigest, expires: Number(proof.expires) },
    idempotencyKey: proof.review_id,
  });
  mocks.sendReview.mockResolvedValue({
    ...sendReview,
    existing: { ...outcomeReview.send },
    followup: { due_date: "2026-12-17", task_id: "task" },
  });
  const receipt = await (await guidedSendPage(new Request(sendUrl))).text();
  expect(receipt).toContain("send-receipt");
  expect(receipt).toContain("2026-12-17");
  const repeated = await submit(sendUrl, body);
  expect(repeated.status).toBe(303);
  expect(repeated.headers.get("location")).toBe(sendUrl);
  expect(mocks.send.mock.calls[1]).toEqual(mocks.send.mock.calls[0]);
});

it("shows the receipt after no response and resubmits the original review on retry", async () => {
  const html = await (await guidedOutcomePage(new Request(outcomeUrl))).text();
  const body = {
    ...fields(html),
    kind: "no_response",
    next_follow_up_date: "2026-12-18",
    summary: "",
    correction: "false",
    previous_outcome: "",
  };
  const response = await submit(outcomeUrl, body);
  expect(response.status).toBe(303);
  const latest = {
    id: "5ad59948-2843-4551-9e88-d3403d7e789d",
    send_id: "send",
    kind: "no_response",
    summary: null,
    next_follow_up_date: "2026-12-18",
    is_correction: false,
    receipt_id: "outcome-receipt",
    created_at: "2026-12-15T03:00:00.000Z",
  };
  mocks.outcomeReview.mockResolvedValue({
    ...outcomeReview,
    latest,
    outcomes: [latest],
    followup: { ...outcomeReview.followup, due_date: "2026-12-18", last_outcome_id: latest.id },
  });
  const receipt = await (
    await guidedOutcomePage(new Request(response.headers.get("location")!))
  ).text();
  expect(receipt).toContain("outcome-receipt");
  expect(receipt).toContain("2026-12-18");
  expect(receipt).toContain(`correct=${latest.id}`);
  expect(receipt).toContain('name="kind"');
  expect((await submit(outcomeUrl, body)).status).toBe(303);
  expect(mocks.outcome.mock.calls[1]).toEqual(mocks.outcome.mock.calls[0]);
  const forgedCorrection = {
    ...body,
    ...fields(receipt),
    correction: "true",
    previous_outcome: latest.id,
  };
  expect((await submit(outcomeUrl, forgedCorrection)).status).toBe(403);
});

it("records one client outcome and keeps terminal outcomes distinct from acceptance", async () => {
  const html = await (await guidedOutcomePage(new Request(outcomeUrl))).text();
  expect(html).toContain("Awaiting client response");
  expect(html).toContain("Client indicated acceptance");
  const proof = fields(html);
  const body = {
    ...proof,
    kind: "no_response",
    next_follow_up_date: "2026-12-18",
    summary: "",
    correction: "false",
    previous_outcome: "",
  };
  const response = await submit(outcomeUrl, body);
  expect(response.status).toBe(303);
  expect(mocks.outcome).toHaveBeenCalledWith("owner", id, {
    kind: "no_response",
    nextFollowUpDate: "2026-12-18",
    summary: undefined,
    previousOutcomeId: undefined,
    correction: false,
    expectedSendId: "send",
    expectedOutcomeId: "none",
    review: { digest: quote.reviewDigest, expires: Number(proof.expires) },
    idempotencyKey: proof.review_id,
  });
  const accepted = {
    id: "outcome",
    send_id: "send",
    kind: "client_indicated_acceptance",
    summary: null,
    next_follow_up_date: null,
    is_correction: false,
    receipt_id: "outcome-receipt",
    created_at: "2026-12-15T03:00:00.000Z",
  };
  mocks.outcomeReview.mockResolvedValue({
    ...outcomeReview,
    outcomes: [accepted],
    latest: accepted,
  });
  const receipt = await (await guidedOutcomePage(new Request(outcomeUrl))).text();
  expect(receipt).toContain("Accounting verification required");
  expect(receipt).toContain("outcome-receipt");
  expect(receipt).not.toContain("Client accepted</strong>");
});

it("clears terminal follow-up dates and reopens contact reconciliation", async () => {
  const html = await (await guidedOutcomePage(new Request(outcomeUrl))).text();
  const proof = fields(html);
  const response = await submit(outcomeUrl, {
    ...proof,
    kind: "changes_requested",
    next_follow_up_date: "2026-12-18",
    summary: "Please revise the webinar schedule.",
    correction: "false",
    previous_outcome: "",
  });
  expect(response.status).toBe(303);
  expect(mocks.outcome).toHaveBeenCalledWith(
    "owner",
    id,
    expect.objectContaining({
      kind: "changes_requested",
      summary: "Please revise the webinar schedule.",
      nextFollowUpDate: undefined,
      expectedSendId: "send",
      expectedOutcomeId: "none",
    }),
  );
  const wrong = {
    id: "wrong",
    send_id: "send",
    kind: "wrong_contact",
    summary: "Contact did not match.",
    next_follow_up_date: null,
    is_correction: false,
    receipt_id: "wrong-receipt",
    created_at: "2026-12-15T03:00:00.000Z",
  };
  mocks.outcomeReview.mockResolvedValue({ ...outcomeReview, outcomes: [wrong], latest: wrong });
  const recovery = await (await guidedOutcomePage(new Request(outcomeUrl))).text();
  expect(recovery).toContain('name="kind"');
  expect(recovery).toContain("Contact needs review");
  expect(recovery).toContain("wrong-receipt");
});
