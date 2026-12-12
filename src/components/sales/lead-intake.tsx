import { useState } from "react";
import { Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { confirmLeadIntake, getLeadCandidates } from "@/server-functions/sales";
export function LeadIntake({ sessionId }: { sessionId: string }) {
  const list = useQuery({
    queryKey: ["sales-candidates", sessionId],
    queryFn: () => getLeadCandidates({ data: sessionId }),
    retry: false,
  });
  const [memberId, member] = useState("");
  const [company, name] = useState("");
  const [enquiry, note] = useState("");
  const [existing, setExisting] = useState("");
  const [result, lead] = useState("");
  const [busy, working] = useState(false);
  const [error, message] = useState("");
  const selected = list.data?.find((p) => p.id === memberId);
  if (!list.data?.length) return null;
  async function save() {
    if (!selected || !company.trim() || !enquiry.trim() || busy) return;
    if (
      !window.confirm(
        [
          existing ? "Link a matching lead?" : "Create a new lead?",
          selected.label,
          company,
          enquiry,
        ].join("\n"),
      )
    )
      return;
    working(true);
    message("");
    try {
      const saved = await confirmLeadIntake({
        data: { company, enquiry, memberId, sessionId, existingLeadId: existing || undefined },
      });
      lead(saved.id);
      await list.refetch();
    } catch {
      message(
        "Check your access and matching leads. If the lead exists, select it before linking.",
      );
    } finally {
      working(false);
    }
  }
  return (
    <details>
      <summary className="cursor-pointer font-medium">Qualify a consultation</summary>
      <fieldset disabled={busy} className="mt-3 space-y-3">
        <label className="block">
          Requested a call
          <select
            className="block w-full rounded border p-2"
            value={memberId}
            onChange={(e) => {
              member(e.target.value);
              name("");
              note("");
              lead("");
              setExisting("");
              message("");
            }}
          >
            <option value="">Choose a participant</option>
            {list.data.map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        {selected && !selected.linked && !result && (
          <>
            <label className="block">
              Company
              <Input
                value={company}
                onChange={(e) => {
                  name(e.target.value);
                  setExisting("");
                }}
              />
            </label>
            <label className="block">
              Enquiry
              <Input value={enquiry} onChange={(e) => note(e.target.value)} />
            </label>
            {selected.matches.length > 0 && (
              <label className="block">
                Matching leads
                <select
                  className="block w-full rounded border p-2"
                  value={existing}
                  onChange={(e) => {
                    setExisting(e.target.value);
                    name(selected.matches.find((m) => m.id === e.target.value)?.name ?? "");
                  }}
                >
                  <option value="">Choose a confirmed email match</option>
                  {selected.matches.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name} · {m.contact ?? "No name"} · {m.id.slice(0, 8)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Button
              type="button"
              disabled={
                !company.trim() || !enquiry.trim() || (!!selected.matches.length && !existing)
              }
              onClick={() => void save()}
            >
              {existing ? "Review link" : "Review new lead"}
            </Button>
          </>
        )}
        {(result || selected?.linked) && (
          <Link
            className="block underline"
            to="/leads/$id"
            params={{ id: result || selected?.linked || "" }}
          >
            Open lead
          </Link>
        )}
        {error && <p role="alert">{error}</p>}
      </fieldset>
    </details>
  );
}
