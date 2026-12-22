import { randomUUID } from "node:crypto";
import { escape as esc, reviewPage, signIn } from "./browser-review-html.server";
import { receiptRedirect } from "./sales-review-request.server";
import { guidedFollowthroughRequest } from "./guided-quotation-followthrough-request.server";
import {
  type QuotationOutcomeKind,
  outcomeReview,
  recordManualSend,
  recordQuotationOutcome,
  sendReview,
} from "@/server/commands/guided-quotation-followthrough.server";

const denied = (
  message = "Check your current Sales sign-in and ask Sasha to refresh the quotation.",
) =>
  reviewPage(403, "Quotation action unavailable", `<p>${esc(message)}</p>${signIn}`, "Quotation");
const money = (value: number) =>
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const localDate = (date = new Date()) =>
  new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Singapore",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(date);
const localTime = (date = new Date()) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Singapore",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(date);
const singaporeIso = (date: string, time: string) => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^\d{2}:\d{2}$/.test(time)) throw Error("Invalid time");
  return new Date(`${date}T${time}:00+08:00`).toISOString();
};
const proofFields = (proofToken: string, reviewId: string, expires: number, binding: string) =>
  `<input type="hidden" name="csrf" value="${proofToken}">
   <input type="hidden" name="review_id" value="${reviewId}">
   <input type="hidden" name="expires" value="${expires}">
   <input type="hidden" name="binding" value="${esc(binding)}">`;
function showReceipt(request: Request) {
  const url = new URL(request.url);
  url.searchParams.delete("correct");
  const response = receiptRedirect(request);
  response.headers.set("location", url.href);
  return response;
}
function reviewHeader(
  q: {
    number: string;
    document: { company: string; currency: string; total: number; validity?: string };
  },
  version?: number,
) {
  return `<h2>${esc(q.document.company)}</h2>
  <p>${esc(q.number)}${version ? ` · Version ${version}` : ""} · ${esc(q.document.currency)} ${money(q.document.total)}</p>
  <p>${esc(q.document.validity ?? "")}</p>`;
}
function sendReceipt(data: Awaited<ReturnType<typeof sendReview>>) {
  const existing = data.existing!;
  return `<p><strong>Sent recorded by Sales.</strong> This confirms the salesperson used the issued version. It is not delivery or client acceptance.</p>
  ${reviewHeader(data.quote, data.quote.version)}
  <dl><dt>Send receipt</dt><dd>${esc(existing.receipt_id)}</dd>
  <dt>Channel</dt><dd>${esc(existing.channel)}</dd>
  <dt>Reported sent</dt><dd>${esc(new Date(existing.reported_sent_at).toLocaleString("en-GB", { timeZone: "Asia/Singapore" }))} Singapore time</dd>
  ${data.followup ? `<dt>Follow-up</dt><dd>${esc(data.followup.due_date)}</dd><dt>Task</dt><dd>${esc(data.followup.task_id)}</dd>` : ""}</dl>`;
}

export async function guidedSendPage(request: Request) {
  try {
    const { id, owner, correct, form, proof, verify } = await guidedFollowthroughRequest(
      request,
      "send",
    );
    const data = await sendReview(owner, id);
    if (form) {
      const { reviewId, binding, expires } = verify(data.quote);
      // The original signed predecessor lets the command distinguish retries
      // from a different review that lost a race against this one.
      const result = await recordManualSend(owner, id, {
        channel: form.get("channel") as "email" | "whatsapp" | "other",
        reportedSentAt: singaporeIso(form.get("sent_date") ?? "", form.get("sent_time") ?? ""),
        followUpDate: form.get("follow_up_date") ?? "",
        externalReference: form.get("reference")?.trim() || undefined,
        correction: correct === "1",
        expectedSendId: binding,
        review: { digest: data.quote.reviewDigest, expires },
        idempotencyKey: reviewId,
      });
      if (result.status !== "recorded") return denied();
      return showReceipt(request);
    }
    if (correct && !data.canCorrect) return denied();
    if (data.existing && !(data.canCorrect && correct)) {
      return reviewPage(
        200,
        "Manual send recorded",
        `${sendReceipt(data)}${data.canCorrect ? `<p><a href="?id=${esc(id)}&correct=1">Correct send details</a></p>` : ""}`,
        "Sales-reported",
      );
    }
    const reviewId = randomUUID(),
      expires = Date.now() + 3600000,
      binding = data.existing?.id ?? "none",
      q = data.quote;
    return reviewPage(
      200,
      data.existing ? "Correct manual send" : "Record manual send and follow-up",
      `${reviewHeader(q, q.version)}
      <p>${esc(q.document.title)} · Issued ${esc(new Date(q.at).toLocaleString("en-GB", { timeZone: "Asia/Singapore" }))} Singapore time</p>
      <p><strong>Sent recorded by Sales.</strong> Confirm the exact file sent, then choose one follow-up date. This records a test entry only.</p>
      <form method="post">
        <label>Channel<select name="channel"><option value="email">Email</option><option value="whatsapp">WhatsApp</option><option value="other">Other manual channel</option></select></label>
        <label>Sent date<input type="date" name="sent_date" required value="${localDate()}"></label>
        <label>Sent time<input type="time" name="sent_time" required value="${localTime()}"></label>
        <label>Follow-up date<input type="date" name="follow_up_date" required min="${localDate()}" max="${esc(q.validUntil)}" value="${esc(data.defaultFollowUpDate)}"></label>
        <label>Optional thread reference<input name="reference" maxlength="120"></label>
        <button class="primary" name="action" value="record">${data.existing ? "Save corrected send" : "Record send and follow-up"}</button>
        ${proofFields(proof(q, reviewId, expires, binding), reviewId, expires, binding)}
      </form>`,
      "Sales · Test only",
    );
  } catch {
    return denied();
  }
}

const labels: Record<string, string> = {
  no_response: "No response",
  interested: "Interested or considering",
  changes_requested: "Changes requested",
  client_indicated_acceptance: "Client indicated acceptance",
  declined: "Declined or not proceeding",
  wrong_contact: "Wrong contact or evidence conflict",
};
function outcomeReceipt(data: Awaited<ReturnType<typeof outcomeReview>>) {
  const latest = data.latest!;
  return `<p><strong>${esc(labels[latest.kind] ?? latest.kind)}</strong></p>
  ${reviewHeader(data.quote, data.quote.version)}
  <dl><dt>Outcome receipt</dt><dd>${esc(latest.receipt_id)}</dd>
  <dt>Recorded</dt><dd>${esc(new Date(latest.created_at).toLocaleString("en-GB", { timeZone: "Asia/Singapore" }))} Singapore time</dd>
  ${latest.next_follow_up_date ? `<dt>Next follow-up</dt><dd>${esc(latest.next_follow_up_date)}</dd>` : ""}
  ${latest.summary ? `<dt>Shared factual note</dt><dd>${esc(latest.summary)}</dd>` : ""}</dl>
  ${latest.kind === "client_indicated_acceptance" ? "<p><strong>Accounting verification required.</strong> No job exists until Accounting verifies the client evidence.</p>" : ""}`;
}

export async function guidedOutcomePage(request: Request) {
  try {
    const { id, owner, correct, form, proof, verify } = await guidedFollowthroughRequest(
      request,
      "outcome",
    );
    const data = await outcomeReview(owner, id, correct);
    if (form) {
      const { reviewId, binding, expires } = verify(data.quote);
      const [expectedSendId, expectedOutcomeId] = binding.split(":");
      if (
        form.get("correction") !== String(!!correct) ||
        form.get("previous_outcome") !== (correct ?? "") ||
        (correct && correct !== expectedOutcomeId)
      )
        return denied();
      const kind = form.get("kind") as QuotationOutcomeKind;
      const continues = kind === "no_response" || kind === "interested";
      const result = await recordQuotationOutcome(owner, id, {
        kind,
        summary: form.get("summary")?.trim() || undefined,
        nextFollowUpDate: continues ? form.get("next_follow_up_date") || undefined : undefined,
        previousOutcomeId: correct,
        correction: !!correct,
        expectedSendId,
        expectedOutcomeId,
        review: { digest: data.quote.reviewDigest, expires },
        idempotencyKey: reviewId,
      });
      if (result.status !== "recorded") return denied();
      return showReceipt(request);
    }
    if (correct && !data.correctable) return denied();
    const latest = data.latest;
    const receipt = latest
      ? `${outcomeReceipt(data)}${data.correctable ? "" : `<p><a href="?id=${esc(id)}&correct=${esc(latest.id)}">Correct this outcome</a></p>`}`
      : "";
    const terminal =
      !!latest &&
      ["changes_requested", "client_indicated_acceptance", "declined"].includes(latest.kind);
    if (latest && !data.correctable && terminal) {
      return reviewPage(200, "Client outcome recorded", receipt, "Sales-reported");
    }
    const reviewId = randomUUID(),
      expires = Date.now() + 3600000,
      binding = `${data.send.id}:${latest?.id ?? "none"}`;
    return reviewPage(
      200,
      data.correctable
        ? "Correct client outcome"
        : latest
          ? "Client outcome recorded"
          : "Record client outcome",
      `${receipt || reviewHeader(data.quote, data.quote.version)}
      ${latest && !data.correctable ? "<h2>Record the next outcome</h2>" : ""}
      <p><strong>${latest?.kind === "wrong_contact" ? "Contact needs review" : "Awaiting client response · Sent recorded by Sales."}</strong> Use a short factual note. Omit client messages, addresses and attachments.</p>
      <form method="post">
        <label>Client outcome<select name="kind">
          <option value="no_response">No response</option><option value="interested">Interested or considering</option>
          <option value="changes_requested">Changes requested</option><option value="client_indicated_acceptance">Client indicated acceptance</option>
          <option value="declined">Declined or not proceeding</option><option value="wrong_contact">Wrong contact or evidence conflict</option>
        </select></label>
        <label>Next follow-up, when required<input type="date" name="next_follow_up_date" min="${localDate()}" max="${esc(data.quote.validUntil)}" value="${esc(data.correctable && latest ? (latest.next_follow_up_date ?? data.defaultFollowUpDate) : data.defaultFollowUpDate)}"></label>
        <label>Short factual note, when required<textarea name="summary" maxlength="1000"></textarea></label>
        <button class="primary" name="action" value="record">${data.correctable ? "Save correction" : "Record client outcome"}</button>
        ${proofFields(proof(data.quote, reviewId, expires, binding), reviewId, expires, binding)}
        <input type="hidden" name="correction" value="${data.correctable ? "true" : "false"}">
        <input type="hidden" name="previous_outcome" value="${esc(data.correctable && latest ? latest.id : "")}">
      </form>`,
      "Sales · Test only",
    );
  } catch {
    return denied("Record the manual send first or ask Sasha to refresh the quotation.");
  }
}
