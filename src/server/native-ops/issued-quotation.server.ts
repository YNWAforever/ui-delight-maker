import { localDay } from "@/lib/sales-briefing";
import type { GuidedIssue } from "@/server/commands/guided-quotation-issue.server";

type Issued = Extract<GuidedIssue, { status: "issued" }>;

export function receiptFields(issue: Issued) {
  return {
    issued_version: issue.version,
    issue_receipt: issue.receipt,
    issue_receipt_url: issue.reviewUrl,
    issued_pdf_url: issue.url,
    seeded_approval: issue.seeded,
    decision_receipt: issue.decision,
    pdf_receipt: issue.internal,
  };
}

function renewalFees(issue: Issued) {
  if (!issue.renewal) return "";
  const { currency, lines } = issue.document;
  const money = (value: number) =>
    currency +
    " " +
    value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return (
    "\n\n" +
    lines
      .map((line) => `${line.service} · ${line.qty} × ${money(line.rate)} = ${money(line.total)}`)
      .join("\n")
  );
}

export function quotationCopy(issue: Issued, now: Date) {
  const today = localDay(now, "Asia/Singapore");
  if (!issue.current || today > issue.validUntil) return {};
  const date = new Date(today + "T00:00:00Z");
  for (let left = 2; left > 0; ) {
    date.setUTCDate(date.getUTCDate() + 1);
    if (date.getUTCDay() !== 0 && date.getUTCDay() !== 6) left--;
  }
  const followUp = date.toISOString().slice(0, 10);
  const { currency, total, validity } = issue.document;
  const amount =
    currency +
    " " +
    total.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const fees = renewalFees(issue);
  const reference = `${issue.number} (version ${issue.version})`;
  return {
    email_subject: `UAT test · Quotation ${reference}`,
    email: `UAT test\n\nHello,\n\nPlease find attached quotation ${reference} for ${amount}. ${validity}.${fees}\n\nPlease let me know if you have any questions about the proposed scope or timing.\n\nThank you.`,
    whatsapp: `UAT test · Hi, I’m sharing quotation ${reference} for ${amount}. ${validity}. Would you like to discuss any of the details?${fees}`,
    suggested_follow_up: followUp > issue.validUntil ? issue.validUntil : followUp,
    assumption: `If you send on ${today} Singapore time, follow up in two weekdays or by expiry, whichever comes first.`,
  };
}

export function followUpCopy(issue: Issued) {
  const fees = renewalFees(issue);
  const reference = `${issue.number} (version ${issue.version})`;
  return {
    follow_up_email_subject: `UAT test · Follow-up on quotation ${reference}`,
    follow_up_email: `UAT test\n\nHello,\n\nI’m following up on quotation ${reference}. I wanted to check whether you had any questions about the proposed scope, timing or terms.${fees}\n\nThank you.`,
    follow_up_whatsapp: `UAT test · Hi, I’m following up on quotation ${reference}. Do you have any questions about the scope or timing?${fees}`,
  };
}
