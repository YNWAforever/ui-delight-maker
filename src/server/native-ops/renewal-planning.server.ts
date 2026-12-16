import { AdminError } from "@/lib/admin/errors";
import { nativeCutover } from "@/lib/native-cutover";
import { readQuotePdfSnapshot } from "@/lib/quote-pdf-source";
import {
  estimateRenewal,
  renewalPlanInput,
  renewalPlaySuggestions,
  renewalWindow,
  type RenewalBaselineLine,
  type RenewalRate,
} from "@/lib/renewal-planning";
import { localDay } from "@/lib/sales-briefing";
import type { JsonValue } from "@/lib/types";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { requireResolvedCapability } from "@/server/auth/authorization.server";
import { salesCatalog } from "@/server/commands/sales-quote.server";
import { query, queryOne, transaction, type Queryable } from "@/server/db/neon.server";
import { permitted } from "./access.server";
import { visible } from "./briefing-access.server";
import { isEngagementStale } from "@/lib/retention-sweep-utils";

export const renewalPlannerEnabled = () =>
  nativeCutover() && process.env.CLIENTOPS_RENEWAL_PLANNER === "true";

type EngagementRow = {
  id: string;
  client_id: string;
  product_id: string;
  quote_id: string | null;
  status: "active" | "paused";
  recorded_value: string | number | null;
  billing_period: string;
  start_date: string;
  renewal_date: string | null;
  health_score: number;
  renewal_risk: "low" | "medium" | "high";
  risk_reasoning: string | null;
  next_action: string | null;
  last_touch_at: string | null;
  updated_at: string;
  client_name: string;
  client_owner: string | null;
  account_id: string | null;
  account_owner: string | null;
  product_name: string;
};
type BaselineRow = {
  id: string;
  number: string | null;
  currency: string;
  total_value: string | number;
  accepted_version_id: string;
  accepted_at: string | null;
  version_number: number;
  snapshot: JsonValue;
  pricing: unknown;
  job_id?: string | null;
  job_number?: string | null;
};

async function candidateRows(ctx: RequestAuthorization, db: Queryable) {
  const owner = ctx.actor.profileId;
  const rows = await query<EngagementRow>(
    `select e.id,e.client_id,e.product_id,e.quote_id,e.status,e.value recorded_value,e.billing_period,
       e.start_date::text,e.renewal_date::text,e.health_score,e.renewal_risk,e.risk_reasoning,e.next_action,
       e.last_touch_at::text,e.updated_at::text,c.company_name client_name,c.account_owner client_owner,c.account_id,
       a.account_owner,p.name product_name
     from engagements e
     join clients c on c.id=e.client_id
     left join accounts a on a.id=c.account_id
     join products p on p.id=e.product_id
     where e.owner=$1 and e.status in ('active','paused')
       and c.account_owner=$1 and (c.account_id is null or a.account_owner=$1)
     order by e.renewal_date nulls last,e.id`,
    [owner],
    db,
  );
  return rows.filter(
    (row) =>
      permitted(ctx, "engagement", row.id, owner) &&
      permitted(ctx, "client", row.client_id, row.client_owner ?? "") &&
      (!row.account_id || permitted(ctx, "account", row.account_id, owner)),
  );
}

async function acceptedBaseline(
  ctx: RequestAuthorization,
  db: Queryable,
  engagement: EngagementRow,
  selectedQuoteId?: string,
) {
  if (selectedQuoteId) {
    const selected = await queryOne<BaselineRow>(
      `select q.id,q.number,q.currency,q.total_value::text,q.accepted_version_id,q.accepted_at::text,
         v.version_number,v.snapshot,r.pricing
       from quotes q join quote_versions v on v.id=q.accepted_version_id and v.quote_id=q.id and v.reason='accepted'
       left join sales_quote_reviews r on r.quote_id=q.id
       where q.id=$1 and q.status='accepted' and q.created_by=$2 and q.client_id=$3::uuid`,
      [selectedQuoteId, ctx.actor.profileId, engagement.client_id],
      db,
    );
    if (!selected || !permitted(ctx, "quote", selected.id, ctx.actor.profileId))
      return {
        status: "unavailable" as const,
        reason:
          "Selected baseline quotation is not an eligible accepted quote for this engagement.",
      };
    return { status: "verified" as const, row: selected };
  }
  if (engagement.quote_id) {
    const recorded = await queryOne<BaselineRow>(
      `select q.id,q.number,q.currency,q.total_value::text,q.accepted_version_id,q.accepted_at::text,
         v.version_number,v.snapshot,r.pricing
       from quotes q join quote_versions v on v.id=q.accepted_version_id and v.quote_id=q.id and v.reason='accepted'
       left join sales_quote_reviews r on r.quote_id=q.id
       where q.id=$1 and q.status='accepted' and q.created_by=$2 and q.client_id=$3::uuid`,
      [engagement.quote_id, ctx.actor.profileId, engagement.client_id],
      db,
    );
    return recorded && permitted(ctx, "quote", recorded.id, ctx.actor.profileId)
      ? { status: "verified" as const, row: recorded }
      : {
          status: "unavailable" as const,
          reason: "The engagement quotation is not an eligible accepted baseline.",
        };
  }
  const matches = await query<BaselineRow>(
    `select q.id,q.number,q.currency,q.total_value::text,q.accepted_version_id,q.accepted_at::text,
       v.version_number,v.snapshot,r.pricing
     from quotes q join quote_versions v on v.id=q.accepted_version_id and v.quote_id=q.id and v.reason='accepted'
     left join sales_quote_reviews r on r.quote_id=q.id
     where q.status='accepted' and q.created_by=$1 and q.client_id=$2`,
    [ctx.actor.profileId, engagement.client_id],
    db,
  );
  const eligible = matches.filter((row) => permitted(ctx, "quote", row.id, ctx.actor.profileId));
  if (eligible.length === 1) return { status: "verified" as const, row: eligible[0] };
  if (eligible.length > 1)
    return {
      status: "ambiguous" as const,
      choices: eligible.map((row) => ({
        baseline_quote_id: row.id,
        quote_number: row.number,
        accepted_version: row.version_number,
        accepted_at: row.accepted_at,
      })),
    };
  return {
    status: "unavailable" as const,
    reason: "No unambiguous accepted quotation is linked to this engagement.",
  };
}

function baselineLineException(line: Record<string, unknown>) {
  if (line.exception === true) return true;
  const discount = Number(line.discount ?? 0);
  if (Number.isFinite(discount) && discount !== 0) return true;
  const standard = line.standard == null ? null : Number(line.standard);
  const gross = line.gross == null ? null : Number(line.gross);
  return (
    standard != null &&
    gross != null &&
    Number.isFinite(standard) &&
    Number.isFinite(gross) &&
    Math.round(standard * 100) !== Math.round(gross * 100)
  );
}

function baselineLines(row: BaselineRow) {
  const pricing = Array.isArray(row.pricing) ? row.pricing : [];
  if (pricing.length)
    return pricing.map((raw) => {
      const line = raw as Record<string, unknown>;
      const rateId = line.rateId ?? line.rate_id;
      return {
        service: String(line.service ?? ""),
        quantity: Number(line.quantity ?? 0),
        rate_id: rateId == null ? null : String(rateId),
        pricing_exception: baselineLineException(line),
      };
    });
  try {
    const snapshot = readQuotePdfSnapshot(row.snapshot);
    return (
      snapshot?.lineItems.map((line) => ({
        service: line.service,
        quantity: line.qty,
        rate_id: null,
        pricing_exception: false,
      })) ?? []
    );
  } catch {
    return [];
  }
}

async function campaignEvidence(
  ctx: RequestAuthorization,
  db: Queryable,
  engagement: EngagementRow,
) {
  if (!engagement.account_id)
    return {
      status: "unavailable" as const,
      reason:
        "No verified account link is recorded, so related campaign evidence was not inferred.",
      campaigns: [],
      totals: {
        campaigns: 0,
        recorded_campaigns: 0,
        incomplete_campaigns: 0,
        sessions: 0,
        counts: {
          registered: null,
          confirmed_attended: null,
          confirmed_no_show: null,
          explicit_consultation_interest: null,
          unresolved_participants: null,
        },
        basis: "aggregate_observation" as const,
      },
    };
  const rows = await query<{
    id: string;
    name: string;
    type: string;
    status: string;
    starts_at: string | null;
    ends_at: string | null;
    updated_at: string;
    sessions: number;
    unfinalized_sessions: number;
    open_report_issues: number;
    registered: number;
    attended: number;
    no_show: number;
    explicit_interest: number;
    unresolved: number;
  }>(
    `select c.id,c.name,c.type,c.status,c.starts_at::text,c.ends_at::text,c.updated_at::text,
       (select count(*)::int from campaign_sessions s where s.campaign_id=c.id) sessions,
       (select count(*)::int from campaign_sessions s where s.campaign_id=c.id and s.finalized_at is null) unfinalized_sessions,
       (select count(*)::int from campaign_report_issues i join campaign_sessions s on s.id=i.session_id
         where s.campaign_id=c.id and i.resolved_at is null) open_report_issues,
       (count(distinct p.member_id) filter(where p.registration='registered'))::int registered,
       (count(distinct p.member_id) filter(where p.registration='registered' and p.attendance='attended' and not p.unresolved))::int attended,
       (count(distinct p.member_id) filter(where p.registration='registered' and not p.unresolved and (p.attendance='no_show' or p.attendance='unknown')))::int no_show,
       (count(distinct p.member_id) filter(where p.consultation and p.registration<>'cancelled' and not p.unresolved))::int explicit_interest,
       (count(distinct p.member_id) filter(where p.unresolved))::int unresolved
     from campaigns c join campaign_members m on m.campaign_id=c.id and m.account_id=$2
     left join campaign_participation p on p.campaign_id=c.id and p.member_id=m.id
     where c.owner=$1
     group by c.id order by c.updated_at desc,c.id`,
    [ctx.actor.profileId, engagement.account_id],
    db,
  );
  const visibleRows = rows.filter((row) => visible(ctx, "campaign", row.id));
  const campaigns = visibleRows.map((row) => {
    const evidenceStatus =
      row.unfinalized_sessions > 0 || row.open_report_issues > 0
        ? ("partial" as const)
        : row.sessions > 0
          ? ("recorded" as const)
          : ("no_session_report" as const);
    const complete = evidenceStatus === "recorded";
    return {
      campaign_id: row.id,
      campaign_name: row.name,
      campaign_type: row.type,
      campaign_status: row.status,
      starts_at: row.starts_at,
      ends_at: row.ends_at,
      source: "Linked ClientOps campaign report (aggregate only)",
      source_updated_at: row.updated_at,
      basis: "aggregate_observation" as const,
      sessions: row.sessions,
      counts: {
        registered: complete ? row.registered : null,
        confirmed_attended: complete ? row.attended : null,
        confirmed_no_show: complete ? row.no_show : null,
        explicit_consultation_interest: complete ? row.explicit_interest : null,
        unresolved_participants: complete ? row.unresolved : null,
      },
      evidence_status: evidenceStatus,
      coverage: {
        unfinalized_sessions: row.unfinalized_sessions,
        open_report_issues: row.open_report_issues,
      },
    };
  });
  const recordedCampaigns = campaigns.filter((campaign) => campaign.evidence_status === "recorded");
  const allRecorded = campaigns.length > 0 && recordedCampaigns.length === campaigns.length;
  const sumCount = (
    key:
      | "registered"
      | "confirmed_attended"
      | "confirmed_no_show"
      | "explicit_consultation_interest"
      | "unresolved_participants",
  ) =>
    allRecorded ? campaigns.reduce((sum, campaign) => sum + (campaign.counts[key] ?? 0), 0) : null;
  return {
    status: !campaigns.length
      ? ("no_linked_campaign_evidence" as const)
      : campaigns.some((campaign) => campaign.evidence_status !== "recorded")
        ? ("partial" as const)
        : ("recorded" as const),
    campaigns,
    totals: {
      campaigns: campaigns.length,
      recorded_campaigns: recordedCampaigns.length,
      incomplete_campaigns: campaigns.length - recordedCampaigns.length,
      sessions: campaigns.reduce((sum, campaign) => sum + campaign.sessions, 0),
      counts: {
        registered: sumCount("registered"),
        confirmed_attended: sumCount("confirmed_attended"),
        confirmed_no_show: sumCount("confirmed_no_show"),
        explicit_consultation_interest: sumCount("explicit_consultation_interest"),
        unresolved_participants: sumCount("unresolved_participants"),
      },
      basis: "aggregate_observation" as const,
    },
  };
}

function engagementFacts(row: EngagementRow, today: string) {
  const window = renewalWindow(row.renewal_date, today);
  const stale = isEngagementStale({
    lastTouchAt: row.last_touch_at,
    startDate: row.start_date,
    today,
  });
  return {
    window,
    stale,
    facts: {
      engagement_status: row.status,
      product: row.product_name,
      billing_period: row.billing_period,
      start_date: row.start_date,
      renewal_date: row.renewal_date,
      renewal_window: window.code,
      renewal_window_label:
        row.status === "paused" && window.code !== "unknown"
          ? "Paused engagement · " + window.label.toLowerCase() + " · confirm renewal status"
          : window.label,
      recorded_health_score: row.health_score,
      recorded_renewal_risk: row.renewal_risk,
      recorded_risk_reasoning: row.risk_reasoning,
      recorded_next_action: row.next_action,
      last_touch_at: row.last_touch_at,
      stale_touch: stale,
      recorded_value: row.recorded_value == null ? null : Number(row.recorded_value),
      source_updated_at: row.updated_at,
    },
  };
}

export async function planRenewal(
  ctx: RequestAuthorization,
  raw: unknown,
  now = new Date(),
): Promise<Record<string, unknown>> {
  if (!renewalPlannerEnabled() || ctx.actor.role !== "sales" || ctx.actor.status !== "active")
    throw new AdminError("FORBIDDEN", "Renewal preview unavailable");
  const input = renewalPlanInput.parse(raw);
  for (const capability of ["engagements.view", "accounts.view", "quotes.view"] as const)
    requireResolvedCapability(ctx, capability, {});
  return transaction(async (db) => {
    await db.query("set transaction isolation level repeatable read, read only");
    const profile = await queryOne<{ timezone: string | null }>(
      "select timezone from profiles where id=$1 and role='sales' and status='active'",
      [ctx.actor.profileId],
      db,
    );
    if (!profile) throw new AdminError("FORBIDDEN", "Renewal preview unavailable");
    const zone = profile.timezone || "Asia/Singapore";
    const today = localDay(now, zone);
    const all = await candidateRows(ctx, db);
    const common = {
      agent: "Sasha Renewal Planner",
      read_only: true as const,
      saved: false as const,
      as_of: now.toISOString(),
      local_date: today,
      timezone: zone,
      counts_as_forecast: false as const,
    };
    if (!input.engagement_id)
      return {
        ...common,
        status: all.length ? ("choices" as const) : ("no_candidates" as const),
        choices: all.map((row) => {
          const view = engagementFacts(row, today);
          return {
            engagement_id: row.id,
            client_id: row.client_id,
            label: row.client_name + " · " + row.product_name,
            engagement_status: row.status,
            renewal_date: row.renewal_date,
            renewal_window: view.window.code,
            recorded_renewal_risk: row.renewal_risk,
            detail:
              (row.status === "paused" ? "Paused · confirm · " : "") +
              view.window.label +
              " · recorded " +
              row.renewal_risk +
              " risk",
          };
        }),
      };
    const selected = all.find((row) => row.id === input.engagement_id);
    if (!selected)
      return {
        ...common,
        status: "unavailable",
        next_action:
          "Check the reference and your current ownership. Do not infer a missing engagement.",
      };
    const engagement = engagementFacts(selected, today);
    const baselineResult = await acceptedBaseline(ctx, db, selected, input.baseline_quote_id);
    let baseline: Record<string, unknown> = {
      status: "unavailable",
      reason: "No unambiguous accepted quotation is available.",
    };
    let baselineForEstimate: {
      total: number;
      currency: string;
      lines: RenewalBaselineLine[];
    } | null = null;
    if (baselineResult.status === "verified") {
      const row = baselineResult.row;
      const lines = baselineLines(row);
      baselineForEstimate = {
        total: Number(row.total_value),
        currency: row.currency,
        lines,
      };
      let jobReference: string | null = null;
      const job = await queryOne<{
        id: string;
        job_number: string | null;
        number: string;
        sales_owner: string | null;
      }>(
        `select id,job_number,number,sales_owner from job_sheets
         where quote_id=$1 and accepted_quote_version_id=$2 and sales_owner=$3
         limit 1`,
        [row.id, row.accepted_version_id, ctx.actor.profileId],
        db,
      );
      if (job && permitted(ctx, "job_sheet", job.id, job.sales_owner ?? ""))
        jobReference = job.job_number ?? job.number;
      baseline = {
        status: "verified",
        quote_id: row.id,
        quote_number: row.number,
        accepted_version: row.version_number,
        accepted_at: row.accepted_at,
        currency: row.currency,
        total: Number(row.total_value),
        job_reference: jobReference,
        priced_deliverables: lines.map((line) => ({
          service: line.service,
          quantity: line.quantity,
          previous_rate_identity_known: !!line.rate_id,
        })),
        basis: "verified_accepted_evidence",
      };
    } else baseline = baselineResult;
    const campaigns = await campaignEvidence(ctx, db, selected);
    let rates: RenewalRate[] = [];
    let catalogueUnavailable = false;
    try {
      const catalog = await salesCatalog(ctx, db);
      rates = catalog.rates.map((rate) => ({
        id: rate.id,
        service: rate.service,
        unit_price: rate.unit_price == null ? null : Number(rate.unit_price),
        currency: rate.currency,
        active: true,
      }));
    } catch {
      catalogueUnavailable = true;
    }
    const availableRates = rates.map((rate) => ({
      rate_id: rate.id,
      service: rate.service,
      unit_price: rate.unit_price,
      currency: rate.currency,
      basis: "current_active_standard_rate" as const,
    }));
    const estimate = catalogueUnavailable
      ? {
          read_only: true as const,
          estimate_only: true as const,
          state: "unavailable" as const,
          currency: null,
          lines: [],
          total: null,
          baseline_total: baselineForEstimate?.total ?? null,
          change: null,
          percent_change: null,
          planned_budget: input.planned_budget ?? null,
          budget_variance: null,
          budget_over: false,
          blockers: ["current_catalogue_unavailable"],
        }
      : estimateRenewal({
          goal: input.goal,
          selections: input.rate_lines,
          planned_budget: input.planned_budget,
          baseline: baselineForEstimate,
          rates,
        });
    const recordedCampaigns = campaigns.campaigns.filter(
      (campaign) => campaign.evidence_status === "recorded",
    );
    const explicitInterest = recordedCampaigns.length
      ? recordedCampaigns.reduce(
          (sum, campaign) => sum + (campaign.counts.explicit_consultation_interest ?? 0),
          0,
        )
      : null;
    const attended = recordedCampaigns.length
      ? recordedCampaigns.reduce(
          (sum, campaign) => sum + (campaign.counts.confirmed_attended ?? 0),
          0,
        )
      : null;
    const possiblePlays = renewalPlaySuggestions({
      recorded_risk: selected.renewal_risk,
      stale_touch: engagement.stale,
      paused: selected.status === "paused",
      confirmed_attended: attended,
      explicit_interest: explicitInterest,
      baseline_available: baselineResult.status === "verified",
      window: engagement.window.code,
    });
    const informationNeeded = [
      ...(!selected.renewal_date ? ["Confirm the renewal date with the client."] : []),
      ...(selected.status === "paused"
        ? ["Confirm whether the paused engagement should be renewed."]
        : []),
      ...(baselineResult.status !== "verified"
        ? ["Select or verify one accepted quotation baseline."]
        : []),
      ...(campaigns.status === "unavailable"
        ? [campaigns.reason]
        : campaigns.status === "no_linked_campaign_evidence"
          ? ["No verified linked campaign report is available; delivery counts are unknown."]
          : campaigns.status === "partial"
            ? ["Some linked campaign reports are incomplete; their counts remain unknown."]
            : []),
      ...(catalogueUnavailable
        ? ["Current catalogue rates are unavailable, so no estimate can be prepared."]
        : []),
      ...(estimate.state === "needs_selection"
        ? ["Choose a goal or current active catalogue rates for an estimate."]
        : []),
      ...(estimate.blockers.includes("baseline_lines_unavailable")
        ? ["The accepted baseline has no recorded priced lines; choose current catalogue rates."]
        : []),
      ...(estimate.blockers.some((item) => item.startsWith("needs_rate_selection"))
        ? ["Select a current active rate for historical or custom lines before pricing."]
        : []),
    ];
    return {
      ...common,
      status: "preview",
      engagement: {
        engagement_id: selected.id,
        client_id: selected.client_id,
        client_name: selected.client_name,
        ...engagement.facts,
        basis: "recorded_fact",
      },
      renewal_planning: {
        window: engagement.window,
        stale_touch: engagement.stale,
        pacing: selected.status === "paused" ? "needs_confirmation" : engagement.window.code,
      },
      baseline,
      delivery_evidence: campaigns,
      recorded_signals: [
        {
          code: "recorded_renewal_risk",
          value: selected.renewal_risk,
          health_score: selected.health_score,
          basis: "recorded_fact",
        },
        ...(engagement.stale
          ? [
              {
                code: "stale_touch",
                last_touch_at: selected.last_touch_at,
                basis: "derived_from_recorded_date" as const,
              },
            ]
          : []),
      ],
      possible_plays: possiblePlays,
      information_needed: [...new Set(informationNeeded)],
      available_rates: availableRates,
      estimate,
      guidance:
        "Recorded facts and aggregate observations are separate from suggestions. Nothing was saved. An estimate is not a quotation, forecast, discount or client intent.",
    };
  });
}
