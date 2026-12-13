import { LeadIntake } from "@/components/sales/lead-intake";
import { confirmCorrections } from "@/server-functions/webinars";
import { ConsultationPanel } from "./consultation-panel";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardHeader, CardContent, CardTitle } from "@/components/ui/card";
import {
  getWebinars,
  getWebinarSummary,
  createWebinar,
  completeWebinar,
} from "@/server-functions/webinars";
import { ImportSessionPanel } from "./import-session-panel";
export function WebinarPanel({ campaignId }: { campaignId: string }) {
  const [chosen, choose] = useState("");
  const [mode, setMode] = useState("registration");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const sessions = useQuery({
    queryKey: ["webinars", campaignId],
    queryFn: () => getWebinars({ data: { campaignId } }),
    retry: false,
  });
  const id =
    sessions.data?.sessions.find((s) => s.id === chosen)?.id ??
    sessions.data?.sessions[0]?.id ??
    "";
  const summary = useQuery({
    queryKey: ["webinar-summary", campaignId, id],
    enabled: !!id,
    queryFn: () => getWebinarSummary({ data: id }),
    retry: false,
  });
  const data = summary.data;
  if (sessions.isError)
    return <p role="alert">Session information is unavailable for this account.</p>;
  if (sessions.isPending) return <p role="status">Loading webinar sessions…</p>;
  if (!sessions.data) return null;
  const canEdit = sessions.data.canReconcile;
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  async function act(fn: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch {
      setError("Check session dates, permissions and report conflicts, then refresh.");
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <CardTitle>Webinar attendance</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 text-sm">
          {canEdit && (
            <details>
              <summary className="cursor-pointer">Add a session</summary>
              <form
                className="mt-3 space-y-2"
                onSubmit={(e) => {
                  e.preventDefault();
                  const form = e.currentTarget;
                  const fields = new FormData(form);
                  void act(async () => {
                    const created = await createWebinar({
                      data: {
                        campaignId,
                        id: crypto.randomUUID(),
                        title: String(fields.get("title")),
                        startsAt: new Date(String(fields.get("start"))).toISOString(),
                        endsAt: new Date(String(fields.get("end"))).toISOString(),
                        timezone: tz,
                      },
                    });
                    await sessions.refetch();
                    choose(created.id);
                    form.reset();
                  });
                }}
              >
                <label>
                  Session name
                  <Input required name="title" maxLength={160} />
                </label>
                <label>
                  Starts ({tz})<Input required name="start" type="datetime-local" />
                </label>
                <label>
                  Ends ({tz})<Input required name="end" type="datetime-local" />
                </label>
                <Button disabled={busy}>Save session</Button>
              </form>
            </details>
          )}
          {id && (
            <label className="block">
              Session
              <select
                className="block w-full rounded-md border p-2"
                value={id}
                onChange={(e) => choose(e.target.value)}
              >
                {sessions.data.sessions.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.title} · {new Date(s.starts_at).toLocaleString()}
                  </option>
                ))}
              </select>
            </label>
          )}
          {summary.isError && (
            <p role="alert">Attendance could not be refreshed. Check your access or try again.</p>
          )}
          {data && (
            <>
              <dl className="grid grid-cols-2 gap-2">
                {Object.entries({
                  Registrations: data.registered,
                  Cancelled: data.cancelled,
                  "Active registrations": data.active,
                  Attended: data.attendedRegistered,
                  "No-shows": data.reportComplete ? data.noShow : "Pending",
                  Unresolved: data.unresolved,
                  "Walk-ins": data.walkIns,
                  "Requested a call": data.consultationRequests,
                }).map(([label, value]) => (
                  <div key={label} className="rounded-md bg-muted p-2">
                    <dt>{label}</dt>
                    <dd className="text-lg font-semibold">{value}</dd>
                  </div>
                ))}
              </dl>
              {data.openIssues > 0 && canEdit && (
                <div className="space-y-2">
                  <p role="alert">
                    {data.openIssues} imports with conflicts. Import corrected files and review all
                    affected rows before continuing.
                  </p>
                  <Button
                    variant="outline"
                    disabled={busy}
                    onClick={() => {
                      if (
                        window.confirm(
                          "I reviewed all conflicts and the replacement files supersede the incomplete reports.",
                        )
                      )
                        void act(async () => {
                          await confirmCorrections({
                            data: { id, version: data.reportVersion, reviewed: true },
                          });
                          await summary.refetch();
                        });
                    }}
                  >
                    Confirm corrected files
                  </Button>
                </div>
              )}
              {data.reportComplete ? (
                <p>Report confirmed</p>
              ) : (
                canEdit && (
                  <Button
                    variant="outline"
                    disabled={busy || data.openIssues > 0 || data.reportVersion === 0}
                    onClick={() => {
                      if (
                        window.confirm(
                          "Confirm the full attendance report is in. Resolved registrants without a check-in will count as no-shows.",
                        )
                      )
                        void act(async () => {
                          await completeWebinar({
                            data: { id, version: data.reportVersion, reportComplete: true },
                          });
                          await summary.refetch();
                        });
                    }}
                  >
                    Confirm complete report
                  </Button>
                )
              )}
            </>
          )}
          {error && <p role="alert">{error}</p>}
          {canEdit && id && (
            <>
              <label className="block">
                File contents
                <select
                  className="block w-full rounded-md border p-2"
                  value={mode}
                  onChange={(e) => setMode(e.target.value)}
                >
                  <option value="registration">Registration list</option>
                  <option value="attendance">Attendance report</option>
                </select>
              </label>
              <p className="break-words text-muted-foreground">
                CSV columns · registrant_id, email, status, source_at, consultation. Use{" "}
                {mode === "registration"
                  ? "registered or cancelled"
                  : "attended, no_show or unknown"}{" "}
                and a timestamp with timezone.
              </p>
            </>
          )}
          {canEdit && id && data && (
            <ConsultationPanel
              key={"callbacks:" + id + ":" + data.reportVersion}
              sessionId={id}
              reportVersion={data.reportVersion}
            />
          )}
          {canEdit && id && data && (
            <LeadIntake key={"lead-intake:" + id + ":" + data.reportVersion} sessionId={id} />
          )}
        </CardContent>
      </Card>
      {id && canEdit && (
        <ImportSessionPanel
          key={mode + id}
          kind="event"
          campaignId={campaignId}
          fixedNamespace={"webinar:" + id + ":" + mode}
          title={mode === "registration" ? "Import registrations" : "Import attendance"}
          onProgress={async () => {
            await summary.refetch();
          }}
        />
      )}
    </div>
  );
}
