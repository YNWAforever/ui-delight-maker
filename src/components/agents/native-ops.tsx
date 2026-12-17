import { CallbackPreview } from "./callback-preview";
import { Client360 } from "./client-360";
import { DailyBriefing } from "./sales-briefing";
import { WorkforceAssistant } from "./workforce-assistant";
import { type ReactNode, useState, useRef } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Activity,
  ArrowUpRight,
  ArrowLeft,
  CheckCircle2,
  ClipboardCheck,
  History,
  Play,
  RefreshCw,
  ShieldCheck,
  Users,
  BarChart3,
  HeartPulse,
  Pause,
} from "lucide-react";
import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { WorkspaceHeader } from "@/components/sales/workspace-header";
import { formatDateTime } from "@/lib/format";
import { nativeRoles, rules, runnable, checkRole, type CheckRole } from "@/lib/native-ops";
import {
  getNativeOps,
  runNativeOps,
  changeNativePolicy,
  decideNativeFinding,
  explainNativeFinding,
} from "@/server-functions/native-ops";

type View = Awaited<ReturnType<typeof getNativeOps>>;
type Finding = View["findings"][number];
const sections = [
  ["overview", "Overview", BarChart3],
  ["workforce", "Agent Workforce", Users],
  ["tasks", "Tasks & Approvals", ClipboardCheck],
  ["health", "System Health", HeartPulse],
  ["history", "History & Costs", History],
] as const;
const nameOf = (k: CheckRole) => nativeRoles.find((r) => r.key === k)!.name;
const tint = {
  approvals: "bg-warning/10 text-tone-warning-fg",
  health: "bg-info/10 text-tone-info-fg",
  quality: "bg-success/10 text-tone-success-fg",
};
const icons = { approvals: ClipboardCheck, health: Activity, quality: ShieldCheck };
function href(f: Finding) {
  switch (rules[f.rule].area) {
    case "clients":
      return "/clients/" + f.target;
    case "quotes":
      return "/quotes/" + f.target;
    case "campaigns":
      return "/campaigns/" + f.target;
    case "agents":
      return "/agents?legacy=true&runId=" + f.target;
    case "approvals":
      return "/approvals?reviewId=" + encodeURIComponent(f.target);
    default:
      return "/settings";
  }
}
function Evidence({
  item: f,
  view,
  refresh,
}: {
  item: Finding;
  view: View;
  refresh: () => Promise<unknown>;
}) {
  const [action, choose] = useState<"acknowledged" | "expected" | null>(null);
  const [reason, setReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, say] = useState("");
  const rule = rules[f.rule];
  const Icon = rule.area === "clients" ? History : icons[f.role];
  async function save() {
    if (!action || busy) return;
    setBusy(true);
    try {
      await decideNativeFinding({ data: { id: f.id, version: f.version, reason, action } });
      choose(null);
      await refresh();
    } catch {
      say("Refresh this finding before trying again.");
    } finally {
      setBusy(false);
    }
  }
  async function explain() {
    setBusy(true);
    try {
      const result = await explainNativeFinding({
        data: { id: f.id, version: f.version, mode: view.simulation ? "simulate" : "billable" },
      });
      say(result.text ?? result.reason ?? "Explanation unavailable");
    } catch {
      say("Explanation unavailable. Check the original evidence.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <li className="flex gap-3 p-4 sm:p-5">
      <span
        className={
          "mt-0.5 flex size-9 shrink-0 items-center justify-center rounded-lg " + tint[f.role]
        }
      >
        <Icon aria-hidden className="size-5" />
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
          <h3 className="text-sm font-semibold">{rule.title}</h3>
          <a
            className="inline-flex min-h-7 max-w-full items-center gap-1 break-words text-sm font-medium text-primary hover:underline"
            href={href(f)}
          >
            {f.label}
            <ArrowUpRight aria-hidden className="size-4 shrink-0" />
          </a>
        </div>
        <p className="text-sm text-muted-foreground">{rule.next}</p>
        <p className="text-xs text-muted-foreground">
          {rule.area === "clients" ? "Revenue & Renewal" : nameOf(f.role)} ·{" "}
          {formatDateTime(f.lastSeen)} · {f.changed ? "Changed since scan" : f.state}
        </p>
        {view.canRun && !f.changed && (
          <div className="flex flex-wrap gap-2 pt-1">
            {f.state === "open" && !action && (
              <>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() => choose("acknowledged")}
                >
                  Acknowledge
                </Button>
                {["shared_address", "repeated_join"].includes(f.rule) && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() => choose("expected")}
                  >
                    Mark expected for 7 days
                  </Button>
                )}
              </>
            )}
            {(view.explain || view.simulation) &&
              !action &&
              !view.policies.find((p) => p.role_key === f.role)?.paused && (
                <Button variant="outline" size="sm" disabled={busy} onClick={() => void explain()}>
                  {view.simulation ? "Preview simulated explanation" : "Explain with DeepSeek"}
                </Button>
              )}
            {action && (
              <div className="w-full space-y-2">
                <label className="block text-sm">
                  Reason for {action === "expected" ? "a seven-day exception" : "acknowledgement"}
                  <textarea
                    className="mt-1 block w-full rounded-lg border bg-background p-2"
                    placeholder="At least 10 characters. Omit contact details."
                    maxLength={500}
                    value={reason}
                    onChange={(e) => setReason(e.target.value)}
                  />
                </label>
                <Button
                  size="sm"
                  disabled={busy || reason.trim().length < 10}
                  onClick={() => void save()}
                >
                  Confirm
                </Button>
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => choose(null)}>
                  Cancel
                </Button>
              </div>
            )}
          </div>
        )}
        {message && (
          <p role="status" className="text-sm">
            {message}
          </p>
        )}
      </div>
    </li>
  );
}
function MaintenanceStatus({ view }: { view: View }) {
  const [copied, setCopied] = useState("");
  const snapshot = view.maintenance;
  if (!snapshot) return null;
  const { schedule, reports, audit } = snapshot;
  const busy = new Set(view.policies.filter((p) => p.paused).map((p) => p.role_key));
  async function copy(report: string) {
    try {
      await navigator.clipboard.writeText(report);
      setCopied("Copied the redacted case.");
    } catch {
      setCopied("Select the case text and copy it manually.");
    }
  }
  return (
    <>
      {schedule.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-base font-semibold">Automatic checks</h2>
          <ul className="divide-y rounded-xl border bg-card text-sm">
            {schedule.map(({ role, status, last, next, success }) => {
              const Icon = icons[role];
              const paused = busy.has(role);
              return (
                <li key={role} className="flex flex-wrap items-center justify-between gap-3 p-4">
                  <div className="flex items-center gap-3">
                    <span className={"rounded-lg p-2 " + tint[role]}>
                      <Icon aria-hidden className="size-4" />
                    </span>
                    <div>
                      <h3 className="font-medium">{nameOf(role)}</h3>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {role === "quality" ? "Daily at 00:00 UTC" : "Every 15 minutes"}
                        {last ? " · Scheduled " + formatDateTime(last) : ""}
                        {success ? " · Last success " + formatDateTime(success) : ""}
                      </p>
                    </div>
                  </div>
                  <div className="sm:text-right">
                    <p
                      className={
                        ["Overdue", "Stalled", "Blocked", "Failed"].includes(status) && !paused
                          ? "font-medium text-tone-warning-fg"
                          : "font-medium"
                      }
                    >
                      {paused ? "Paused" : status}
                    </p>
                    {!paused && next && (
                      <p className="mt-1 text-xs text-muted-foreground">
                        Next window · {formatDateTime(next)}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      <section className="space-y-2 rounded-xl border bg-card p-4">
        <h2 className="font-semibold">AI Quality Auditor</h2>
        <p className="text-sm text-muted-foreground">
          Checks explanations before display. Your last 24 hours · {audit?.withheld ?? 0} withheld ·{" "}
          {audit?.unknown ?? 0} with unknown cost
        </p>
        {view.simulation && (
          <p className="text-sm">Simulated examples are excluded from provider totals.</p>
        )}
      </section>
      {view.canConfigure && reports && (
        <section className="space-y-3 rounded-xl border bg-card p-4">
          <h2 className="font-semibold">Technical Maintenance</h2>
          <p className="text-sm text-muted-foreground">
            OpenCode Go reviews start with a developer. Copying a case sends nothing.
          </p>
          {!reports.length && <p className="text-sm">No current worker incidents in the pilot.</p>}
          {reports.map((report) => (
            <div key={report} className="space-y-3 border-t pt-3">
              <pre className="whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-xs leading-relaxed">
                {report}
              </pre>
              <Button size="sm" variant="outline" onClick={() => void copy(report)}>
                Copy for OpenCode Go
              </Button>
            </div>
          ))}
          {copied && (
            <p role="status" className="text-sm">
              {copied}
            </p>
          )}
        </section>
      )}
    </>
  );
}

export function NativeOps({
  actorId,
  legacy,
  initialLegacy = false,
}: {
  actorId: string;
  legacy: ReactNode;
  initialLegacy?: boolean;
}) {
  const [past, showPast] = useState(initialLegacy);
  const [tab, setTab] = useState("overview");
  const [pending, setPending] = useState<string | null>(null);
  const [notice, setNotice] = useState("");
  const [editing, edit] = useState<CheckRole | null>(null);
  const [reason, setReason] = useState("");
  const lock = useRef(false);
  const dash = useQuery({
    queryKey: ["native-ai-ops", actorId],
    queryFn: () => getNativeOps(),
    staleTime: 0,
    refetchInterval: 45000,
    retry: false,
    enabled: !past,
  });
  const view = dash.data;
  if (past)
    return (
      <>
        <div className="flex items-center gap-3 border-b bg-muted/40 px-4 py-3 md:px-6">
          <Button
            size="sm"
            variant="outline"
            onClick={() => {
              showPast(false);
              setTab("overview");
            }}
          >
            <ArrowLeft className="size-4" aria-hidden />
            Back to AI Ops
          </Button>
          <span className="text-sm font-medium">Legacy Workforce</span>
        </div>
        {legacy}
      </>
    );
  if (dash.isError)
    return (
      <div role="alert" className="space-y-4 p-6">
        <p>AI Ops could not refresh. Check your access or try again.</p>
        <Button variant="outline" onClick={() => void dash.refetch()}>
          Refresh
        </Button>
        <Button variant="ghost" onClick={() => showPast(true)}>
          Legacy Workforce
        </Button>
      </div>
    );
  if (!view)
    return (
      <p role="status" className="p-6">
        Loading AI Ops…
      </p>
    );
  const { findings, jobs, policies, usage } = view;
  const locations: Record<string, [string, string, string]> = {
    lead: [
      "/revenue-desk",
      "Open Revenue Desk",
      "Identify missing information and prepare qualification questions.",
    ],
    followup: [
      "/revenue-desk",
      "Open Revenue Desk",
      "Draft a reply for a selected lead. Review permissions before contacting anyone.",
    ],
    quote: [
      "/revenue-desk",
      "Open Revenue Desk",
      "Check scope and catalogue rates before opening the quote editor.",
    ],
    relationships: [
      "/accounts",
      "Open accounts",
      "Review lifecycle, recorded health and the account’s next step.",
    ],
    renewal: [
      "/renewals",
      "Open renewals",
      "Review upcoming renewals and inactivity. Automatic reminders run with the health check.",
    ],
  };
  const enabled = runnable.filter((k) => !policies.find((p) => p.role_key === k)?.paused);
  const active = findings.filter((f) => f.state !== "expected");
  const waiting = active.filter((f) => ["overdue", "changes"].includes(f.rule));
  const issues = active.filter((f) => f.role === "health" && rules[f.rule].area !== "clients");
  const next = active.filter((f) => !waiting.includes(f) && !issues.includes(f));
  const recent = jobs[0];
  const latest = view.maintenance?.latest ?? jobs;
  const complete = (...keys: CheckRole[]) =>
    keys.every(
      (k) =>
        latest.find((j) => j.role_key === k)?.state === "completed" &&
        !policies.some((p) => p.role_key === k && p.paused) &&
        !view.maintenance?.schedule.some(
          (s) => s.role === k && ["Overdue", "Stalled", "Blocked", "Failed"].includes(s.status),
        ),
    );
  const coverage = (label: string) =>
    label === "System issues"
      ? complete("health")
      : label === "Waiting on others" || label === "Waiting for review"
        ? complete("approvals")
        : complete("quality", "approvals");
  const missing = enabled.filter((r) => !complete(r));
  async function act(key: string, work: () => Promise<string>) {
    if (lock.current) return;
    lock.current = true;
    setPending(key);
    setNotice("");
    try {
      const msg = await work();
      await dash.refetch();
      setNotice(msg);
    } catch {
      setNotice("Could not complete this request. Check History & Costs before retrying.");
      await dash.refetch();
    } finally {
      lock.current = false;
      setPending(null);
    }
  }
  function run(keys: readonly CheckRole[]) {
    void act(keys.length === 1 ? keys[0] : "all", async () => {
      const result = await Promise.allSettled(
        keys.map((role) => runNativeOps({ data: { role, key: crypto.randomUUID() } })),
      );
      const done = result.filter(
        (r) => r.status === "fulfilled" && r.value.state === "completed",
      ).length;
      return done === keys.length
        ? done === 1
          ? "Check completed."
          : "All " + done + " checks completed."
        : done + " of " + keys.length + " completed. Check History & Costs for details.";
    });
  }
  function group(title: string, items: Finding[], empty: string) {
    return (
      <section className="space-y-3">
        <h2 className="flex items-center gap-2 text-base font-semibold">
          {title}
          <span className="rounded-full bg-muted px-2 py-0.5 text-xs tabular-nums">
            {items.length || coverage(title) ? items.length : "—"}
          </span>
        </h2>
        {items.length ? (
          <ul className="divide-y rounded-xl border bg-card shadow-sm">
            {items.map((f) => (
              <Evidence key={f.id + ":" + f.version} item={f} view={view!} refresh={dash.refetch} />
            ))}
          </ul>
        ) : (
          <div className="flex items-center gap-2 rounded-xl border bg-card p-4 text-sm text-muted-foreground">
            {coverage(title) ? (
              <>
                <CheckCircle2 className="size-4 shrink-0" aria-hidden />
                {empty}
              </>
            ) : (
              "Check incomplete. Run the relevant check for a current result."
            )}
          </div>
        )}
      </section>
    );
  }
  const historyButton = (
    <Button key="legacy" size="sm" variant="outline" onClick={() => showPast(true)}>
      Legacy Workforce
    </Button>
  );
  return (
    <>
      <WorkspaceHeader
        context="Operate"
        title="AI Ops"
        description="Review your checks, resolve blockers and track agent activity."
        secondaryActions={[
          historyButton,
          <Button
            key="refresh"
            size="sm"
            variant="ghost"
            onClick={() => void dash.refetch()}
            disabled={dash.isFetching}
          >
            <RefreshCw className="size-4" aria-hidden />
            Refresh
          </Button>,
        ]}
        primaryAction={
          view.canRun ? (
            <Button size="sm" disabled={!!pending || !enabled.length} onClick={() => run(enabled)}>
              <Play className="size-4" aria-hidden />
              {pending ? "Working…" : "Run checks"}
            </Button>
          ) : undefined
        }
      />
      <Tabs value={tab} onValueChange={setTab} className="space-y-5 px-4 py-5 md:px-6">
        <div className="overflow-x-auto">
          <TabsList className="w-max">
            {sections.map(([k, label, Icon]) => (
              <TabsTrigger key={k} value={k} className="gap-1.5" onClick={() => setTab(k)}>
                <Icon aria-hidden className="size-4" />
                {label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>
        {(notice || pending) && (
          <p role="status" className="rounded-lg bg-muted px-4 py-3 text-sm">
            {pending ? "Checking the current records…" : notice}
          </p>
        )}
        <TabsContent value="overview" className="space-y-6">
          <div className="grid grid-cols-2 divide-x rounded-xl border bg-card shadow-sm lg:grid-cols-4">
            {[
              ["Needs action", next.length],
              ["Waiting for review", waiting.length],
              ["System issues", issues.length],
              ["Checks enabled", enabled.length + " / 3"],
            ].map(([k, v]) => (
              <div key={k} className="p-4">
                <p className="text-sm text-muted-foreground">{k}</p>
                <p className="mt-1 text-2xl font-semibold tabular-nums">
                  {!v && !coverage(String(k)) ? "—" : v}
                </p>
              </div>
            ))}
          </div>
          {view.cutover && view.canRun && (
            <div className="flex flex-wrap items-center gap-2">
              <DailyBriefing
                actorId={actorId}
                canClient360={view.canClient360}
                canSalesActions={view.canSalesActions}
                canCallback={view.canCallback}
              />
              {view.canClient360 && <Client360 actorId={actorId} canCallback={view.canCallback} />}
              <WorkforceAssistant actorId={actorId} kind="campaign" />
              {view.canCallback && <CallbackPreview actorId={actorId} />}
              <WorkforceAssistant actorId={actorId} kind="handoff" />
            </div>
          )}
          {recent && missing.length > 0 && (
            <p className="text-sm text-muted-foreground">
              Checks incomplete · {missing.map(nameOf).join(", ")}
            </p>
          )}
          {!recent ? (
            <div className="rounded-xl border border-dashed p-6">
              <h2 className="font-semibold">No checks run yet</h2>
              <p className="mt-1 text-sm text-muted-foreground">
                {view.canRun
                  ? "Run checks to inspect the records you can access."
                  : "Ask an authorized operator to review the workforce."}
              </p>
            </div>
          ) : (
            <>
              <p className="text-sm text-muted-foreground">
                Latest check · {nameOf(recent.role_key)} · {recent.state} ·{" "}
                {formatDateTime(recent.created_at)}
              </p>
              {view.simulation && (
                <p className="text-xs text-muted-foreground">
                  DeepSeek previews use simulated responses. No data leaves ClientOps.
                </p>
              )}
              {group("My next actions", next, "No open findings from your recorded checks.")}
              <div className="grid gap-5 xl:grid-cols-2">
                {group("Waiting on others", waiting, "No outstanding reviews found.")}
                {group("System issues", issues, "No open system findings.")}
              </div>
            </>
          )}
          {view.legacy && (
            <p className="text-sm text-muted-foreground">
              Legacy Workforce · {view.legacy.total} runs · {view.legacy.waiting} waiting ·{" "}
              {view.legacy.linked} linked to open approvals · {view.legacy.running} marked running
            </p>
          )}
        </TabsContent>
        <TabsContent value="workforce" className="space-y-6">
          {["System maintenance", "Business operations", "Sales & clients"].map((team) => (
            <section key={team}>
              <h2 className="mb-3 text-base font-semibold">{team}</h2>
              <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                {nativeRoles
                  .filter((r) => r.team === team)
                  .map((r) => {
                    const role = checkRole.safeParse(r.key).data;
                    const p = policies.find((x) => x.role_key === role);
                    const last = latest.find((j) => j.role_key === role);
                    const assistant =
                      view.cutover && (r.key === "handoff" || r.key === "campaign") ? r.key : null;
                    const location = view.cutover ? locations[r.key] : undefined;
                    const support =
                      r.key === "audit"
                        ? "Validation active"
                        : r.key === "maintenance"
                          ? view.maintenance?.reports
                            ? "Developer review"
                            : "Operator only"
                          : null;
                    const Icon = role ? icons[role] : Users;
                    return (
                      <article
                        key={r.key}
                        className="flex flex-col gap-3 rounded-xl border bg-card p-4 shadow-sm"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span
                            className={
                              "rounded-lg p-2 " +
                              (role ? tint[role] : "bg-muted text-muted-foreground")
                            }
                          >
                            <Icon className="size-5" aria-hidden />
                          </span>
                          <span
                            className={
                              "rounded-full px-2 py-1 text-xs font-medium " +
                              (role && !p?.paused
                                ? "bg-success/10 text-tone-success-fg"
                                : "bg-muted text-muted-foreground")
                            }
                          >
                            {!role
                              ? location
                                ? "Local preview"
                                : assistant
                                  ? view.canRun
                                    ? "On demand"
                                    : "Restricted"
                                  : (support ?? "Planned")
                              : p?.paused
                                ? "Paused"
                                : view.explain
                                  ? "On request"
                                  : view.simulation
                                    ? "Simulation"
                                    : "Rules only"}
                          </span>
                        </div>
                        <div className="flex-1">
                          <h3 className="font-semibold">{r.name}</h3>
                          <p className="mt-1 text-sm text-muted-foreground">
                            {location?.[2] ?? r.purpose}
                          </p>
                        </div>
                        <div className="border-t pt-3 text-xs text-muted-foreground">
                          {r.owner}
                          {role && (
                            <>
                              {" "}
                              ·{" "}
                              {view.schedule
                                ? role === "quality"
                                  ? "Daily"
                                  : "Every 15 minutes"
                                : "On demand"}
                              <p className="mt-1">
                                {last
                                  ? last.state + " · " + formatDateTime(last.created_at)
                                  : "No runs yet"}
                              </p>
                            </>
                          )}
                        </div>
                        {assistant && view.canRun && (
                          <WorkforceAssistant actorId={actorId} kind={assistant} />
                        )}
                        {view.cutover && view.canRun && r.key === "followup" && (
                          <DailyBriefing
                            actorId={actorId}
                            canClient360={view.canClient360}
                            canSalesActions={view.canSalesActions}
                            canCallback={view.canCallback}
                          />
                        )}
                        {view.cutover &&
                          view.canRun &&
                          view.canClient360 &&
                          r.key === "relationships" && (
                            <Client360 actorId={actorId} canCallback={view.canCallback} />
                          )}
                        {view.cutover &&
                          view.canRun &&
                          view.canCallback &&
                          r.key === "campaign" && <CallbackPreview actorId={actorId} />}
                        {location && view.canRun && (
                          <a
                            className="inline-flex items-center gap-1 text-sm font-medium text-primary hover:underline"
                            href={location[0]}
                          >
                            {location[1]}
                            <ArrowUpRight aria-hidden className="size-4" />
                          </a>
                        )}
                        {support && (r.key === "audit" || view.maintenance?.reports) && (
                          <Button size="sm" variant="outline" onClick={() => setTab("health")}>
                            View system health
                          </Button>
                        )}
                        {role && (view.canRun || view.canConfigure) && (
                          <div className="flex gap-2">
                            {view.canRun && !p?.paused && (
                              <Button
                                size="sm"
                                variant="outline"
                                aria-label={"Run now · " + r.name}
                                disabled={!!pending}
                                onClick={() => run([role])}
                              >
                                <Play className="size-3" aria-hidden />
                                Run now
                              </Button>
                            )}
                            {view.canConfigure && (
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={!!pending}
                                onClick={() => {
                                  edit(editing === role ? null : role);
                                  setReason("");
                                }}
                              >
                                {!p?.paused && <Pause className="size-3" aria-hidden />}
                                {p?.paused ? "Resume" : "Pause"}
                              </Button>
                            )}
                          </div>
                        )}
                        {role && editing === role && view.canConfigure && (
                          <div className="space-y-2">
                            <label className="text-sm">
                              Policy reason
                              <textarea
                                className="block w-full rounded border bg-background p-2"
                                maxLength={500}
                                value={reason}
                                onChange={(e) => setReason(e.target.value)}
                              />
                            </label>
                            <Button
                              size="sm"
                              disabled={!!pending || reason.trim().length < 10}
                              onClick={() =>
                                void act("policy", async () => {
                                  await changeNativePolicy({
                                    data: {
                                      role,
                                      version: p?.version ?? 0,
                                      paused: !p?.paused,
                                      reason,
                                    },
                                  });
                                  edit(null);
                                  return "Policy updated.";
                                })
                              }
                            >
                              Confirm {p?.paused ? "resume" : "pause"}
                            </Button>
                          </div>
                        )}
                      </article>
                    );
                  })}
              </div>
            </section>
          ))}
        </TabsContent>
        <TabsContent value="tasks" className="space-y-5">
          {group(
            "Needs a decision",
            active.filter((f) => !issues.includes(f)),
            "No recorded findings to review.",
          )}
          {group(
            "Expected exceptions",
            findings.filter((f) => f.state === "expected"),
            "No active exceptions.",
          )}
          <a className="inline-block text-sm font-medium text-primary underline" href="/approvals">
            Open approvals
          </a>
        </TabsContent>
        <TabsContent value="health" className="space-y-5">
          <MaintenanceStatus view={view} />
          <dl className="divide-y rounded-xl border bg-card text-sm">
            {[
              ["Worker", recent ? "Last check " + recent.state : "No checks recorded"],
              ["Schedule", view.schedule ? "Configured" : "Schedule unavailable"],
              [
                "Read retries",
                view.retries
                  ? view.schedule
                    ? "1 and 5 minutes"
                    : "Awaiting scheduler"
                  : "Disabled",
              ],
              [
                "DeepSeek",
                view.simulation
                  ? "Simulation only · no paid calls"
                  : view.explain
                    ? "Configured · on request"
                    : "Disabled · rules only",
              ],
              ["OpenCode Go", "Developer review only"],
              ["External dispatch", "None for native checks"],
            ].map(([k, v]) => (
              <div className="flex flex-wrap justify-between gap-3 p-4" key={k}>
                <dt>{k}</dt>
                <dd className="text-muted-foreground">{v}</dd>
              </div>
            ))}
          </dl>
          {group("System issues", issues, "No open system findings.")}
        </TabsContent>
        <TabsContent value="history" className="space-y-4">
          <h2 className="text-base font-semibold">Recent native checks</h2>
          <p className="text-sm text-muted-foreground">
            DeepSeek today (UTC) · {usage?.requests ?? 0} calls · {usage?.tokens ?? "—"} tokens ·{" "}
            {usage?.estimated != null
              ? "US$" + (Number(usage.estimated) / 1000000).toFixed(5) + " estimated"
              : usage?.requests
                ? "Cost unknown"
                : "No model charges"}
          </p>
          {jobs.length ? (
            <ol className="divide-y rounded-xl border bg-card">
              {jobs.map((j) => (
                <li key={j.id} className="flex flex-wrap justify-between gap-3 p-4 text-sm">
                  <div>
                    <p className="font-medium">{nameOf(j.role_key)}</p>
                    <p className="text-xs text-muted-foreground">
                      {formatDateTime(j.created_at)} · {j.origin} · {j.attempts}{" "}
                      {j.attempts === 1 ? "attempt" : "attempts"}
                    </p>
                  </div>
                  <div className="text-right">
                    <p>{j.state}</p>
                    <p className="text-xs text-muted-foreground">
                      {j.state === "retry"
                        ? "Due " + formatDateTime(j.due_at)
                        : j.outcome !== "completed"
                          ? j.outcome
                          : null}
                    </p>
                  </div>
                </li>
              ))}
            </ol>
          ) : (
            <p>No checks run yet.</p>
          )}
        </TabsContent>
      </Tabs>
    </>
  );
}
