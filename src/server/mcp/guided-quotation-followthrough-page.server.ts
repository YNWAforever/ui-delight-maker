import { randomUUID } from "node:crypto";
import { escape as esc, reviewPage } from "./browser-review-html.server";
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
) => reviewPage(403, "Quotation action unavailable", `<p>${esc(message)}</p>`, "Quotation");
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
  ${reviewHeader(data.quote)}
  <dl><dt>Send receipt</dt><dd>${esc(existing.receipt_id)}</dd>
  <dt>Channel</dt><dd>${esc(existing.channel)}</dd>
  <dt>Reported sent</dt><dd>${esc(new Date(existing.reported_sent_at).toLocaleString("en-GB", { timeZone: "Asia/Singapore" }))} Singapore time</dd>
  ${data.followup ? `<dt>Follow-up</dt><dd>${esc(data.followup.due_date)}</dd>` : ""}</dl>`;
}

export async function guidedSendPage(request: Request) {
  try {
    const { id, owner, correct, form, proof, verify } = await guidedFollowthroughRequest(
      request,
      "send",
    );
    const data = await sendReview(owner, id);
    if (form) {
      if (form.get("action") !== "record" || !/^\d{13}$/.test(form.get("expires") ?? ""))
        return denied();
      const reviewId = form.get("review_id") ?? "",
        expires = Number(form.get("expires")),
        binding = form.get("binding") ?? "";
      if (
        !/^[0-9a-f-]{36}$/.test(reviewId) ||
        !Number.isSafeInteger(expires) ||
        expires <= Date.now()
      )
        return denied();
      if (binding !== (data.existing?.id ?? "new")) return denied();
      verify(proof(reviewId + "." + expires + "." + binding));
      const result = await recordManualSend(owner, id, {
        channel: form.get("channel") as "email" | "whatsapp" | "other",
        reportedSentAt: singaporeIso(form.get("sent_date") ?? "", form.get("sent_time") ?? ""),
        followUpDate: form.get("follow_up_date") ?? "",
        externalReference: form.get("reference")?.trim() || undefined,
        correction: binding !== "new",
        expectedSendId: data.existing?.id ?? "none",
        idempotencyKey: reviewId,
      });
      if (result.status !== "recorded") return denied();
      return receiptRedirect(request);
    }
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
      binding = data.existing?.id ?? "new",
      q = data.quote;
    return reviewPage(
      200,
      data.existing ? "Correct manual send" : "Record manual send and follow-up",
      `${reviewHeader(q, q.version)}<p><strong>Sent recorded by Sales.</strong> Confirm the exact file sent, then choose one follow-up date. This action does not send a message, create a job or record client acceptance.</p>
      <form method="post">
        <label>Channel<select name="channel"><option value="email">Email</option><option value="whatsapp">WhatsApp</option><option value="other">Other manual channel</option></select></label>
        <label>Sent date<input type="date" name="sent_date" required value="${localDate()}"></label>
        <label>Sent time<input type="time" name="sent_time" required value="${localTime()}"></label>
        <label>Follow-up date<input type="date" name="follow_up_date" required min="${localDate()}" max="${esc(q.validUntil)}" value="${esc(data.defaultFollowUpDate)}"></label>
        <label>Optional thread reference<input name="reference" maxlength="120"></label>
        <button name="action" value="record">${data.existing ? "Save corrected send" : "Record send and follow-up"}</button>
        ${proofFields(proof(reviewId + "." + expires + "." + binding), reviewId, expires, binding)}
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
  ${reviewHeader(data.quote)}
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
      if (form.get("action") !== "record" || !/^\d{13}$/.test(form.get("expires") ?? ""))
        return denied();
      const reviewId = form.get("review_id") ?? "",
        expires = Number(form.get("expires")),
        binding = form.get("binding") ?? "";
      if (
        !/^[0-9a-f-]{36}$/.test(reviewId) ||
        !Number.isSafeInteger(expires) ||
        expires <= Date.now()
      )
        return denied();
      const expectedBinding =
        data.correctable && data.latest
          ? data.latest.id
          : `${data.send.id}:${data.latest?.id ?? "new"}`;
      if (binding !== expectedBinding) return denied();
      verify(proof(reviewId + "." + expires + "." + binding));
      const kind = form.get("kind") as QuotationOutcomeKind;
      const continues = kind === "no_response" || kind === "interested";
      const result = await recordQuotationOutcome(owner, id, {
        kind,
        summary: form.get("summary")?.trim() || undefined,
        nextFollowUpDate: continues ? form.get("next_follow_up_date") || undefined : undefined,
        previousOutcomeId: form.get("previous_outcome") || undefined,
        correction: form.get("correction") === "true",
        expectedSendId: data.send.id,
        expectedOutcomeId: data.latest?.id ?? "none",
        idempotencyKey: reviewId,
      });
      if (result.status !== "recorded") return denied();
      return receiptRedirect(request);
    }
    const latest = data.latest;
    const terminal =
      !!latest &&
      ["changes_requested", "client_indicated_acceptance", "declined"].includes(latest.kind);
    if (latest && !data.correctable && terminal) {
      return reviewPage(
        200,
        "Client outcome recorded",
        `${outcomeReceipt(data)}<p><a href="?id=${esc(id)}&correct=${esc(latest.id)}">Correct this outcome</a></p>`,
        "Sales-reported",
      );
    }
    const reviewId = randomUUID(),
      expires = Date.now() + 3600000,
      binding = data.correctable && latest ? latest.id : `${data.send.id}:${latest?.id ?? "new"}`;
    return reviewPage(
      200,
      data.correctable ? "Correct client outcome" : "Record client outcome",
      `${reviewHeader(data.quote)}
      <p><strong>Awaiting client response · Sent recorded by Sales.</strong> Record what the client communicated. Do not paste the client message, addresses or attachments.</p>
      <form method="post">
        <label>Client outcome<select name="kind">
          <option value="no_response">No response</option><option value="interested">Interested or considering</option>
          <option value="changes_requested">Changes requested</option><option value="client_indicated_acceptance">Client indicated acceptance</option>
          <option value="declined">Declined or not proceeding</option><option value="wrong_contact">Wrong contact or evidence conflict</option>
        </select></label>
        <label>Next follow-up, when required<input type="date" name="next_follow_up_date" min="${localDate()}" max="${esc(data.quote.validUntil)}" value="${esc(data.correctable && latest ? (latest.next_follow_up_date ?? data.defaultFollowUpDate) : data.defaultFollowUpDate)}"></label>
        <label>Short factual note, when required<textarea name="summary" maxlength="1000"></textarea></label>
        <button name="action" value="record">${data.correctable ? "Save correction" : "Record client outcome"}</button>
        ${proofFields(proof(reviewId + "." + expires + "." + binding), reviewId, expires, binding)}
        <input type="hidden" name="correction" value="${data.correctable ? "true" : "false"}">
        <input type="hidden" name="previous_outcome" value="${esc(data.correctable && latest ? latest.id : "")}">
      </form>`,
      "Sales · Test only",
    );
  } catch {
    return denied("Record the manual send first or ask Sasha to refresh the quotation.");
  }
}
