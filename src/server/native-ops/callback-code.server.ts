import { nativeCutover } from "@/lib/native-cutover";
import { campaignPilotEnabled } from "@/server/repositories/campaign-sessions";
import { refFor } from "./briefing-access.server";

export function callbackPreviewEnabled() {
  return (
    nativeCutover() && campaignPilotEnabled() && process.env.CLIENTOPS_CALLBACK_PREVIEW === "true"
  );
}

// The human uses this code to find a row. It is never accepted for authorization or as a selector.
export function callbackCode(owner: string, session: string, member: string) {
  return (
    "CB-" +
    refFor(owner, "callback-code:" + session + ":" + member)
      .slice(0, 10)
      .toUpperCase()
  );
}
