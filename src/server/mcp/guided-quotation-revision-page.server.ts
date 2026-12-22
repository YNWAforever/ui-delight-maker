import { randomUUID } from "node:crypto";
import { AdminError } from "@/lib/admin/errors";
import { revisionDraftSchema, type RevisionDraft } from "@/lib/guided-quotation-revision";
import { OperationError } from "@/lib/operations/errors";
import {
  previewGuidedRevision,
  requestGuidedRevisionApproval,
  revisionCatalog,
  revisionState,
  saveGuidedRevision,
  type RevisionState,
} from "@/server/commands/guided-quotation-revision.server";
import { escape as esc, reviewPage, signIn } from "./browser-review-html.server";
import { receiptRedirect } from "./sales-review-request.server";
import { guidedRevisionRequest } from "./guided-quotation-revision-request.server";

type Catalog = Awaited<ReturnType<typeof revisionCatalog>>;
type WorkspaceState = Extract<RevisionState, { original: NonNullable<RevisionState["original"]> }>;
const money = (value: number, currency: string) =>
  currency +
  " " +
  value.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const signed = (value: number, currency: string) => (value > 0 ? "+" : "") + money(value, currency);
const denied = (
  message = "Check your current Sales sign-in and ask Sasha for the current quotation.",
) =>
  reviewPage(
    403,
    "Quotation revision unavailable",
    `<p>${esc(message)}</p>${signIn}`,
    "Quotation revision",
  );

async function readFormDraft(form: URLSearchParams): Promise<RevisionDraft> {
  const text = (name: string, fallback = "") => form.get(name) ?? fallback;
  const numbers = new Set<number>();
  for (const key of form.keys()) {
    const found = key.match(/^d_(\d+)_key$/);
    if (found) numbers.add(Number(found[1]));
  }
  const deliverables: Array<{
    service: string;
    description: string;
    quantity: number;
    rights: string;
    kind: "priced" | "included" | "excluded";
  }> = [];
  const keys: string[] = [];
  const prices: RevisionDraft["prices"] = [];
  for (const index of [...numbers].sort((a, b) => a - b)) {
    if (form.get(`d_${index}_remove`) === "1") continue;
    const key = text(`d_${index}_key`).trim();
    const service = text(`d_${index}_service`).trim();
    const description = text(`d_${index}_description`).trim();
    const rights = text(`d_${index}_rights`).trim();
    const kind = text(`d_${index}_kind`) as "priced" | "included" | "excluded";
    const unitRaw = text(`d_${index}_unit_price`).trim();
    const reason = text(`d_${index}_reason`).trim();
    if (key.startsWith("new-") && !service && !description && !rights && !unitRaw && !reason)
      continue;
    if (!key || !/^[a-z0-9][a-z0-9_-]{0,39}$/i.test(key))
      throw new OperationError(
        "INVALID_INPUT",
        "Each deliverable row needs its hidden identity. Refresh the review.",
      );
    const quantityRaw = text(`d_${index}_quantity`).trim();
    const quantity = quantityRaw === "" ? 0 : Number(quantityRaw);
    keys.push(key);
    deliverables.push({ service, description, quantity, rights, kind });
    if (kind === "priced") {
      const rateRaw = text(`d_${index}_rate`).trim();
      const discountRaw = text(`d_${index}_discount`).trim();
      prices.push({
        rateId: rateRaw || null,
        expectedRate:
          text(`d_${index}_expected_rate`) === "" ? null : Number(text(`d_${index}_expected_rate`)),
        unitPrice: unitRaw === "" ? null : Number(unitRaw),
        discount: discountRaw === "" ? 0 : Number(discountRaw),
        reason,
      });
    }
  }
  const budgetRaw = text("budget");
  const parsed = revisionDraftSchema.safeParse({
    templateId: text("template_id"),
    validUntil: text("valid_until"),
    paymentTerms: text("payment_terms"),
    overBudget: form.get("over_budget") === "true",
    scope: {
      title: text("title"),
      objective: text("objective"),
      audience: text("audience"),
      kpi: text("kpi"),
      timeline: text("timeline"),
      exclusions: text("exclusions"),
      dependencies: text("dependencies"),
      currency: text("currency"),
      budget: budgetRaw === "null" || budgetRaw === "" ? null : Number(budgetRaw),
      deliverables,
    },
    prices,
    deliverableKeys: keys,
  });
  if (!parsed.success)
    throw new OperationError(
      "INVALID_INPUT",
      "Complete every deliverable, quantity, price and required date before reviewing the revision.",
    );
  return parsed.data;
}

function proofInputs(
  proof: (reviewId: string, expires: number, binding: string, action: string) => string,
  action: "review" | "save" | "request",
  reviewId: string,
  expires: number,
  binding: string,
  draft?: RevisionDraft,
) {
  const signedAction = action === "save" ? JSON.stringify([action, draft]) : action;
  return `<input type="hidden" name="csrf" value="${proof(reviewId, expires, binding, signedAction)}">
    <input type="hidden" name="review_id" value="${reviewId}">
    <input type="hidden" name="expires" value="${expires}">
    <input type="hidden" name="binding" value="${binding}">`;
}

function deltaView(currency: string, raw: unknown) {
  const d = raw as {
    baseline_total: number;
    proposed_total: number;
    change: number;
    percent_change: number | null;
    budget: number | null;
    over_budget: boolean;
    overage: number;
    lines: {
      added: Array<{ service: string; total: number }>;
      removed: Array<{ service: string; total: number }>;
      changed: Array<{
        before: { service: string; total: number };
        after: { service: string; total: number };
      }>;
    };
    deliverables: {
      added: Array<{ service: string; kind: string }>;
      removed: Array<{ service: string; kind: string }>;
      changed: Array<{
        before: { service: string; kind: string };
        after: { service: string; kind: string };
      }>;
    };
  };
  const change =
    signed(d.change, currency) +
    (d.percent_change == null ? "" : ` (${d.percent_change > 0 ? "+" : ""}${d.percent_change}%)`);
  const deliverables = [
    ...d.deliverables.added.map(
      (item) => `<li>Added ${esc(item.kind)} deliverable: ${esc(item.service)}</li>`,
    ),
    ...d.deliverables.removed.map(
      (item) => `<li>Removed ${esc(item.kind)} deliverable: ${esc(item.service)}</li>`,
    ),
    ...d.deliverables.changed.map(
      (item) =>
        `<li>Changed deliverable: ${esc(item.before.service)}${item.before.kind !== item.after.kind ? ` (${esc(item.before.kind)} → ${esc(item.after.kind)})` : ""}</li>`,
    ),
  ];
  const lines = [
    ...d.lines.added.map(
      (line) =>
        `<li>Added priced line: ${esc(line.service)} · ${esc(money(line.total, currency))}</li>`,
    ),
    ...d.lines.removed.map(
      (line) =>
        `<li>Removed priced line: ${esc(line.service)} · was ${esc(money(line.total, currency))}</li>`,
    ),
    ...d.lines.changed.map(
      (line) =>
        `<li>Changed priced line: ${esc(line.after.service)} · ${esc(money(line.before.total, currency))} → ${esc(money(line.after.total, currency))}</li>`,
    ),
  ];
  return `<dl>
    <dt>Issued original</dt><dd>${esc(money(d.baseline_total, currency))}</dd>
    <dt>Proposed replacement</dt><dd>${esc(money(d.proposed_total, currency))}</dd>
    <dt>Change</dt><dd>${esc(change)}</dd>
    ${d.budget == null ? "" : `<dt>Confirmed budget</dt><dd>${esc(money(d.budget, currency))}${d.over_budget ? ` · over by ${esc(money(d.overage, currency))}` : " · within budget"}</dd>`}
  </dl>
  <p><strong>Deliverable changes</strong></p><ul>${deliverables.length ? deliverables.join("") : "<li>No deliverable changes</li>"}</ul>
  <p><strong>Priced line changes</strong></p><ul>${lines.length ? lines.join("") : "<li>No priced line changes</li>"}</ul>`;
}

function renderForm(
  state: WorkspaceState,
  draft: RevisionDraft,
  catalog: {
    rates: Array<{ id: string; service: string; unit_price: number | null; currency: string }>;
    templates: Array<{ id: string; name: string; business_unit: string }>;
  },
  proof: (reviewId: string, expires: number, binding: string, action: string) => string,
  reviewId: string,
  expires: number,
  mode: "review" | "save",
) {
  const original = state.original!;
  const templates = catalog.templates.filter(
    (template) => template.business_unit === original.businessUnit,
  );
  const priced = draft.scope.deliverables
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.kind === "priced");
  const priceIndex = new Map(priced.map(({ index }, position) => [index, position]));
  const row = (
    index: number,
    key: string,
    item: {
      service?: string;
      description?: string;
      quantity?: number;
      rights?: string;
      kind?: string;
    },
    price?: RevisionDraft["prices"][number],
  ) => `<fieldset><legend>Deliverable ${index + 1}</legend>
    <input type="hidden" name="d_${index}_key" value="${esc(key)}">
    <label>Service<input type="text" name="d_${index}_service" value="${esc(item.service ?? "")}"></label>
    <label>Description<textarea name="d_${index}_description" maxlength="1500">${esc(item.description ?? "")}</textarea></label>
    <label>Quantity<input type="number" name="d_${index}_quantity" min="1" step="1" value="${esc(String(item.quantity ?? 1))}"></label>
    <label>Rights<input type="text" name="d_${index}_rights" value="${esc(item.rights ?? "")}"></label>
    <label>Kind<select name="d_${index}_kind">${["priced", "included", "excluded"].map((kind) => `<option value="${kind}"${(item.kind ?? "priced") === kind ? " selected" : ""}>${kind}</option>`).join("")}</select></label>
    <label>Active rate or custom price<select name="d_${index}_rate"><option value="">Unlisted or custom price</option>${catalog.rates
      .filter((rate) => rate.currency === draft.scope.currency)
      .map(
        (rate) =>
          `<option value="${rate.id}"${price?.rateId === rate.id ? " selected" : ""}>${esc(rate.service)} · ${rate.unit_price == null ? "Custom" : esc(money(Number(rate.unit_price), rate.currency))}</option>`,
      )
      .join("")}</select></label>
    <input type="hidden" name="d_${index}_expected_rate" value="${price?.expectedRate ?? ""}">
    <label>Unit price when custom or overriding a rate<input type="number" name="d_${index}_unit_price" min="0" step="0.01" value="${price?.unitPrice == null ? "" : esc(String(price.unitPrice))}"></label>
    <label>Discount percent<input type="number" name="d_${index}_discount" min="0" max="100" step="0.01" value="${esc(String(price?.discount ?? 0))}"></label>
    <label>Reason for custom rate, discount or override<input type="text" name="d_${index}_reason" value="${esc(price?.reason ?? "")}"></label>
    <label><input type="checkbox" name="d_${index}_remove" value="1"> Remove this deliverable</label>
  </fieldset>`;
  const rows = draft.scope.deliverables
    .map((item, index) =>
      row(
        index,
        draft.deliverableKeys[index],
        item,
        priceIndex.has(index) ? draft.prices[priceIndex.get(index)!] : undefined,
      ),
    )
    .join("");
  const blanks = [draft.scope.deliverables.length, draft.scope.deliverables.length + 1]
    .map((index) =>
      row(index, "new-" + reviewId.slice(0, 8) + "-" + index, { quantity: 1, kind: "priced" }),
    )
    .join("");
  return `<style>.revise input[type=text],.revise input[type=number]{width:100%;font:inherit;padding:9px;border:1px solid #b7c6c6;border-radius:8px;margin:6px 0 12px}.revise fieldset{border:1px solid #d8e1e1;border-radius:10px;margin:16px 0;padding:14px}.revise legend{font-weight:650;padding:0 6px}.revise label{font-size:.92rem}</style>
  <form method="post" class="revise">
    ${mode === "save" ? '<input type="hidden" name="action" value="save">' : ""}
    ${proofInputs(proof, mode, reviewId, expires, state.binding, draft)}
    <label>Active quotation template<select name="template_id">${templates.map((template) => `<option value="${template.id}"${template.id === draft.templateId ? " selected" : ""}>${esc(template.name)}</option>`).join("")}</select></label>
    <label>Title<input type="text" name="title" value="${esc(draft.scope.title)}"></label>
    <label>Objective<input type="text" name="objective" value="${esc(draft.scope.objective)}"></label>
    <label>Audience<input type="text" name="audience" value="${esc(draft.scope.audience)}"></label>
    <label>KPI<input type="text" name="kpi" value="${esc(draft.scope.kpi)}"></label>
    <label>Timeline<input type="text" name="timeline" value="${esc(draft.scope.timeline)}"></label>
    <label>Dependencies<input type="text" name="dependencies" value="${esc(draft.scope.dependencies)}"></label>
    <label>Exclusions<input type="text" name="exclusions" value="${esc(draft.scope.exclusions)}"></label>
    <input type="hidden" name="currency" value="${esc(draft.scope.currency)}">
    <input type="hidden" name="budget" value="${draft.scope.budget == null ? "null" : esc(String(draft.scope.budget))}">
    <p>The original confirmed budget is ${draft.scope.budget == null ? "not set" : esc(money(draft.scope.budget, draft.scope.currency))} and stays fixed for this revision.</p>
    <label>Valid until<input type="date" name="valid_until" value="${esc(draft.validUntil)}" required></label>
    <label>Payment terms<textarea name="payment_terms" maxlength="800">${esc(draft.paymentTerms)}</textarea></label>
    <p><strong>Scope deliverables and prices</strong></p>${rows}${blanks}
    <label><input type="checkbox" name="over_budget" value="true"${draft.overBudget ? " checked" : ""}> I acknowledge a total above the original confirmed budget</label>
    ${mode === "save" ? '<button class="primary" type="submit">Save replacement draft</button>' : '<button class="primary" type="submit" name="action" value="review">Review changes</button>'}
  </form>`;
}

function workspace(
  state: WorkspaceState,
  catalog: Catalog,
  request: Awaited<ReturnType<typeof guidedRevisionRequest>>,
  options: {
    draft?: RevisionDraft;
    delta?: unknown;
    pricing?: Awaited<ReturnType<typeof previewGuidedRevision>>["preview"]["pricing"];
    preview?: boolean;
    reviewId?: string;
    expires?: number;
    error?: string;
  } = {},
) {
  const original = state.original!;
  if (!request.proof) return denied();
  const header = `<h2>${esc(original.customerName)}</h2><p>Issued source ${esc(original.number ?? original.quoteId)} · ${esc(money(original.total, original.currency))} · valid through ${esc(original.validUntil ?? "not recorded")}</p>`;
  const error = options.error ? `<p role="alert"><strong>${esc(options.error)}</strong></p>` : "";
  const receipt = state.savedReceipt
    ? `<p><strong>Replacement draft saved by Sales.</strong> Receipt ${esc(state.savedReceipt.id)}. This is an internal draft and is not approved or issued.</p>`
    : "";
  const requested = state.requestReceipt
    ? `<p><strong>Manager approval requested.</strong> Request receipt ${esc(state.requestReceipt.id)}. This is not approval or issuance.</p>`
    : "";
  const replacement = state.replacement
    ? `<h2>Replacement ${esc(String(state.replacement.number ?? state.replacement.quoteId))} · ${esc(String(state.replacement.status).replaceAll("_", " "))}</h2>`
    : "";
  if (state.status === "change_order_required")
    return reviewPage(
      200,
      "Change-order review required",
      `${header}${replacement}<p>The original quotation was accepted or has a job sheet. The proposed replacement is preserved for authorized human review. No save, approval request, manager approval or issuance is available here.</p>`,
      "Sales · Change-order guardrail",
    );
  if (state.status === "closed")
    return reviewPage(
      200,
      "Quotation accepted",
      `${header}<p>The original was accepted. Changes require authorized change-order review.</p>`,
      "Sales · Read-only",
    );
  if (state.status === "pending_review")
    return reviewPage(
      200,
      "Replacement awaiting manager review",
      `${header}${replacement}${receipt}${requested}<p>This replacement is read-only while ${esc(state.assignedReviewer?.name ?? "the assigned manager")} reviews it. The original remains eligible for acceptance while valid.</p>`,
      "Sales · Read-only",
    );
  if (state.status === "approved_unissued")
    return reviewPage(
      200,
      "Replacement approved internally",
      `${header}${replacement}${receipt}${requested}<p>The replacement is approved internally and has not been issued. Original ${esc(original.number ?? original.quoteId)} remains eligible for acceptance while valid. Continue with official PDF preparation and issuance.</p>`,
      "Sales · Read-only",
    );
  if (!state.seed || !state.canSave)
    return reviewPage(
      200,
      "Revision unavailable",
      `${header}<p>${esc(state.status === "unavailable" ? "The latest recorded outcome does not offer a guided revision." : "This quotation family needs reconciliation before a guided revision can be saved.")}</p>`,
      "Sales · Read-only",
    );
  const reviewId = options.reviewId ?? randomUUID();
  const expires = options.expires ?? Date.now() + 3600000;
  const draft = options.draft ?? state.seed;
  const title =
    state.status === "editable_new"
      ? "Review and revise quotation"
      : state.status === "rejected"
        ? "Revise replacement after manager feedback"
        : "Continue replacement draft";
  const note = state.originalOutcome
    ? `<p><strong>Latest client response:</strong> ${esc(state.originalOutcome.kind.replaceAll("_", " "))} · receipt ${esc(state.originalOutcome.receiptId)}${state.originalOutcome.summary ? ` · ${esc(state.originalOutcome.summary)}` : ""}</p>`
    : "";
  const comparison = (options.pricing ?? [])
    .map((line) => {
      const fee = (n: number) => esc(money(n, original.currency));
      const standard =
        line.standard == null ? "Unlisted" : "Current standard " + fee(line.standard);
      const proposal =
        line.discount > 0
          ? `Proposed discount ${line.discount}%`
          : `Proposed unit ${fee(line.gross)}`;
      return `<section class="message"><strong>${esc(line.service)}</strong>
    <div>${standard} · ${proposal}</div><div>Net unit ${fee(line.net)} · ${line.quantity} units · Total ${fee(line.total)}</div>
    ${line.exception ? `<p>Pricing reason: ${esc(line.reason)}</p>` : ""}</section>`;
    })
    .join("");
  const preview =
    options.preview && options.delta
      ? `<h2>Proposed changes</h2>${deltaView(original.currency, options.delta)}${comparison}<p>Estimated server calculation. Save records this replacement draft only.</p>`
      : "";
  const form = renderForm(
    state,
    draft,
    catalog,
    request.proof,
    reviewId,
    expires,
    options.preview ? "save" : "review",
  );
  const requestForm =
    state.canRequestApproval && !options.preview
      ? `<h2>Request manager approval</h2><p>Review the saved draft before asking ${esc(state.assignedReviewer?.name ?? "your assigned manager")} to decide. The original remains eligible for acceptance while valid.</p>
        <form method="post">${proofInputs(request.proof, "request", randomUUID(), expires, state.binding)}<input type="hidden" name="action" value="request"><button class="primary" type="submit">Request manager approval</button></form>`
      : state.canRequestApproval
        ? `<p>Save the reviewed values first. Requesting approval is a separate browser confirmation.</p>`
        : "";
  const readonlyRequest =
    state.status === "rejected"
      ? "<p>This replacement was rejected. Saving again creates the next linked draft for fresh manager review.</p>"
      : "";
  return reviewPage(
    200,
    title,
    `${error}${header}${note}${replacement}${receipt}${requested}${readonlyRequest}${preview}${form}${requestForm}`,
    "Sales · Browser-confirmed",
  );
}

export async function guidedRevisionPage(request: Request) {
  let route: Awaited<ReturnType<typeof guidedRevisionRequest>> | undefined;
  try {
    route = await guidedRevisionRequest(request);
    if (!route?.proof) throw new Error("route");
    const { id, owner, form, verify } = route;
    if (!route.proof) throw new Error("route");
    if (!form) {
      const state = await revisionState(owner, id);
      if (!revisionAvailable(state)) return denied();
      const catalog = await revisionCatalog(owner);
      return workspace(state, catalog, route);
    }
    const action = form.get("action");
    const reviewId = form.get("review_id") ?? "";
    const expires = Number(form.get("expires"));
    const binding = form.get("binding") ?? "";
    const values = { reviewId, expires, binding };
    if (action === "request") {
      verify("request", values);
      await requestGuidedRevisionApproval(owner, id, {
        expectedState: binding,
        idempotencyKey: reviewId,
      });
      return receiptRedirect(request);
    }
    if (action !== "review" && action !== "save") throw new Error("action");
    const draft = await readFormDraft(form);
    verify(action, values, draft);
    const state = await revisionState(owner, id);
    if (!revisionAvailable(state)) return denied();
    if (action === "save") {
      // The command claims the idempotency key before checking the state digest,
      // so a second click returns the original committed receipt.
      await saveGuidedRevision(owner, id, draft, {
        expectedState: binding,
        idempotencyKey: reviewId,
      });
      return receiptRedirect(request);
    }
    if (!state.seed) return denied();
    if (state.binding !== binding)
      return reviewPage(
        409,
        "Revision needs a refresh",
        `<p>The quotation changed before this form was opened.</p><p><a href="?id=${esc(id)}">Refresh revision workspace</a></p>`,
        "Quotation revision",
      );
    const catalog = await revisionCatalog(owner);
    const preview = await previewGuidedRevision(owner, id, draft);
    if (!revisionAvailable(preview) || !("preview" in preview)) return denied();
    return workspace(state, catalog, route, {
      draft: preview.preview.draft,
      delta: preview.preview.delta,
      pricing: preview.preview.pricing,
      preview: true,
      reviewId,
      expires,
    });
  } catch (error) {
    if (
      error instanceof OperationError &&
      ["INVALID_INPUT", "CONFLICT", "INVALID_STATE"].includes(error.code)
    )
      return reviewPage(
        409,
        "Review the revision",
        `<p>${esc(error.message)}</p><p><a href="?id=${esc(new URL(request.url).searchParams.get("id") ?? "")}">Refresh revision workspace</a></p>`,
        "Quotation revision",
      );
    if (error instanceof AdminError && error.code === "FORBIDDEN") return denied();
    return denied();
  }
}

function revisionAvailable(
  state: unknown,
): state is Extract<RevisionState, { original: NonNullable<RevisionState["original"]> }> {
  return (
    !!state &&
    typeof state === "object" &&
    "original" in state &&
    !!state.original &&
    "status" in state
  );
}
