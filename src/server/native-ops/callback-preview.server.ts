import { callbackInput, type CallbackResult, type CallbackChoice } from "@/lib/callback-preview";
import { briefingDay, localDay } from "@/lib/sales-briefing";
import { AdminError } from "@/lib/admin/errors";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { queryOne, type Queryable } from "@/server/db/neon.server";
import { salesEnabled } from "@/server/commands/sales-brief.server";
import { withWorkSnapshot } from "./workforce.server";
import { consultationRequests } from "./briefing-inbox.server";
import { refFor } from "./briefing-access.server";
import { clientDirectory, displayName } from "./client-360-access.server";
import { callbackCode } from "./callback-code.server";

function invalid(): never {
  throw new AdminError(
    "VALIDATION_FAILED",
    "Select one current request and use a valid local date.",
  );
}

export function previewCallback(ctx: RequestAuthorization, raw: unknown): Promise<CallbackResult> {
  return withWorkSnapshot<CallbackResult>(ctx, "callback", (db) => readCallback(ctx, raw, db));
}
export type CallbackTarget = { campaign: string; session: string; member: string };
export async function readCallback(
  ctx: RequestAuthorization,
  raw: unknown,
  db: Queryable,
  selected?: (target: CallbackTarget) => void,
  sessionFilter?: string,
): Promise<CallbackResult> {
  const { reference, campaign_name, briefing_reference, client_reference, due_date, page } =
    callbackInput.parse(raw);
  if (
    [reference, campaign_name, briefing_reference, client_reference].filter(Boolean).length > 1 ||
    (due_date && !reference) ||
    (reference && page !== 1)
  )
    invalid();

  const actor = ctx.actor.profileId;
  if (actor !== ctx.session.profile.id) throw new AdminError("FORBIDDEN", "Preview unavailable");
  const profile = await queryOne<{ timezone: string | null; at: string }>(
    "select timezone,now() as at from profiles where id=$1 and status='active' and role=$2",
    [actor, ctx.actor.role],
    db,
  );
  if (!profile) throw new AdminError("FORBIDDEN", "Preview unavailable");
  const as_of = new Date(profile.at).toISOString();
  const { zone, date } = briefingDay(as_of, profile.timezone);
  const base = {
    read_only: true,
    saved: false,
    sent: false,
    scheduled: false,
    as_of,
    timezone: zone,
    local_date: date,
  } as const;
  const unavailable = {
    ...base,
    status: "unavailable",
    next_action:
      "No verified request for this selection. Check the current consultation list with a person. No task was created.",
  } as const;
  if (due_date && due_date < date) invalid();

  // Resolve again in this snapshot even when only the proposed due date changed.
  const requests = await consultationRequests(ctx, db);
  const linked =
    requests.some((r) => r.linked) && salesEnabled() ? await clientDirectory(ctx, db, zone) : [];
  const visibleLeads = new Set(
    linked
      .filter((t) => !client_reference || t.choice.reference === client_reference)
      .flatMap((t) => t.leads.map((l) => l.id)),
  );
  const choices: CallbackChoice[] = [];
  const targets = new Map<string, CallbackTarget>();
  const codes = new Set<string>();
  const ambiguous = new Set<string>();
  for (const r of requests) {
    if (!r.distinguishable || (r.linked ? !visibleLeads.has(r.linked) : !!client_reference))
      continue;
    if (briefing_reference && refFor(actor, "consultation:" + r.campaign) !== briefing_reference)
      continue;
    const allowed = (
      resourceType: string,
      resourceId: string,
      capability: "tasks.create" | "contacts.view",
    ) =>
      evaluateAuthorization({
        actor: ctx.actor,
        overrides: ctx.overrides,
        now: ctx.now,
        capability,
        target: { resourceType, resourceId, ownerProfileId: actor },
      }).allowed;
    if (
      !allowed("campaign_session", r.session, "tasks.create") ||
      !allowed("campaign_session", r.session, "contacts.view") ||
      !allowed("campaign", r.campaign, "tasks.create") ||
      !allowed("campaign_member", r.mid, "tasks.create") ||
      !allowed("campaign_member", r.mid, "contacts.view") ||
      !allowed("campaign", r.campaign, "contacts.view")
    )
      continue;

    const campaign = displayName(r.campaign_name, "");
    const session = displayName(r.session_title, "");
    // A title may include local phone numbers, including full-width digits and separators.
    const unsafe = (title: string) => title.normalize("NFKC").replace(/\P{Nd}/gu, "").length >= 8;
    if (
      !campaign ||
      unsafe(campaign) ||
      unsafe(session) ||
      !session ||
      campaign !== r.campaign_name.trim() ||
      session !== r.session_title.trim()
    )
      continue;
    if (campaign_name && !campaign.toLowerCase().includes(campaign_name.toLowerCase())) continue;
    const code = callbackCode(actor, r.session, r.mid);
    if (codes.has(code)) ambiguous.add(code);
    codes.add(code);
    targets.set(code, { campaign: r.campaign, session: r.session, member: r.mid });
    choices.push({
      code,
      campaign,
      session,
      session_date: localDay(r.starts_at, zone),
      reference: refFor(
        actor,
        JSON.stringify([
          "callback",
          r.campaign,
          r.mid,
          r.session,
          r.linked,
          r.evidence,
          campaign,
          session,
          r.starts_at,
          zone,
        ]),
      ),
    });
  }
  const available = choices
    .filter(
      (c) =>
        !ambiguous.has(c.code) &&
        (!sessionFilter || targets.get(c.code)?.session === sessionFilter),
    )
    .sort(
      (a, b) =>
        b.session_date.localeCompare(a.session_date) ||
        a.campaign.localeCompare(b.campaign) ||
        a.code.localeCompare(b.code),
    );
  if (!reference) {
    const start = (page - 1) * 5;
    if (start >= available.length) return unavailable;
    return {
      ...base,
      status: "choose",
      choices: available.slice(start, start + 5),
      page,
      more: available.length > start + 5,
      next_action:
        "Ask which request code to preview and when it should be due. Never choose by position without the salesperson’s selection. No task was created.",
    };
  }
  const request = available.find((c) => c.reference === reference);
  if (!request) return unavailable;
  const target = targets.get(request.code);
  if (!target) return unavailable;
  selected?.(target);
  if (!due_date)
    return {
      ...base,
      status: "needs_date",
      owner: "You",
      request,
      next_action: "Ask the salesperson for a due date. No task was created.",
    };
  return {
    ...base,
    status: "preview",
    request,
    owner: "You",
    due_date,
    priority: "medium",
    title: "Consultation · " + request.session,
    next_action:
      "Preview only. No task was created. In ClientOps, open Campaigns, choose this campaign and session, expand Consultation requests, match the code and verify the person. Select only that row and enter the due date for manual review. Stop if anything differs.",
  };
}
