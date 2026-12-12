import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getConsultations, confirmCallbacks } from "@/server-functions/webinars";
export function ConsultationPanel({ sessionId }: { sessionId: string }) {
  const list = useQuery({
    queryKey: ["campaign-callbacks", sessionId],
    queryFn: () => getConsultations({ data: sessionId }),
    retry: false,
    refetchOnWindowFocus: false,
  });
  const [ids, select] = useState<string[]>([]);
  const [due, setDue] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const batch = list.data;
  if (!batch) return null;
  async function submit() {
    if (
      !batch ||
      busy ||
      !ids.length ||
      !due ||
      !window.confirm("Create " + ids.length + " callback tasks assigned to you, due " + due + "?")
    )
      return;
    setBusy(true);
    try {
      const result = await confirmCallbacks({
        data: {
          campaignId: batch.campaignId,
          sessionId,
          ownerId: batch.ownerId,
          memberIds: ids,
          dueDate: due,
          receiptId: crypto.randomUUID(),
          version: batch.version,
        },
      });
      setMessage(result.created + " callbacks created.");
    } catch {
      setMessage("Review the refreshed selection before trying again.");
    } finally {
      select([]);
      await list.refetch();
      setBusy(false);
    }
  }
  return (
    <details>
      <summary className="cursor-pointer">
        Consultation requests · {batch.items.length} available
      </summary>
      <fieldset disabled={busy} className="space-y-2 py-3">
        <div className="max-h-48 overflow-y-auto">
          {batch.items.map((p) => (
            <label className="flex items-center gap-2 p-1" key={p.id}>
              <input
                type="checkbox"
                checked={ids.includes(p.id)}
                onChange={(e) =>
                  select(e.target.checked ? [...ids, p.id] : ids.filter((id) => id !== p.id))
                }
              />
              {p.label}
            </label>
          ))}
        </div>
        <label>
          My callback due date
          <Input type="date" value={due} onChange={(e) => setDue(e.target.value)} />
        </label>
        <Button
          type="button"
          disabled={!due || !ids.length || ids.length > 100}
          onClick={() => void submit()}
        >
          Review {ids.length} callbacks
        </Button>
        <p role="status">{message}</p>
      </fieldset>
    </details>
  );
}
