import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  ArrowUpRight,
  Check,
  CheckCircle2,
  Copy,
  FileCheck2,
  LoaderCircle,
  Mail,
  MessageCircle,
  Megaphone,
  AlertCircle,
  RefreshCw,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogTitle,
  DialogHeader,
  DialogTrigger,
  DialogDescription,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import type {
  AssistantType,
  Choice,
  CampaignPlan,
  CampaignStep,
  HandoffPlan,
} from "@/lib/native-workforce";
import { nativeWorkPreview } from "@/server-functions/native-ops";

const labels = {
  campaign: {
    name: "Campaign Manager",
    action: "Plan campaign",
    picker: "Campaign or webinar",
    empty: "No campaigns available. Check campaign ownership and your preparation grant.",
    description:
      "Prepare email and WhatsApp drafts for review. Nothing is saved, scheduled or sent.",
    icon: Megaphone,
  },
  handoff: {
    name: "Job Sheet Assistant",
    action: "Check handoff",
    picker: "Quote",
    empty: "No quotes are currently available to you.",
    description: "Check a quote’s progress and see what Accounting still needs.",
    icon: FileCheck2,
  },
};
function RecordLink({ href, title }: { href: string; title: string }) {
  return (
    <a
      className="inline-flex min-h-9 items-center gap-1 text-sm font-medium text-primary hover:underline"
      href={href}
    >
      {title}
      <ArrowUpRight className="size-4" aria-hidden />
    </a>
  );
}

function DraftCopy({
  channel,
  subject,
  content,
  eligible,
}: {
  channel: "Email" | "WhatsApp";
  subject?: string;
  content: string;
  eligible: number;
}) {
  const [status, setStatus] = useState<"idle" | "copied" | "manual">("idle");
  const Icon = channel === "Email" ? Mail : MessageCircle;
  return (
    <section className="min-w-0 rounded-xl border bg-card p-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <h3 className="flex items-center gap-2 text-sm font-semibold">
          <Icon aria-hidden className="size-4 text-primary" />
          {channel}
          <span className="font-normal text-muted-foreground">· {eligible} eligible</span>
        </h3>
        <Button
          size="sm"
          variant="ghost"
          aria-label={"Copy " + channel + " draft"}
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(subject ? subject + "\n\n" + content : content);
              setStatus("copied");
            } catch {
              setStatus("manual");
            }
          }}
        >
          {status === "copied" ? (
            <Check className="size-4" aria-hidden />
          ) : (
            <Copy className="size-4" aria-hidden />
          )}
          <span aria-live="polite">{status === "copied" ? "Copied" : "Copy draft"}</span>
        </Button>
      </div>
      {subject && <p className="mb-2 break-words text-sm font-semibold">{subject}</p>}
      <p className="whitespace-pre-wrap break-words text-sm leading-relaxed">{content}</p>
      {status === "manual" && (
        <p className="mt-2 text-xs text-muted-foreground" role="status">
          Select the draft above and copy it manually.
        </p>
      )}
    </section>
  );
}

function Messages({ step }: { step: CampaignStep }) {
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">
        {step.timing} · {step.excluded} excluded
      </p>
      {!step.email && !step.whatsapp && (
        <p className="rounded-lg bg-warning/10 p-3 text-sm text-tone-warning-fg">
          No eligible recipients. Review the audience and permissions before using these drafts.
        </p>
      )}
      <DraftCopy channel="Email" eligible={step.email} subject={step.subject} content={step.body} />
      <DraftCopy channel="WhatsApp" eligible={step.whatsapp} content={step.message} />
    </div>
  );
}
function CampaignResult({ plan }: { plan: CampaignPlan }) {
  const [selected, setSelected] = useState(0);
  const step = plan.steps[selected] ?? plan.steps[0];
  return (
    <section className="space-y-4">
      {plan.timing && <p className="text-sm text-muted-foreground">{plan.timing}</p>}
      {plan.steps.length > 1 && (
        <div className="flex flex-wrap gap-2">
          {plan.steps.map((s, i) => (
            <Button
              key={s.purpose}
              size="sm"
              variant={step === s ? "default" : "outline"}
              aria-pressed={step === s}
              onClick={() => setSelected(i)}
            >
              {s.title} · {s.email + s.whatsapp}
            </Button>
          ))}
        </div>
      )}
      {step && <Messages key={step.purpose} step={step} />}
      <p className="text-sm text-muted-foreground">{plan.note}</p>
      <RecordLink title="Open campaign" href={plan.href} />
    </section>
  );
}
function HandoffResult({ plan }: { plan: HandoffPlan }) {
  return (
    <section className="space-y-4">
      <div className="rounded-xl border bg-muted/40 p-4">
        <h3 className="text-base font-semibold">{plan.title}</h3>
        <p className="mt-1 text-sm leading-relaxed">{plan.next}</p>
      </div>
      {plan.sheet && <p className="text-sm font-medium">Job sheet · {plan.sheet}</p>}
      {!!plan.checks.length && (
        <ul className="divide-y rounded-xl border">
          {plan.checks.map((item) => {
            const Icon = item.ok ? CheckCircle2 : AlertCircle;
            return (
              <li key={item.label} className="flex gap-3 p-3 text-sm">
                <Icon
                  aria-hidden
                  className={
                    "mt-0.5 size-4 shrink-0 " +
                    (item.ok ? "text-tone-success-fg" : "text-tone-warning-fg")
                  }
                />
                <div>
                  <span className="sr-only">{item.ok ? "Confirmed" : "Needs review"}</span>
                  <p className="font-medium">{item.label}</p>
                  <p className="text-muted-foreground">{item.detail}</p>
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <RecordLink href={plan.href} title={plan.sheet ? "Open job sheet" : "Open quote"} />
    </section>
  );
}
function Waiting() {
  return (
    <p role="status" className="flex items-center gap-2 py-3 text-sm text-muted-foreground">
      <LoaderCircle className="size-4 animate-spin" aria-hidden />
      Checking your records…
    </p>
  );
}
function Problem({ refresh }: { refresh: () => void }) {
  return (
    <div role="alert" className="space-y-3 text-sm">
      <p>This preview is unavailable. Refresh to check the current record and permissions.</p>
      <Button size="sm" variant="outline" onClick={refresh}>
        <RefreshCw aria-hidden className="size-4" />
        Refresh list
      </Button>
    </div>
  );
}
function Result({
  picker,
  choice,
  kind,
  refresh,
  actorId,
}: {
  picker: import("react").ReactNode;
  choice: Choice;
  kind: AssistantType;
  refresh: () => void;
  actorId: string;
}) {
  const plan = useQuery({
    queryKey: ["native-work", actorId, kind, choice.id, choice.sessionId],
    queryFn: () =>
      nativeWorkPreview({
        data:
          kind === "campaign"
            ? { action: "campaign", campaignId: choice.id, sessionId: choice.sessionId }
            : { action: "handoff", quoteId: choice.id },
      }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchInterval: 60000,
  });
  if (plan.isPending) return <Waiting />;
  if (plan.isError || !plan.data || plan.data.kind !== kind) return <Problem refresh={refresh} />;
  return (
    <>
      {picker}
      {plan.data.kind === "campaign" ? (
        <CampaignResult plan={plan.data} />
      ) : (
        <HandoffResult plan={plan.data} />
      )}
    </>
  );
}
const keyOf = (c: Choice) => c.sessionId ?? c.id;
function Picker({ kind, actorId }: { kind: AssistantType; actorId: string }) {
  const [selection, select] = useState<string>();
  const listing = useQuery({
    queryKey: ["native-work-list", actorId, kind],
    queryFn: () => nativeWorkPreview({ data: { action: "list", kind } }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
    refetchInterval: 60000,
  });
  const refresh = () => {
    select(undefined);
    void listing.refetch();
  };
  if (listing.isPending) return <Waiting />;
  if (listing.isError || listing.data?.kind !== "list") return <Problem refresh={refresh} />;
  const choices = listing.data.choices;
  if (!choices.length)
    return <p className="py-4 text-sm text-muted-foreground">{labels[kind].empty}</p>;
  const choice = selection ? choices.find((c) => keyOf(c) === selection) : choices[0];
  if (!choice) return <Problem refresh={refresh} />;
  const picker = (
    <label className="block space-y-1.5 text-sm font-medium">
      <span>{labels[kind].picker}</span>
      <select
        aria-label={labels[kind].picker}
        value={keyOf(choice)}
        className="block h-10 w-full min-w-0 rounded-lg border bg-background px-2 text-sm font-normal"
        onChange={(e) => select(e.target.value)}
      >
        {choices.map((c) => (
          <option key={keyOf(c)} value={keyOf(c)}>
            {c.name} · {c.detail}
          </option>
        ))}
      </select>
    </label>
  );
  return (
    <Result
      picker={picker}
      actorId={actorId}
      key={keyOf(choice)}
      kind={kind}
      choice={choice}
      refresh={refresh}
    />
  );
}
export function WorkforceAssistant({ actorId, kind }: { actorId: string; kind: AssistantType }) {
  const label = labels[kind];
  const Icon = label.icon;
  return (
    <Dialog>
      <DialogTrigger asChild>
        <Button variant="outline" size="sm">
          <Icon className="size-4" aria-hidden />
          {label.action}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] w-[calc(100%-1.5rem)] max-w-xl overflow-y-auto rounded-xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon aria-hidden className="size-5 text-primary" />
            {label.name}
          </DialogTitle>
          <DialogDescription>{label.description}</DialogDescription>
        </DialogHeader>
        <Picker key={actorId} actorId={actorId} kind={kind} />
      </DialogContent>
    </Dialog>
  );
}
