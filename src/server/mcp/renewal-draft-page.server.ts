import { renewalDraftRequest } from "./renewal-draft-request.server";
import { escape as esc, reviewPage } from "./browser-review-html.server";
import { receiptRedirect } from "./sales-review-request.server";
import {
  renewalDraftEnabled,
  reviewRenewalDraft,
  type RenewalDraftProposal,
  type RenewalDraftSaved,
} from "@/server/commands/renewal-draft.server";

const page = (code: number, title: string, body: string) =>
  reviewPage(code, title, body, "Internal renewal draft");

const denied = () =>
  page(
    403,
    "Renewal review unavailable",
    "<p>Use the signed-in UAT Sales browser that owns this renewal review. Check saved renewal drafts with Sasha before asking for a fresh review.</p>",
  );

const money = (n: number) =>
  n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });

const date = (value: number | string) =>
  new Intl.DateTimeFormat("en-GB", {
    timeZone: "Asia/Singapore",
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(typeof value === "number" ? value : Date.parse(value));

const details = (rows: Array<[string, string]>) =>
  "<dl>" +
  rows.map(([key, value]) => "<dt>" + esc(key) + "</dt><dd>" + esc(value) + "</dd>").join("") +
  "</dl>";

function counts(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  return {
    status: typeof record.status === "string" ? record.status : "unknown",
    totals:
      record.totals && typeof record.totals === "object" && !Array.isArray(record.totals)
        ? (record.totals as Record<string, unknown>)
        : null,
  };
}

function offerLine(
  line: RenewalDraftProposal["lines"][number] | RenewalDraftSaved["lines"][number],
  currency: string,
) {
  const amount = (value: number) => esc(currency) + " " + money(value);
  const gross = "gross" in line ? line.gross : line.unit_rate;
  const label =
    line.discount > 0 ? `proposed discount ${line.discount}%` : "proposed fixed unit price";
  const comparison =
    line.exception && line.standard != null
      ? `<div>Current standard ${amount(line.standard)}</div>`
      : "";
  return `<section class="message"><strong>${esc(line.service)}</strong><p>${esc(line.description)}</p>
${comparison}<div>${line.quantity} × ${amount(gross)} · ${line.exception ? label : "standard current rate"}</div>
${line.exception ? `<div>Net unit ${amount(line.net)}</div>` : ""}
<div>Line total <strong>${amount(line.total)}</strong></div>
${"rights" in line ? `<p>${esc(line.rights)}</p>` : ""}
${line.exception ? `<p>Pricing reason: ${esc(line.reason)}</p>` : ""}</section>`;
}

function show(proposal: RenewalDraftProposal) {
  const evidence = counts(proposal.delivery_evidence);
  const totals =
    evidence?.totals?.counts &&
    typeof evidence.totals.counts === "object" &&
    !Array.isArray(evidence.totals.counts)
      ? (evidence.totals.counts as Record<string, unknown>)
      : null;
  const baseline = proposal.baseline;
  const currency = esc(proposal.currency);
  const exceptionCount = proposal.lines.filter((line) => line.exception).length;
  const hasExceptions = exceptionCount > 0;
  return `<h2>${esc(proposal.company)}</h2>
<p>${esc(proposal.goal_label)} · ${esc(proposal.product_name)} · ${esc(proposal.business_unit)}</p>
<p><strong>Private renewal draft.</strong> Saving creates an internal opportunity and a draft quotation for review. The quotation still needs manager approval before issuance or client contact.</p>
${details([
  [
    "Engagement",
    proposal.engagement_status +
      (proposal.renewal_date ? " · renews " + proposal.renewal_date : " · renewal date unknown"),
  ],
  ["Title", proposal.title],
  ["Objective", proposal.objective],
  ["Audience", proposal.audience],
  ["KPI", proposal.kpi],
  ["Timeline", proposal.timeline],
  ["Exclusions", proposal.exclusions],
  ["Dependencies", proposal.dependencies],
  ["Usage rights", proposal.rights],
  ["Payment terms", proposal.payment_terms],
  ["Quotation terms", proposal.terms_and_conditions || "No additional terms"],
  ["Quotation validity", proposal.valid_until + " (" + proposal.valid_days + " days)"],
])}
<h2>${hasExceptions ? "Proposed renewal offer" : "Current-catalogue offer"} · ${currency}</h2>
${
  hasExceptions
    ? `<p><strong>${exceptionCount} pricing ${exceptionCount === 1 ? "exception requires" : "exceptions require"} assigned manager approval.</strong></p>`
    : ""
}
${proposal.lines.map((line) => offerLine(line, proposal.currency)).join("")}
<h2>Total and planning budget · ${currency} ${money(proposal.total)}</h2>
${details([
  ["Planned budget", currency + " " + money(proposal.planned_budget)],
  [
    "Budget variance",
    (proposal.over_budget ? "Over by " : "Remaining ") +
      currency +
      " " +
      money(Math.abs(proposal.budget_variance)),
  ],
  ["Opportunity", "Proposal · open · probability 0"],
  ["Expected close", proposal.renewal_date || "Not recorded"],
])}
<h2>Source evidence</h2>
${
  baseline.status === "verified"
    ? details([
        [
          "Accepted quote",
          (baseline.quote_number || baseline.quote_id) + " · version " + baseline.accepted_version,
        ],
        ["Accepted total", baseline.currency + " " + money(baseline.total)],
        ["Linked job", baseline.job_reference || "No owned job reference returned"],
      ])
    : "<p>No unambiguous accepted baseline was available for this draft.</p>"
}
${
  evidence
    ? details([
        ["Delivery evidence", evidence.status],
        ...(totals
          ? [
              [
                "Aggregate campaign counts",
                "Registered " +
                  String(totals.registered ?? "unknown") +
                  " · attended " +
                  String(totals.confirmed_attended ?? "unknown") +
                  " · explicit interest " +
                  String(totals.explicit_consultation_interest ?? "unknown"),
              ] as [string, string],
            ]
          : []),
      ])
    : ""
}`;
}

function saved(r: RenewalDraftSaved) {
  const opportunity = r.opportunity;
  const quotation = r.quotation;
  const baseline =
    r.baseline && typeof r.baseline === "object" && "quote_id" in r.baseline ? r.baseline : null;
  return `<p><strong>Renewal draft saved.</strong> ClientOps created one open opportunity and one draft quotation.</p>
${details([
  ["Renewal draft receipt", r.receipt],
  ["Proposal digest", r.proposal_digest],
  ["Title", r.title],
  ["Goal", r.goal_label],
  ["Draft total", r.currency + " " + money(r.total)],
  ["Planned budget", r.currency + " " + money(r.planned_budget)],
  [
    "Budget variance",
    (r.over_budget ? "Over by " : "Remaining ") +
      r.currency +
      " " +
      money(Math.abs(r.budget_variance)),
  ],
  ["Valid until", r.valid_until],
  [
    "Accepted baseline",
    baseline
      ? String(baseline.quote_number || baseline.quote_id) +
        " · version " +
        String(baseline.accepted_version)
      : "Unavailable",
  ],
  ["Opportunity", opportunity.name + " · " + opportunity.stage + " · " + opportunity.status],
  [
    "Opportunity value",
    opportunity.currency +
      " " +
      money(opportunity.value) +
      " · probability " +
      opportunity.probability,
  ],
  ["Quotation draft", (quotation.number || quotation.quote_id) + " · " + quotation.status],
  ["Quotation total", quotation.currency + " " + money(quotation.total)],
  ["Manager reviewer", quotation.reviewer || "Assigned after review"],
  ["Approval status", quotation.approval_status],
])}
${quotation.needs_repricing ? "<p>The brief has changed. Review pricing before requesting approval.</p>" : ""}
<h2>Draft lines</h2>
${r.lines.map((line) => offerLine(line, r.currency)).join("")}
<p><a href="${esc(quotation.quote_url)}">Open quotation draft</a></p>
<p><a href="${esc(r.client_url)}">Open client record</a></p>
<p>No manager approval request, issued version, send record, client contact or new job was created.</p>`;
}

export async function renewalDraftPage(request: Request) {
  try {
    const { actor, id, form, verify, proof } = await renewalDraftRequest(request);
    if (!renewalDraftEnabled()) return denied();
    const csrf = proof("sales");
    let action: "save" | "cancel" | undefined;
    if (form) {
      const choice = form.get("action");
      if (choice !== "save" && choice !== "cancel") return denied();
      verify(csrf);
      action = choice;
    }
    const result = await reviewRenewalDraft(actor, id, action);
    if (result.status === "cancelled")
      return page(
        200,
        "Review cancelled",
        "<p>No renewal draft, opportunity or quotation was created.</p>",
      );
    if (result.status === "stale")
      return page(
        409,
        "Renewal review out of date",
        "<p>Current ClientOps records changed. Ask Sasha for a fresh renewal draft. Nothing was saved.</p>",
      );
    if (result.status === "blocked" && result.reason === "exceptions_disabled")
      return page(
        409,
        "Flexible renewal pricing is disabled",
        "<p>This UAT environment is not accepting proposed custom prices or discounts. No renewal draft, opportunity or quotation was created.</p>",
      );
    if (result.status === "blocked")
      return page(
        409,
        "Renewal title unavailable",
        "<p>A sales brief with this title already exists for this client. Ask Sasha to prepare the draft with a distinct renewal title. Nothing was saved.</p>",
      );
    if (result.status === "preview") {
      if (form || result.proposal.owner_id !== actor) return denied();
      return page(
        200,
        "Review renewal draft",
        `${show(result.proposal)}
<p>Confirm by <strong>${esc(date(result.expires_at))} Singapore time</strong>. Only your signed-in browser can save this draft.</p>
<form method="post"><button name="action" value="save">Save renewal draft and quotation</button><button name="action" value="cancel">Cancel</button><input type="hidden" name="csrf" value="${csrf}"></form>`,
      );
    }
    if (result.status === "saved") {
      if (form) return receiptRedirect(request);
      return page(200, "Renewal draft saved", saved(result));
    }
    return denied();
  } catch {
    return denied();
  }
}
