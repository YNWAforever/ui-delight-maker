import { z } from "zod";
import type { Participant } from "./campaign-participation";
export const purpose = z.enum(["outreach", "invitation", "logistics", "thanks", "recording"]);
export const channels = z
  .array(z.enum(["email", "whatsapp"]))
  .min(1)
  .max(2);
export const audienceInput = z.strictObject({
  campaignId: z.uuid(),
  sessionId: z.uuid().optional(),
  purpose,
  channels,
});
export type AudienceInput = z.infer<typeof audienceInput>;
export type AudienceMember = Omit<Participant, "person" | "consultation"> & {
  id: string;
  email: string | null;
  whatsapp: string | null;
  preferred: string | null;
  emailAllowed: boolean;
  whatsappAllowed: boolean;
  suppressed: boolean;
};
export function selectAudience(
  members: AudienceMember[],
  input: Pick<AudienceInput, "channels" | "purpose">,
) {
  const recipients: { id: string; channel: "email" | "whatsapp"; endpoint: string }[] = [];
  const reasons = {
    unresolved: 0,
    suppressed: 0,
    status: 0,
    permission: 0,
    duplicate: 0,
    preference: 0,
  };
  const counts = new Map<string, number>();
  for (const m of members)
    for (const endpoint of [m.email, m.whatsapp])
      if (endpoint) counts.set(endpoint, (counts.get(endpoint) ?? 0) + 1);
  let overlap = 0,
    email = 0,
    whatsapp = 0;
  for (const m of members) {
    if (m.suppressed) {
      reasons.suppressed++;
      continue;
    }
    if (m.unresolved) {
      reasons.unresolved++;
      continue;
    }
    const eligible = {
      outreach: true,
      invitation: m.registration === "unknown" && m.attendance !== "attended",
      logistics: m.registration === "registered",
      thanks: m.attendance === "attended",
      recording: m.registration === "registered" && m.attendance === "no_show",
    };
    if (m.registration === "cancelled" || !eligible[input.purpose]) {
      reasons.status++;
      continue;
    }
    const e =
      !!m.email &&
      z.email().safeParse(m.email).success &&
      m.emailAllowed &&
      input.channels.includes("email");
    const w =
      !!m.whatsapp &&
      /^\+[1-9]\d{7,14}$/.test(m.whatsapp) &&
      m.whatsappAllowed &&
      input.channels.includes("whatsapp");
    if (!e && !w) {
      reasons.permission++;
      continue;
    }
    if (e && w) overlap++;
    if (e && w && m.preferred !== "email" && m.preferred !== "whatsapp") {
      reasons.preference++;
      continue;
    }
    const channel = e && (!w || m.preferred === "email") ? "email" : "whatsapp";
    const endpoint = m[channel]!;
    if (counts.get(endpoint) !== 1) {
      reasons.duplicate++;
      continue;
    }
    recipients.push({ id: m.id, channel, endpoint });
    if (channel === "email") email++;
    else whatsapp++;
  }
  return {
    summary: {
      candidates: members.length,
      email,
      whatsapp,
      overlap,
      excluded: members.length - recipients.length,
      reasons,
    },
    recipients,
  };
}
