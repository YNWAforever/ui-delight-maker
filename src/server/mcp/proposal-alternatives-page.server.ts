import {
  proposalAlternativesEnabled,
  reviewProposalOptions,
  type ProposalAlternativesSnapshot,
} from "@/server/commands/proposal-alternatives.server";
import { reviewProposalOptionPromotion } from "@/server/commands/proposal-option-promotion.server";
import { confirmBy, escape as esc, reviewPage, signIn } from "./browser-review-html.server";
import { closedReviewPage } from "./closed-review-page.server";
import { proposalReviewRequest } from "./proposal-alternatives-request.server";

type Option = ProposalAlternativesSnapshot["options"][number];
type Context = Omit<ProposalAlternativesSnapshot, "options" | "suggestion">;
type ReviewResult = Awaited<
  ReturnType<typeof reviewProposalOptions | typeof reviewProposalOptionPromotion>
>;

const page = (status: number, title: string, body: string) =>
  reviewPage(status, title, body, "Sales proposals");

const denied = () =>
  page(
    403,
    "Proposal review unavailable",
    "<p>Open this link in the signed-in Sales browser that owns the review.</p>" + signIn,
  );

const disabled = () =>
  page(403, "Proposal reviews disabled", "<p>Proposal confirmations are currently disabled.</p>");

const stale = () =>
  page(
    409,
    "Proposal review out of date",
    "<p>This review can no longer be confirmed. Check the opportunity for saved work, then ask Sasha for a fresh review if you still need one.</p>",
  );

const styles = `<style>
main{max-width:64rem;font-variant-numeric:tabular-nums}
main:has(.option:nth-child(3)){max-width:88rem}
main:has(.option:nth-child(4)){max-width:104rem}
main:has(.destination,.receipt){max-width:46rem}
h2,h3,h4,.summary,.reason{white-space:pre-wrap}
h2{font-size:1.3rem}
dl{font-size:.92rem;margin:0;padding:0;border:0;gap:12px}
dt{font-size:.82rem}
.context{grid-template-columns:repeat(auto-fit,minmax(min(100%,13rem),1fr));gap:14px 18px;margin:16px 0}
.options{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,17rem),1fr));gap:18px}
@media(min-width:43rem) and (max-width:78rem){
  .options:has(.option:nth-child(4)){grid-template-columns:repeat(2,minmax(0,1fr))}
}
.advice{margin:18px 0;padding:12px 18px;background:#eaf6f1;border-radius:10px;color:#135e52}
.advice p{color:inherit;margin:4px 0 0}
.option{min-width:0;border:1px solid #ccddda;border-radius:14px;overflow:hidden;display:grid;grid-row:span 3;grid-template-rows:subgrid;row-gap:0}
.option>div,.line{padding:18px}
.option>div:first-child{background:#f1f7f6}
h3,h4{margin:0;line-height:1.35}
h3{font-size:1.2rem}
.total{display:block;font-size:1.4rem;letter-spacing:-.02em}
.balance{color:#126456;margin:0;font-weight:600;font-size:.92rem}
.over{color:#92400e}
.scope{grid-template-columns:1fr;gap:10px}
.destination~.option .scope{grid-template-columns:repeat(auto-fit,minmax(min(100%,11rem),1fr))}
.line{border-top:1px solid #dee6e5}
.prices{grid-template-columns:1fr;gap:6px;margin-top:14px}
.prices div{display:flex;justify-content:space-between;align-items:baseline;gap:12px}
.prices dd{text-align:right}
.prices div:last-child{padding-top:8px;border-top:1px solid #dee6e5}
.reason{background:#fff6e6;color:#704510;border-radius:8px;padding:10px 12px;margin:12px 0 0;font-size:.9rem}
footer{margin-top:24px;border-top:1px solid #dee6e5;padding-top:12px}
form{margin-top:16px}
@media(max-width:32rem){main{padding:16px}.option>div,.line{padding:14px}button{width:100%}}
</style>`;

const money = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

function amount(currency: string, value: number) {
  return `${currency} ${money.format(value)}`;
}

function details(rows: [string, string][], className: string) {
  const items = rows.map(
    ([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`,
  );
  return `<dl class="${className}">${items.join("")}</dl>`;
}

function context(data: Context) {
  return `<h2>${esc(data.title)}</h2>${details(
    [
      ["Opportunity", data.opportunity_name],
      [data.subject_type === "lead" ? "Lead" : "Client", data.subject_name],
      ["Opportunity reference", data.opportunity_reference],
      [
        "Planned budget",
        data.planned_budget === null
          ? "No planned budget"
          : amount(data.currency, data.planned_budget),
      ],
    ],
    "context",
  )}`;
}

function terms(data: Context) {
  return `<h2>Scope and terms</h2>${details(
    [
      ["Objective", data.objective],
      ["Audience", data.audience],
      ["KPI", data.kpi],
      ["Business unit", data.business_unit],
      ["Payment terms", data.payment_terms],
      ["Valid until", data.valid_until],
    ],
    "context",
  )}`;
}

function deliverable(line: Option["lines"][number], currency: string) {
  const prices = details(
    [
      ["Usage rights", line.rights],
      ["Quantity", String(line.quantity)],
      ["Standard unit", amount(currency, line.standard)],
      ["Proposed unit", amount(currency, line.gross)],
      ["Discount", `${line.discount}%`],
      ["Net unit", amount(currency, line.net)],
      ["Line total", amount(currency, line.total)],
    ],
    "prices",
  );
  const reason = line.exception
    ? `<p class="reason"><strong>Internal pricing reason</strong><br>${esc(line.reason)}</p>`
    : "";
  return `<section class="line"><h4>${esc(line.service)}</h4>
<p class="summary">${esc(line.description)}</p>${prices}${reason}</section>`;
}

function optionCard(option: Option, currency: string) {
  const variance = option.budget_variance;
  const balance =
    variance === null
      ? ""
      : `<p class="balance${option.over_budget ? " over" : ""}">${option.over_budget ? "Over by" : "Remaining"} ${esc(amount(currency, Math.abs(variance)))}</p>`;
  const scope = details(
    [
      ["Timeline", option.timeline],
      ["Dependencies", option.dependencies],
      ["Exclusions", option.exclusions],
    ],
    "scope",
  );
  return `<article class="option">
<div><h3>${esc(option.name)}</h3><p>Net total</p>
<strong class="total">${esc(amount(currency, option.total))}</strong>${balance}</div>
<div><p class="summary">${esc(option.summary)}</p>${scope}</div>
<section aria-label="Deliverables">${option.lines.map((line) => deliverable(line, currency)).join("")}</section>
</article>`;
}

function comparison(snapshot: ProposalAlternativesSnapshot) {
  const { suggestion, preference } = snapshot;
  const basis = preference === "lowest_total" ? "Lowest total" : "Within budget";
  const advice = suggestion
    ? `<strong>Suggestion · ${esc(suggestion.option_name)}</strong><p>${esc(suggestion.explanation)}</p>`
    : "<strong>No suggestion was made.</strong>";
  return `${context(snapshot)}
<aside class="advice">${preference ? `Preference · ${basis} &nbsp; ` : ""}${advice}</aside>
<div class="options">${snapshot.options.map((option) => optionCard(option, snapshot.currency)).join("")}</div>
${terms(snapshot)}`;
}

function confirmation(expires: number, csrf: string, label: string) {
  return `${confirmBy(expires)}
<form method="post">
<button name="action" value="save">${esc(label)}</button>
<button name="action" value="cancel">Cancel</button>
<input type="hidden" name="csrf" value="${esc(csrf)}">
</form>`;
}

function receipt(result: Extract<ReviewResult, { status: "saved" }>) {
  if ("option_set_id" in result)
    return page(
      200,
      "Proposal options saved",
      `${styles}<p>No quotation or approval was created.</p>${details(
        [
          ["Receipt", result.receipt],
          ["Option set ID", result.option_set_id],
        ],
        "context",
      )}${comparison(result.snapshot)}`,
    );
  return page(
    200,
    "Option saved as quotation draft",
    `${styles}${details(
      [
        ["Draft quotation", result.quote_number || "Number unavailable"],
        ["Draft total", amount(result.currency, result.total)],
        ["Option", result.option_name],
        ["Opportunity reference", result.opportunity_reference],
        ["Promotion receipt", result.receipt],
      ],
      "context receipt",
    )}<p>No approval was requested.</p>`,
  );
}

function pendingReview(result: Extract<ReviewResult, { status: "pending" }>, csrf: string) {
  const expires = Date.parse(result.expires);
  if (!Number.isFinite(expires) || expires <= Date.now()) return stale();
  if ("snapshot" in result)
    return page(
      200,
      "Compare proposal options",
      `${styles}${comparison(result.snapshot)}
<footer><p>Saving creates a permanent option set and a receipt. Creating a quotation draft and requesting approval are separate steps.</p>
${confirmation(expires, csrf, "Save proposal options")}</footer>`,
    );

  const { summary } = result;
  const { destination, option, currency } = summary;
  const target =
    destination.mode === "create"
      ? "<strong>Create new draft quotation</strong><p>Saving creates a sales brief for this option.</p>"
      : `<strong>Update existing draft quotation · ${esc(destination.quote_number || "Number unavailable")}</strong>
<p>Saving creates a new brief version and replaces the draft’s scope and prices. Any unconfirmed approval review for the previous version will expire.</p>`;
  return page(
    200,
    "Review quotation draft",
    `${styles}${context(summary)}
<aside class="advice destination">${target}</aside>
${optionCard(option, currency)}${terms(summary)}
<footer><p>Saving links this draft to the opportunity and sets the opportunity value to <strong>${esc(amount(currency, option.total))}</strong>. Requesting approval is a separate step.</p>
${confirmation(expires, csrf, "Save option as quotation draft")}</footer>`,
  );
}

async function review(request: Request, path: Parameters<typeof proposalReviewRequest>[1]) {
  try {
    const { actor, id, form, proof, verify } = await proposalReviewRequest(request, path);
    const csrf = proof("sales");
    let action: "save" | "cancel" | undefined;
    if (form) {
      const choice = form.get("action");
      if (choice !== "save" && choice !== "cancel") return denied();
      verify(csrf);
      if (!proposalAlternativesEnabled()) return disabled();
      action = choice;
    }
    const promotion = path === "/api/proposal-option-promotion";
    const command = promotion ? reviewProposalOptionPromotion : reviewProposalOptions;
    const result = await command(actor, id, action).catch(() => null);
    if (result?.status === "saved") return receipt(result);
    if (!proposalAlternativesEnabled()) return disabled();
    if (!result || result.status === "stale")
      return closedReviewPage(
        { owner: actor, id },
        promotion ? "promotion" : "comparison",
        result ? stale() : denied(),
        "Sales proposals",
      );
    if (result.status === "cancelled")
      return page(
        200,
        "Review cancelled",
        promotion
          ? "<p>No quotation draft was created or updated.</p>"
          : "<p>No proposal option set was saved.</p>",
      );
    if (result.status !== "pending" || form) return denied();
    return pendingReview(result, csrf);
  } catch {
    return denied();
  }
}

export function proposalOptionsPage(request: Request): Promise<Response> {
  return review(request, "/api/proposal-options");
}

export function proposalOptionPromotionPage(request: Request): Promise<Response> {
  return review(request, "/api/proposal-option-promotion");
}
