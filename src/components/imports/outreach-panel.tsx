import type { z } from "zod";
import type { deliverySchema } from "@/server/commands/campaign-outreach.server";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import {
  checkAudience,
  downloadAudience,
  latestOutreach,
  saveOutreach,
  importDelivery,
} from "@/server-functions/campaign-outreach";
import { getWebinars } from "@/server-functions/webinars";
import { parseImportCsvDetailed } from "@/lib/csv-import";
import type { AudienceInput } from "@/lib/campaign-audience";
export function OutreachPanel({ campaignId }: { campaignId: string }) {
  const current = useQuery({
    queryKey: ["campaign-draft", campaignId],
    queryFn: () => latestOutreach({ data: campaignId }),
    retry: false,
  });
  const sessions = useQuery({
    queryKey: ["webinars", campaignId],
    queryFn: () => getWebinars({ data: { campaignId } }),
    retry: false,
    enabled: !!current.data,
  });
  const [preview, show] = useState<Awaited<ReturnType<typeof checkAudience>> | null>(null);
  const [notice, say] = useState("");
  const [busy, setBusy] = useState(false);
  const [proof, setProof] = useState<z.infer<typeof deliverySchema>["rows"]>([]);
  const [selection, select] = useState<AudienceInput | null>(null);
  if (!current.data) return null;
  const saved = current.data.draft?.content;
  const input = selection ??
    saved?.audience ?? { campaignId, channels: ["email"], purpose: "outreach" };
  function change(patch: Partial<AudienceInput>) {
    select({ ...input, ...patch });
    show(null);
    say("");
  }
  async function run(fn: () => Promise<void>) {
    setBusy(true);
    say("");
    try {
      await fn();
    } catch {
      say("Review the fields and permissions, then preview again.");
      show(null);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Card>
      <CardHeader>
        <CardTitle>Campaign messages</CardTitle>
      </CardHeader>
      <CardContent className="space-y-3 text-sm">
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (!preview) return;
            const fields = Object.fromEntries(new FormData(e.currentTarget));
            void run(async () => {
              const result = await saveOutreach({
                data: {
                  audience: input,
                  version: preview.version,
                  id: crypto.randomUUID(),
                  subject: String(fields.subject ?? ""),
                  emailBody: String(fields.emailBody ?? ""),
                  whatsappBody: String(fields.whatsappBody ?? ""),
                  cta: String(fields.cta),
                  reminder: String(fields.reminder),
                  timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
                },
              });
              say("Draft v" + result.version + " saved. Nothing scheduled or sent.");
              await current.refetch();
            });
          }}
        >
          <fieldset disabled={busy} className="space-y-3">
            <label>
              Purpose
              <select
                className="block w-full rounded border p-2"
                value={input.purpose}
                onChange={(e) =>
                  change({
                    purpose: e.target.value as AudienceInput["purpose"],
                    sessionId: undefined,
                  })
                }
              >
                {Object.entries({
                  outreach: "General outreach",
                  invitation: "Invitation",
                  logistics: "Registration reminder",
                  thanks: "Thank attendees",
                  recording: "Recording for no-shows",
                }).map(([k, v]) => (
                  <option key={k} value={k}>
                    {v}
                  </option>
                ))}
              </select>
            </label>
            {input.purpose !== "outreach" && (
              <label>
                Session
                <select
                  required
                  className="block w-full rounded border p-2"
                  value={input.sessionId ?? ""}
                  onChange={(e) => change({ sessionId: e.target.value })}
                >
                  <option value="">Choose a session</option>
                  {sessions.data?.sessions.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.title}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <div className="flex gap-4">
              {(["email", "whatsapp"] as const).map((ch) => (
                <label key={ch}>
                  <input
                    type="checkbox"
                    checked={input.channels.includes(ch)}
                    onChange={(e) =>
                      change({
                        channels: e.target.checked
                          ? [...input.channels, ch]
                          : input.channels.filter((x) => x !== ch),
                      })
                    }
                  />{" "}
                  {ch === "email" ? "Email" : "WhatsApp"}
                </label>
              ))}
            </div>
            {input.channels.includes("email") && (
              <>
                <label>
                  Email subject
                  <Input name="subject" maxLength={200} defaultValue={saved?.subject} required />
                </label>
                <label>
                  Email body
                  <textarea
                    className="block w-full rounded border p-2"
                    rows={5}
                    name="emailBody"
                    defaultValue={saved?.emailBody}
                    required
                  />
                </label>
              </>
            )}
            {input.channels.includes("whatsapp") && (
              <label>
                WhatsApp message
                <textarea
                  className="block w-full rounded border p-2"
                  rows={4}
                  name="whatsappBody"
                  defaultValue={saved?.whatsappBody}
                  required
                />
              </label>
            )}
            <label>
              Call to action
              <Input name="cta" required defaultValue={saved?.cta} />
            </label>
            <label>
              Suggested reminder ({Intl.DateTimeFormat().resolvedOptions().timeZone})
              <Input type="datetime-local" name="reminder" defaultValue={saved?.reminder} />
            </label>
            <Button
              type="button"
              variant="outline"
              disabled={
                !input.channels.length || (input.purpose !== "outreach" && !input.sessionId)
              }
              onClick={() =>
                void run(async () => {
                  show(await checkAudience({ data: input }));
                })
              }
            >
              Preview audience
            </Button>
            {preview && (
              <div className="space-y-2">
                <p>
                  {preview.summary.email} email · {preview.summary.whatsapp} WhatsApp ·{" "}
                  {preview.summary.excluded} excluded
                </p>
                <p>
                  {Object.entries(preview.summary.reasons)
                    .filter(([, n]) => n)
                    .map(([k, n]) => k + " " + n)
                    .join(" · ")}
                </p>
                <Button type="submit">Save draft</Button>
                <p>
                  Recheck opt-outs in your delivery tool before sending. This file contains contact
                  details.
                </p>
                <Button
                  variant="outline"
                  type="button"
                  disabled={!preview.summary.email && !preview.summary.whatsapp}
                  onClick={() =>
                    void run(async () => {
                      const csv = await downloadAudience({
                        data: { input, version: preview.version },
                      });
                      const url = URL.createObjectURL(
                        new Blob([csv], { type: "text/csv;charset=utf-8" }),
                      );
                      const link = document.createElement("a");
                      link.href = url;
                      link.download = "campaign-recipients.csv";
                      link.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                    })
                  }
                >
                  Download reviewed list
                </Button>
              </div>
            )}
          </fieldset>
        </form>
        <details>
          <summary>Reconcile delivery report</summary>
          <p>CSV columns · member_id, channel, provider_event_id, outcome, occurred_at</p>
          <Input
            type="file"
            accept=".csv"
            disabled={busy}
            onChange={(e) => {
              setProof([]);
              const file = e.target.files?.[0];
              if (file)
                void run(async () => {
                  if (file.size > 1000000) throw new Error();
                  const parsed = parseImportCsvDetailed(await file.text());
                  if (parsed.errors.length || parsed.rows.length > 500) throw new Error();
                  setProof(parsed.rows.map((row) => row.values) as typeof proof);
                });
            }}
          />
          {proof.length > 0 && (
            <Button
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  const res = await importDelivery({ data: { campaignId, rows: proof } });
                  say(res.added + " delivery events recorded.");
                  setProof([]);
                })
              }
            >
              Record {proof.length} events
            </Button>
          )}
        </details>
        <p role="status">{notice}</p>
      </CardContent>
    </Card>
  );
}
