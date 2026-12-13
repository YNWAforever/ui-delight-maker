import { CallbackPreview } from "./callback-preview";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowRight,
  ArrowLeft,
  Building2,
  CircleHelp,
  LoaderCircle,
  RefreshCw,
  Search,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogTrigger,
} from "@/components/ui/dialog";
import type { ClientBrief, ClientSelection } from "@/lib/client-360";
import { client360Preview } from "@/server-functions/native-ops";

const scopeNames = { account: "Account", client: "Client", lead_only: "Lead only" };
const sections = [
  ["interactions", "Recent interactions"],
  ["commitments", "Current commitments"],
  ["opportunities", "Open opportunities"],
  ["quotes", "Quotes"],
  ["campaigns", "Campaign activity"],
  ["job_sheets", "Job sheets"],
  ["renewals", "Upcoming renewals"],
] as const;

function ClientSummary({ brief }: { brief: ClientBrief }) {
  const checked = new Intl.DateTimeFormat("en-GB", {
    timeZone: brief.timezone,
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(brief.as_of));
  return (
    <div className="space-y-4 [overflow-wrap:anywhere]">
      <header className="rounded-xl border bg-muted/40 p-4">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-md bg-primary/10 px-2 py-1 text-xs font-semibold text-primary">
            {scopeNames[brief.scope]}
          </span>
          <span className="text-xs text-muted-foreground">Updated {brief.date}</span>
        </div>
        <h3 className="mt-2 text-lg font-semibold">{brief.name}</h3>
        <div className="text-sm first-letter:uppercase">{brief.stage}</div>
        {brief.scope === "lead_only" && (
          <p className="mt-2 text-xs text-muted-foreground">
            This enquiry has no confirmed account link.
          </p>
        )}
      </header>
      {sections.map(
        ([key, title]) =>
          brief[key].length > 0 && (
            <section key={key}>
              <h4 className="mb-1 text-sm font-semibold">{title}</h4>
              <ul className="divide-y rounded-xl border">
                {brief[key].map((fact, i) => (
                  <li key={i} className="space-y-1 px-4 py-3 text-sm">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <span className="font-medium">{fact.source}</span>
                      <time className="text-xs tabular-nums text-muted-foreground">
                        {fact.date}
                      </time>
                    </div>
                    <div className="first-letter:uppercase">
                      {fact.detail}
                      {"stage" in fact && typeof fact.stage === "string" && (
                        <span className="font-medium text-primary"> · {fact.stage}</span>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          ),
      )}
      {brief.opportunities.length > 1 && (
        <p className="text-sm">Confirm which opportunity you mean before following up.</p>
      )}
      <aside className="rounded-xl bg-primary/5 p-4 text-sm">
        <div className="mb-1 flex items-center gap-2 font-medium text-primary">
          <CircleHelp aria-hidden className="size-4" />
          Suggested question
        </div>
        {brief.suggested_question}
      </aside>
      <footer className="space-y-1 text-xs text-muted-foreground">
        <p>
          Checked {checked} · {brief.timezone}
        </p>
        <p>Only verified records you can access are shown. Other activity may exist.</p>
      </footer>
    </div>
  );
}
type Props = { actorId: string; briefingReference?: string; canCallback?: boolean };
function ClientLookup({ actorId, briefingReference, canCallback }: Props) {
  const [name, setName] = useState("");
  const [selection, select] = useState<ClientSelection>(
    briefingReference ? { briefing_reference: briefingReference } : {},
  );
  const result = useQuery({
    queryKey: ["client-360", actorId, selection],
    queryFn: () => client360Preview({ data: { ...selection, page: selection.page ?? 1 } }),
    gcTime: 0,
    staleTime: 0,
    retry: false,
    refetchOnMount: "always",
  });
  const data = result.data;
  const query = name.trim();
  return (
    <>
      <form
        className="flex items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (query.length < 2) return;
          if (selection.query === query && (!selection.page || selection.page === 1))
            void result.refetch();
          else select({ query });
        }}
      >
        <Input
          type="search"
          className="min-w-0 flex-1"
          aria-label="Company or lead name"
          placeholder="Company or lead name"
          value={name}
          maxLength={120}
          onChange={(e) => setName(e.target.value)}
        />
        <Button type="submit" disabled={query.length < 2} size="sm">
          <Search className="size-4" aria-hidden />
          Search
        </Button>
      </form>
      <div className="flex flex-wrap items-center justify-between gap-2">
        {Object.keys(selection).length > 0 ? (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setName("");
              select({});
            }}
          >
            <ArrowLeft aria-hidden className="size-4" />
            All records
          </Button>
        ) : (
          <span className="text-xs font-medium text-muted-foreground">Your records</span>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={result.isFetching}
          onClick={() => void result.refetch()}
        >
          <RefreshCw className="size-4" aria-hidden />
          Refresh
        </Button>
      </div>
      {result.isFetching ? (
        <div role="status" className="flex items-center gap-2 py-5 text-sm text-muted-foreground">
          <LoaderCircle className="size-4 animate-spin" aria-hidden />
          Checking your records…
        </div>
      ) : result.isError || !data ? (
        <p role="alert" className="py-5 text-sm">
          Could not check access. Refresh to try again.
        </p>
      ) : data.status === "unavailable" ? (
        <p role="status" className="py-5 text-sm">
          {data.next_action}
        </p>
      ) : data.status === "brief" ? (
        <>
          <ClientSummary brief={data} />
          {canCallback && <CallbackPreview actorId={actorId} clientReference={data.reference} />}
        </>
      ) : (
        <>
          <p className="text-sm font-medium">
            {selection.query
              ? "Which record do you mean?"
              : "Select one record to view its history."}
          </p>
          <ul className="divide-y overflow-hidden rounded-xl border">
            {data.choices.map((c) => (
              <li key={c.reference}>
                <button
                  type="button"
                  className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-muted focus-visible:bg-muted"
                  onClick={() => {
                    setName("");
                    select({ reference: c.reference });
                  }}
                >
                  <span className="min-w-0">
                    <span className="block text-sm font-semibold [overflow-wrap:anywhere]">
                      {c.name}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      {scopeNames[c.scope]} · Updated {c.date}
                    </span>
                  </span>
                  <ArrowRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
          {(data.page > 1 || data.more) && (
            <div className="flex items-center justify-end gap-2">
              {data.page > 1 && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => select({ ...selection, page: data.page - 1 })}
                >
                  Previous
                </Button>
              )}
              {data.more && (
                <Button size="sm" onClick={() => select({ ...selection, page: data.page + 1 })}>
                  Next
                </Button>
              )}
            </div>
          )}
        </>
      )}
    </>
  );
}
export function Client360(props: Props) {
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button
          variant={props.briefingReference ? "ghost" : "outline"}
          size="sm"
          className={props.briefingReference ? "h-7 px-2 text-xs text-primary" : undefined}
        >
          <Building2 aria-hidden className="size-4" />
          Client 360
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-2xl gap-3 overflow-y-auto rounded-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Building2 aria-hidden className="size-5 text-primary" />
            Client 360
          </DialogTitle>
          <DialogDescription>Read-only briefing for one account, client or lead.</DialogDescription>
        </DialogHeader>
        <ClientLookup key={props.actorId + (props.briefingReference ?? "")} {...props} />
      </DialogContent>
    </Dialog>
  );
}
