import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { fetchSalesReview, confirmWithdrawal } from "@/server-functions/sales";
export function InternalReview({ quoteId }: { quoteId: string }) {
  const [error, setError] = useState(false);
  const check = useQuery({
    queryKey: ["sales-review-panel", quoteId],
    queryFn: () => fetchSalesReview({ data: quoteId }),
    retry: false,
    staleTime: 0,
  });
  const r = check.data;
  if (!r) return null;
  const q = r.scope;
  return (
    <section aria-label="Internal sales review" className="space-y-3 rounded-xl border p-4 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold">
          Internal review · {q.title} v{r.brief_version}
        </h3>
        <span>{r.reviewer?.name ?? "No eligible manager assigned"}</span>
      </div>
      {r.stale && (
        <p role="alert">The saved scope has changed. Review the new brief before proceeding.</p>
      )}
      <p>
        {q.objective} · {q.audience} · {q.timeline}
      </p>
      <p>Target · {q.kpi}</p>
      <p>
        Budget · {q.currency} {q.budget?.toLocaleString("en")} {r.over_budget && " · Over budget"}
      </p>
      {r.pricing.map((l, i) => (
        <div className="border-t pt-2" key={i}>
          <p className="font-medium">
            {l.quantity} × {l.service} · {q.currency} {l.total.toLocaleString("en")}
          </p>
          <p>
            {l.description} {l.rights}
          </p>
          {l.exception && (
            <div className="my-2 rounded-lg bg-muted p-3">
              <p>
                Standard {l.standard ?? "unlisted"} · Proposed {l.gross} · Discount {l.discount}% ·
                Net {l.net}
              </p>
              <p className="break-words">Reason · {l.reason}</p>
            </div>
          )}
        </div>
      ))}
      {q.deliverables
        .filter((d) => d.kind !== "priced")
        .map((d, i) => (
          <p key={i}>
            {d.kind} · {d.quantity} × {d.service} · {d.description} · {d.rights}
          </p>
        ))}
      {q.dependencies && <p>Dependencies · {q.dependencies}</p>}
      {q.exclusions && <p>Exclusions · {q.exclusions}</p>}
      {r.handoff && (
        <div>
          <p>
            {r.handoff.sheet?.number ?? "Handoff"} ·{" "}
            {r.handoff.sheet?.status.replaceAll("_", " ") ?? r.status.replaceAll("_", " ")}
          </p>
          {r.handoff.blockers.length > 0 && <p>{r.handoff.blockers.join(" · ")}</p>}
          {r.handoff.sheet?.portions.map((line, i) => (
            <p key={i}>
              {line.name} · {line.currency} {line.amount} ·{" "}
              {line.target_invoice_date ?? "Date needed"}
            </p>
          ))}
        </div>
      )}
      {r.canWithdraw && (
        <Button
          type="button"
          variant="outline"
          onClick={async () => {
            if (!window.confirm("Withdraw this approval and expire the unissued quote?")) return;
            try {
              await confirmWithdrawal({ data: quoteId });
              window.location.reload();
            } catch {
              setError(true);
            }
          }}
        >
          Withdraw approval
        </Button>
      )}
      {error && <p role="alert">Only the approving manager can withdraw an unissued quote.</p>}
    </section>
  );
}
