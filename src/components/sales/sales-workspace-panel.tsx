import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  fetchSalesWorkspace,
  confirmBrief,
  confirmSalesDraft,
  fetchSalesReview,
} from "@/server-functions/sales";
import {
  scopeSchema,
  missingScope,
  calculateSalesOffer,
  type Scope,
  type SalesDraft,
  type Target,
} from "@/lib/sales-scope";

const blankLine: Scope["deliverables"][number] = {
  service: "",
  description: "",
  quantity: 1,
  rights: "",
  kind: "priced",
};
const empty: Scope = {
  title: "",
  objective: "",
  audience: "",
  kpi: "",
  timeline: "",
  dependencies: "",
  exclusions: "",
  budget: null,
  currency: "HKD",
  deliverables: [blankLine],
};
const selectStyle = "block mt-1 w-full rounded-md border bg-background p-2 text-sm";
const money = (n: number, c: string) =>
  c + " " + n.toLocaleString("en", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
type Workspace = NonNullable<Awaited<ReturnType<typeof fetchSalesWorkspace>>>;
type Refresh = () => Promise<unknown>;
export function SalesWorkspacePanel({ target }: { target: Target }) {
  const [project, setProject] = useState<string>();
  const query = useQuery({
    queryKey: ["sales-workspace", target, project],
    queryFn: () =>
      fetchSalesWorkspace({
        data: { ...target, briefId: project === "new" ? undefined : project },
      }),
    retry: false,
    staleTime: 0,
  });
  const data = query.data;
  if (!data) return null;
  const b = project === "new" ? null : data.brief;
  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle>Sales brief</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {data.projects.length > 0 && (
          <label className="block">
            Project
            <select
              className={selectStyle}
              value={project ?? b?.id ?? ""}
              onChange={(e) => setProject(e.target.value)}
            >
              <option disabled value="">
                Choose a project
              </option>
              {data.projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.title} · v{p.version}
                </option>
              ))}
              <option value="new">New project</option>
            </select>
          </label>
        )}
        {(!!b || !data.projects.length || project === "new") && (
          <BriefEditor
            key={(b?.id ?? "new") + b?.version}
            target={target}
            initial={b}
            onSaved={async (id) => {
              setProject(id);
              await query.refetch();
            }}
          />
        )}
        {b && (
          <>
            <div className="flex flex-wrap gap-2">
              {data.quotes.map((q) => (
                <Link
                  key={q.id}
                  className="rounded-md border px-3 py-2 hover:underline"
                  to="/quotes/$id"
                  params={{ id: q.id }}
                >
                  {q.number} · {q.status.replaceAll("_", " ")} ·{" "}
                  {money(Number(q.total_value), q.currency)}
                </Link>
              ))}
            </div>
            {data.quotes[0]?.reviewer_notes && (
              <p>Review feedback · {data.quotes[0].reviewer_notes}</p>
            )}
            {data.blockers.length ? (
              <p>Complete before quoting · {data.blockers.join(" · ")}</p>
            ) : (
              <Pricing
                key={b.id + ":" + b.version + ":" + data.quotes[0]?.id}
                data={data}
                refresh={query.refetch}
              />
            )}
          </>
        )}
      </CardContent>
    </Card>
  );
}
function BriefEditor({
  target,
  initial,
  onSaved,
}: {
  target: Target;
  initial: Workspace["brief"];
  onSaved: (id: string) => Promise<void>;
}) {
  const [scope, set] = useState<Scope>(initial?.scope ?? empty);
  const [status, message] = useState("");
  const [busy, saving] = useState(false);
  const change = (index: number, patch: Partial<Scope["deliverables"][number]>) =>
    set({
      ...scope,
      deliverables: scope.deliverables.map((d, i) => (i === index ? { ...d, ...patch } : d)),
    });
  const labels = {
    title: "Project",
    objective: "Objective",
    audience: "Audience",
    kpi: "KPI target",
    timeline: "Schedule",
    dependencies: "Dependencies",
    exclusions: "Exclusions",
  };
  async function save() {
    const valid = scopeSchema.safeParse(scope);
    if (!valid.success) {
      message("Enter a project name, valid currency, quantities and budget.");
      return;
    }
    const gaps = missingScope(scope);
    if (
      !window.confirm(
        [
          "Save " + scope.title + " as version " + ((initial?.version ?? 0) + 1) + "?",
          scope.deliverables
            .map((d) => d.quantity + " × " + d.service + " (" + d.kind + ")")
            .join("\n"),
          gaps.length ? "Still needed · " + gaps.join(", ") : "Ready for pricing",
          initial ? "Changes require fresh quote review." : "",
        ].join("\n"),
      )
    )
      return;
    saving(true);
    try {
      const result = await confirmBrief({
        data: {
          ...target,
          briefId: initial?.id,
          version: initial?.version ?? 0,
          scope,
          receiptId: crypto.randomUUID(),
        },
      });
      await onSaved(result.id);
      message("Saved version " + result.version);
    } catch {
      message("Could not save. Check for an existing project or refresh the brief.");
    } finally {
      saving(false);
    }
  }
  return (
    <details open={!initial}>
      <summary className="cursor-pointer font-medium">
        {initial ? initial.scope.title + " · saved v" + initial.version : "Create a project brief"}
      </summary>
      <fieldset disabled={busy} className="mt-3 space-y-4">
        <div className="grid gap-3 sm:grid-cols-2">
          {(Object.keys(labels) as (keyof typeof labels)[]).map((k) => (
            <label key={k}>
              {labels[k]}
              <Input
                value={scope[k]}
                maxLength={k === "title" ? 200 : 1500}
                onChange={(e) => set({ ...scope, [k]: e.target.value })}
              />
            </label>
          ))}
          <label>
            Currency
            <Input
              maxLength={3}
              value={scope.currency}
              onChange={(e) => set({ ...scope, currency: e.target.value.toUpperCase() })}
            />
          </label>
          <label>
            Budget ceiling
            <Input
              type="number"
              min="0"
              step="0.01"
              value={scope.budget ?? ""}
              onChange={(e) =>
                set({ ...scope, budget: e.target.value === "" ? null : Number(e.target.value) })
              }
            />
          </label>
        </div>
        {scope.deliverables.map((d, i) => (
          <fieldset key={i} className="grid gap-2 rounded-lg border p-3 sm:grid-cols-2">
            <legend className="px-1 font-medium">Deliverable {i + 1}</legend>
            <label>
              Service
              <Input value={d.service} onChange={(e) => change(i, { service: e.target.value })} />
            </label>
            <label>
              Quantity
              <Input
                type="number"
                min="1"
                value={d.quantity || ""}
                onChange={(e) => change(i, { quantity: Number(e.target.value) })}
              />
            </label>
            <label>
              Description
              <Input
                value={d.description}
                onChange={(e) => change(i, { description: e.target.value })}
              />
            </label>
            <label>
              Usage rights
              <Input value={d.rights} onChange={(e) => change(i, { rights: e.target.value })} />
            </label>
            <select
              aria-label={"Pricing for deliverable " + (i + 1)}
              className={selectStyle}
              value={d.kind}
              onChange={(e) => change(i, { kind: e.target.value as typeof d.kind })}
            >
              <option value="priced">Billable</option>
              <option value="included">Included</option>
              <option value="excluded">Excluded</option>
            </select>
            <Button
              variant="ghost"
              type="button"
              onClick={() =>
                set({ ...scope, deliverables: scope.deliverables.filter((_, j) => i !== j) })
              }
            >
              Remove
            </Button>
          </fieldset>
        ))}
        <div className="flex flex-wrap gap-2">
          <Button
            type="button"
            variant="outline"
            disabled={scope.deliverables.length >= 40}
            onClick={() => set({ ...scope, deliverables: [...scope.deliverables, blankLine] })}
          >
            Add deliverable
          </Button>
          <Button type="button" onClick={() => void save()}>
            Review and save brief
          </Button>
        </div>
        {initial && JSON.stringify(scope) !== JSON.stringify(initial.scope) && (
          <p>Unsaved changes. Pricing below uses the saved brief.</p>
        )}
        <p role="status">{status}</p>
      </fieldset>
    </details>
  );
}
function Pricing({ data, refresh }: { data: Workspace; refresh: Refresh }) {
  const b = data.brief!,
    scope = b.scope,
    previous = data.quotes[0],
    { templates, rates } = data.catalog;
  const review = useQuery({
    queryKey: ["internal-sales-review", previous?.id, previous?.status, b.version],
    enabled: !!previous,
    queryFn: () => fetchSalesReview({ data: previous!.id }),
    retry: false,
    staleTime: 0,
  });
  const lines = scope.deliverables.filter((d) => d.kind === "priced");
  const pending = useRef<{ key: string; id: string } | null>(null);
  const [prices, setPrices] = useState<SalesDraft["prices"]>(() =>
    lines.map(() => ({ unitPrice: null, rateId: null, discount: 0, reason: "" })),
  );
  const [templateId, template] = useState("");
  const [paymentTerms, terms] = useState("");
  const [validUntil, valid] = useState("");
  const [busy, saving] = useState(false);
  const [status, message] = useState("");
  if (previous?.accepted_quote_id)
    return <p>Client acceptance recorded. Refer scope changes for change-order review.</p>;
  if (previous && ["pending_approval", "approved"].includes(previous.status))
    return (
      <p>
        {previous.status === "approved"
          ? "Approved. Awaiting authorized issue."
          : "Waiting for the assigned manager."}
      </p>
    );
  const change = (index: number, patch: Partial<SalesDraft["prices"][number]>) =>
    setPrices(prices.map((d, i) => (i === index ? { ...d, ...patch } : d)));
  let offer: ReturnType<typeof calculateSalesOffer> | undefined,
    problem = "";
  try {
    offer = calculateSalesOffer(scope, prices, rates);
  } catch (e) {
    problem = e instanceof Error ? e.message : "Check pricing";
  }
  async function save() {
    if (!offer || !templateId || !validUntil || !paymentTerms.trim() || busy) return;
    const lines = offer.lines.map(
      (l) =>
        l.quantity +
        " × " +
        l.service +
        " · " +
        money(l.total, scope.currency) +
        (l.exception ? " · " + l.reason : ""),
    );
    if (
      !window.confirm(
        [
          "Save a draft for " + scope.title + " v" + b.version + "?",
          ...lines,
          "Total " + money(offer.total, scope.currency),
          offer.aboveBudget
            ? "This exceeds the budget. Confirm the overrun for manager review."
            : "",
          paymentTerms + " · valid until " + validUntil,
        ].join("\n"),
      )
    )
      return;
    saving(true);
    try {
      const key = JSON.stringify([
        b.id,
        b.version,
        templateId,
        previous?.id,
        review.data?.digest,
        prices,
        paymentTerms,
        validUntil,
      ]);
      if (pending.current?.key !== key) pending.current = { key, id: crypto.randomUUID() };
      const q = await confirmSalesDraft({
        data: {
          briefId: b.id,
          version: b.version,
          templateId,
          previousId: previous?.id,
          previousDigest: review.data?.digest,
          prices,
          paymentTerms,
          validUntil,
          overBudget: offer.aboveBudget,
          receiptId: pending.current.id,
        },
      });
      pending.current = null;
      await refresh();
      if (previous) await review.refetch({ throwOnError: false });
      message("Saved " + q.number);
    } catch {
      message("Could not save this quote. Refresh the project and check the current pricing.");
    } finally {
      saving(false);
    }
  }
  return (
    <details>
      <summary className="cursor-pointer font-medium">
        {previous ? "Prepare a revision" : "Open a quote"} · {scope.currency}
      </summary>
      <fieldset disabled={busy} className="mt-4 space-y-4">
        <label className="block">
          Business unit template
          <select
            className={selectStyle}
            value={templateId}
            onChange={(e) => template(e.target.value)}
          >
            <option value="">Select template</option>
            {templates.map((t) => (
              <option key={t.id} value={t.id}>
                {t.name}
              </option>
            ))}
          </select>
        </label>
        {lines.map((l, i) => {
          const p = prices[i];
          return (
            <fieldset key={i} className="grid gap-3 rounded-lg border p-3 sm:grid-cols-2">
              <legend>
                {l.quantity} × {l.service}
              </legend>
              <label>
                Price source
                <select
                  className={selectStyle}
                  value={p.rateId ?? ""}
                  onChange={(e) => {
                    const r = rates.find((x) => x.id === e.target.value);
                    change(i, {
                      rateId: r?.id ?? null,
                      unitPrice: null,
                      expectedRate: r?.unit_price ?? null,
                    });
                  }}
                >
                  <option value="">Custom rate</option>
                  {rates
                    .filter(
                      (r) =>
                        r.service.trim().toLowerCase() === l.service.trim().toLowerCase() &&
                        r.currency === scope.currency &&
                        r.unit_price != null,
                    )
                    .map((r) => (
                      <option key={r.id} value={r.id}>
                        {r.service} · {r.unit_price}
                      </option>
                    ))}
                </select>
              </label>
              <label>
                Unit price
                <Input
                  type="number"
                  step="0.01"
                  min="0"
                  value={p.unitPrice ?? p.expectedRate ?? ""}
                  onChange={(e) =>
                    change(i, { unitPrice: e.target.value === "" ? null : Number(e.target.value) })
                  }
                />
              </label>
              <label>
                Discount (%)
                <Input
                  type="number"
                  min="0"
                  max="100"
                  step="0.01"
                  value={p.discount}
                  onChange={(e) => change(i, { discount: Number(e.target.value) })}
                />
              </label>
              <label>
                Reason for manager
                <Input
                  maxLength={500}
                  value={p.reason}
                  onChange={(e) => change(i, { reason: e.target.value })}
                />
              </label>
            </fieldset>
          );
        })}
        <div className="grid gap-3 sm:grid-cols-2">
          <label>
            Payment terms
            <Input value={paymentTerms} onChange={(e) => terms(e.target.value)} />
          </label>
          <label>
            Valid until
            <Input type="date" value={validUntil} onChange={(e) => valid(e.target.value)} />
          </label>
        </div>
        {offer ? (
          <div className="rounded-lg bg-muted p-4">
            <p className="text-lg font-semibold">{money(offer.total, scope.currency)}</p>
            <p>
              {offer.aboveBudget ? "Over budget" : "Within budget"} ·{" "}
              {money(Math.abs(offer.total - (scope.budget ?? 0)), scope.currency)}
            </p>
            {previous && (
              <p>Previous total · {money(Number(previous.total_value), previous.currency)}</p>
            )}
          </div>
        ) : (
          <p role="status">{problem}</p>
        )}
        <Button
          type="button"
          disabled={
            !offer ||
            !templateId ||
            !validUntil ||
            !paymentTerms.trim() ||
            (!!previous && !review.data)
          }
          onClick={() => void save()}
        >
          Review and save draft
        </Button>
        <p role="status">{status}</p>
      </fieldset>
    </details>
  );
}
