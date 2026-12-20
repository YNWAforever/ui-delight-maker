// Load the existing handoff dependencies before the mutually dependent draft modules.
import { ownedQuotes } from "./handoff.server";
import { evaluateAuthorization } from "@/lib/admin/policy";
import type { Capability } from "@/lib/admin/types";
import type { ClientSessionHint, ClientSessionKind } from "@/lib/client-sessions";
import { localDay, type BriefingDay } from "@/lib/sales-briefing";
import type { RequestAuthorization } from "@/server/auth/authorization.server";
import { query, type Queryable } from "@/server/db/neon.server";
import { campaignBriefAllowed, verifiedBriefSql } from "@/server/commands/campaign-brief.server";
import {
  readCallbackAvailability,
  type LinkedTask,
} from "@/server/commands/callback-eligibility.server";
import { savedLeadBindings } from "@/server/commands/lead-draft.server";
import { quotationEnabled, saved } from "@/server/commands/quotation-draft.server";
import { leadConfig, leadConsent, leadPermission } from "@/server/mcp/lead-draft-access.server";
import {
  pilotCampaignAccess,
  pilotCampaignColumns,
  pilotCampaignJoins,
  type PilotCampaign,
} from "@/server/repositories/campaign-sessions";
import { can } from "./access.server";
import { refFor, visible } from "./briefing-access.server";
import { visibleTasks } from "./briefing-inbox.server";
import {
  belongs,
  clientDirectory,
  displayName,
  section,
  type Target,
  type Link,
} from "./client-360-access.server";
import { canUseWorkforce } from "./workforce.server";

type Saved = { receiptId: string; reviewId: string };
export type ClientSessionLocator = { id: string } & (
  | { source: "account" | "client" | "lead"; accountId: string | null }
  | ({ source: "lead_draft" } & Saved)
  | ({ source: "brief"; draftId: string } & Saved)
  | ({ source: "private_quotation"; briefId: string } & Saved)
  | {
      source: "quote";
      briefId: string | null;
      dealId: string | null;
      parentQuoteId: string | null;
      privateQuoteId?: string;
      campaignBriefId?: string;
      leadId: string | null;
      clientId: string | null;
      accountId: string | null;
    }
  | { source: "job"; quoteId: string; acceptedVersionId: string }
  | { source: "deal"; quoteId: string | null; engagementId: string | null }
  | {
      source: "engagement";
      dealId: string | null;
      clientId: string;
      baselineQuoteId: string | null;
    }
  | { source: "task" | "callback"; dealId: string | null; projectId: string | null }
  | { source: "campaign" }
  | { source: "session"; campaignId: string }
);
export type ClientSessionDirectoryNode = {
  reference: string;
  kind: ClientSessionKind;
  title: string;
  detail: string;
  stage: string;
  date: string | null;
  aliases: readonly string[];
  parentReference: string | null;
  children: readonly string[];
  expandable: boolean;
  locator: ClientSessionLocator;
};
export type ClientSessionCatalog = {
  complete: boolean;
  unavailable: readonly string[];
  nodes: ReadonlyMap<string, ClientSessionDirectoryNode>;
};

type Node = ClientSessionDirectoryNode;
type RecordNode = Omit<Node, "children" | "aliases"> & { children: string[]; aliases: string[] };
const normalize = (value: string) =>
  value.normalize("NFKC").replace(/\s+/gu, " ").trim().toLowerCase();
function label(value: string | null, fallback: string) {
  const text = value?.normalize("NFKC") ?? "";
  if (/@|https?:|www\.|\d[\d. ()-]{6,}\d|(?:HKD|USD|CNY|\$)\s*\d/i.test(text)) return fallback;
  return displayName(text, fallback);
}
export { label as clientSessionLabel };
// Only generated document numbers may contain long digit sequences. Mixed
// suffixes need a known revision or sheet series, never a free-form prefix.
function quoteNumber(value: string | null) {
  if (!value) return null;
  const [number, suffix, extra] = value.split("-");
  if (extra !== undefined) return null;
  if (/^Q$/i.test(number))
    return suffix !== undefined && /^[a-z]{1,24}$/i.test(suffix) ? value : null;
  if (!/^Q\d{5,16}$/i.test(number)) return null;
  return suffix === undefined || /^(?:[a-z]{1,12}|(?:R|V)?\d{1,7})$/i.test(suffix) ? value : null;
}
function jobNumber(value: string | null): value is string {
  if (!value) return false;
  // Only established sheet series may pair a word with a serial number.
  // An arbitrary prefix can turn pricing or contact text into a search alias.
  return (
    /^(?:JS-\d{4}-\d{4,7}|\d{5}-[a-z]{2}|JS?-[a-z]{1,24})$/i.test(value) ||
    /^JS-(?:(?:SEARCH|DEMO|FIX)-)?\d{1,7}$/i.test(value)
  );
}
const clientStages = new Set(["not_started", "onboarding", "live", "stalled", "active"]);

// A shared account proves scope, but cannot resolve two different populated
// subjects. Check all linked records even when a middle record omits a field.
function agree(...links: (Link | undefined)[]) {
  return (["account_id", "client_id", "lead_id"] as const).every(
    (key) => new Set(links.map((link) => link?.[key]).filter(Boolean)).size <= 1,
  );
}
function compare(a: Node, b: Node) {
  return (
    a.kind.localeCompare(b.kind) ||
    normalize(a.title).localeCompare(normalize(b.title)) ||
    (a.date ?? "").localeCompare(b.date ?? "") ||
    a.reference.localeCompare(b.reference)
  );
}
function company(n: Node) {
  return ["account", "client", "lead", "lead_draft"].includes(n.kind);
}
function byKind(n: Node, hint?: ClientSessionHint) {
  return !hint || n.kind === hint || (hint === "lead" && n.kind === "lead_draft");
}
export function matchClientSessionCatalog(
  catalog: ClientSessionCatalog,
  selector: string,
  options: { hint?: ClientSessionHint; namedClient?: string } = {},
): { matches: string[]; conflict?: "named_client" } {
  const key = normalize(selector);
  if (!catalog.complete || !key) return { matches: [] };
  const nodes = [...catalog.nodes.values()];
  const named = options.namedClient === undefined ? undefined : normalize(options.namedClient);
  function scope(n: Node) {
    const seen = new Set<string>();
    let current: Node | undefined = n;
    while (current?.parentReference && !seen.has(current.reference)) {
      seen.add(current.reference);
      current = catalog.nodes.get(current.parentReference);
    }
    return current && company(current) ? current : undefined;
  }
  function sameCompany(n: Node, name: string, partial = false) {
    const root = scope(n);
    if (!root || !name) return false;
    return [root.title, ...root.aliases].some((alias) => {
      const normalized = normalize(alias);
      return partial ? normalized.includes(name) : normalized === name;
    });
  }
  const exact = nodes.filter(
    (n) => n.reference === key || (!company(n) && n.aliases.some((a) => normalize(a) === key)),
  );
  const eligible = (n: Node) =>
    byKind(n, options.hint) && (named === undefined || sameCompany(n, named));
  if (exact.length) {
    if (named !== undefined && exact.some((n) => !sameCompany(n, named)))
      return { matches: [], conflict: "named_client" };
    return {
      matches: exact
        .filter(eligible)
        .sort(compare)
        .map((n) => n.reference),
    };
  }
  const direct = nodes.filter(
    (n) =>
      eligible(n) &&
      ((!["job", "quotation"].includes(n.kind) && normalize(n.title).includes(key)) ||
        (!!options.hint && sameCompany(n, key, true))),
  );
  // A retained root and its descendants cannot occupy two continuation frames.
  const refs = new Set(direct.map((n) => n.reference));
  return {
    matches: direct
      .filter((n) => {
        let parent = n.parentReference;
        while (parent) {
          if (refs.has(parent)) return false;
          parent = catalog.nodes.get(parent)?.parentReference ?? null;
        }
        return true;
      })
      .sort(compare)
      .map((n) => n.reference),
  };
}

type Quote = Awaited<ReturnType<typeof ownedQuotes>>[number];
type Deal = Link & {
  id: string;
  name: string;
  stage: string;
  status: string;
  updated_at: string;
  quote_id: string | null;
  contact_id: string | null;
  source_campaign_id: string | null;
  renewal_engagement_id: string | null;
};
type Renewal = Link & {
  id: string;
  client_id: string;
  status: string;
  due: string | null;
  quote_id: string | null;
};
type PrivateRow = { id: string; receipt_id: string; review_id: string; created_at: string };
type Conversion = { draft_id: string; quote_id: string; lead_id: string };
type ConversionLink = Conversion & { briefId: string };

export async function loadClientSessionCatalog(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
): Promise<ClientSessionCatalog> {
  return buildCatalog(ctx, db, day);
}

// Verification only. Reapply the directory's full relationship checks to a
// single reauthorized historical callback without making it discoverable.
export async function callbackOnOpportunity(
  ctx: RequestAuthorization,
  db: Queryable,
  day: BriefingDay,
  history: LinkedTask,
  reference: string,
) {
  const catalog = await buildCatalog(ctx, db, day, history);
  if (!catalog.complete) throw Error("Client session sources incomplete");
  const task = catalog.nodes.get(
    refFor(ctx.actor.profileId, "client-session:callback:" + history.task_id),
  );
  return (
    task?.parentReference === reference && catalog.nodes.get(reference)?.locator.source === "deal"
  );
}

// Commands recheck the same client, deal and project relationships after
// locking their parents. A verified callback can already be complete when
// a consultation uses it. Keep that row private to this authorization read.
export async function reviewRelationships(
  ctx: RequestAuthorization,
  db: Queryable,
  task?: LinkedTask,
) {
  const catalog = await buildCatalog(
    ctx,
    db,
    { zone: ctx.session.profile.timezone || "Asia/Singapore" },
    task,
    true,
  );
  if (!catalog.complete) throw Error("Review relationships unavailable");
  return catalog.nodes;
}

async function buildCatalog(
  ctx: RequestAuthorization,
  db: Queryable,
  day: Pick<BriefingDay, "zone">,
  history?: LinkedTask,
  reviewOnly = false,
): Promise<ClientSessionCatalog> {
  const owner = ctx.actor.profileId;
  const nodes = new Map<string, RecordNode>();
  let source = "clients";
  // Only stable work references belong here. Ranked sales evidence owns current action references.
  const ref = (kind: ClientSessionKind, id: string) =>
    refFor(owner, "client-session:" + kind + ":" + id);
  function add(
    kind: ClientSessionKind,
    locator: ClientSessionLocator,
    title: string,
    stage: string,
    date: string | null,
    parentReference: string | null,
    aliases: string[] = [],
    detail = kind.replaceAll("_", " "),
  ) {
    const key =
      locator.source === "private_quotation"
        ? "private:" + locator.id
        : locator.source === "session"
          ? "session:" + locator.id
          : locator.id;
    const reference = ref(kind, key);
    const node: RecordNode = {
      reference,
      kind,
      title,
      stage,
      detail,
      date: date && !/^\d{4}-\d\d-\d\d$/.test(date) ? localDay(date, day.zone) : date,
      parentReference,
      aliases,
      children: [],
      expandable: false,
      locator,
    };
    nodes.set(reference, node);
    return node;
  }
  const read = <T>(sql: string, values: readonly unknown[] = [owner]) => query<T>(sql, values, db);
  try {
    if (
      ctx.actor.status !== "active" ||
      ctx.session.profile.id !== owner ||
      !can(ctx, "agents.run")
    )
      return { complete: true, unavailable: [], nodes };
    const targets = await clientDirectory(ctx, db, day.zone);
    const accountsById = new Map<string, Target>();
    const leadsById = new Map<string, Target>();
    const clientsById = new Map<string, Target>();
    const root = (t: Target) => ref(t.kind, t.id);
    for (const t of targets) {
      const accountId = t.kind === "account" ? t.id : null;
      const parent = accountId ? root(t) : null;
      const names: string[] = [];
      if (accountId) {
        accountsById.set(accountId, t);
        add(
          "account",
          { source: "account", id: accountId, accountId },
          label(t.choice.name, "Company"),
          t.stage,
          t.choice.date,
          null,
          names,
        );
      }
      for (const kind of ["client", "lead"] as const) {
        for (const row of kind === "lead" ? t.leads : t.clients) {
          const name = label(row.name, kind === "lead" ? "Enquiry" : "Client");
          (kind === "lead" ? leadsById : clientsById).set(row.id, t);
          names.push(name);
          add(
            kind,
            { source: kind, id: row.id, accountId },
            name,
            kind === "client" && !clientStages.has(row.stage) ? "unknown" : row.stage,
            row.updated,
            parent,
            [],
            accountId ? "Account " + kind : "Standalone " + kind,
          );
        }
      }
    }
    // Undefined means a populated link was not verified. Null means no subject.
    function subject(row: Link, area: "commercial" | "delivery_finance" = "commercial") {
      if (!row.account_id && !row.lead_id && !row.client_id) return null;
      const t = row.account_id
        ? accountsById.get(row.account_id)
        : row.lead_id
          ? leadsById.get(row.lead_id)
          : clientsById.get(row.client_id!);
      return t && belongs(t, row) && section(ctx, t, area) ? t : undefined;
    }
    function permitted(type: string, id: string, capability: Capability) {
      return ([capability, "agents.run"] as const).every(
        (cap) =>
          evaluateAuthorization({
            actor: ctx.actor,
            overrides: ctx.overrides,
            now: ctx.now,
            capability: cap,
            target: { resourceType: type, resourceId: id, ownerProfileId: owner },
          }).allowed,
      );
    }
    const conversions = new Map<string, ConversionLink>();
    async function loadPrivateWork() {
      const config = leadConfig();
      if (
        config?.owner === owner &&
        ctx.actor.role === "sales" &&
        can(ctx, "leads.view") &&
        can(ctx, "leads.create")
      ) {
        source = "consent";
        leadPermission(ctx);
        const binding = await leadConsent(owner, db, false);
        const bindings = savedLeadBindings(binding);
        const authorizedDrafts: string[] = [];
        const savedIds = (r: PrivateRow) => ({
          id: r.id,
          receiptId: r.receipt_id,
          reviewId: r.review_id,
        });
        source = "lead_drafts";
        const drafts = await read<PrivateRow & { company_name: string }>(
          `select d.id,d.company_name,d.created_at,d.receipt_id,d.review_id from sales_lead_drafts d
        join sales_lead_reviews r on r.id=d.review_id and r.owner_id=d.owner_id and r.state='saved'
        join command_receipts c on c.id=d.receipt_id and c.actor_id=d.owner_id and c.scope='sales.lead.draft'
          and c.idempotency_key=r.id::text and c.result->>'id'=d.id::text
        where d.owner_id=$1 and r.client_digest=$2 and r.consent_digest=any($3::text[])`,
          [owner, config.client, bindings],
        );
        for (const d of drafts) {
          if (!permitted("sales_lead_draft", d.id, "leads.view")) continue;
          authorizedDrafts.push(d.id);
          add(
            "lead_draft",
            { source: "lead_draft", ...savedIds(d) },
            label(d.company_name, "Private enquiry"),
            "saved",
            d.created_at,
            null,
          );
        }
        if (campaignBriefAllowed(ctx)) {
          source = "briefs";
          const briefs = await read<PrivateRow & { draft_id: string; title: string }>(
            `with verified as (${verifiedBriefSql})
          select b.id,b.draft_id,b.receipt_id,b.review_id,b.created_at,b.brief->>'title' title
          from sales_campaign_briefs b join verified v on v.id=b.id where b.owner_id=$1 and b.draft_id=any($4::uuid[])`,
            [owner, config.client, binding, authorizedDrafts, bindings],
          );
          for (const b of briefs) {
            const parent = ref("lead_draft", b.draft_id);
            if (nodes.has(parent) && permitted("sales_campaign_brief", b.id, "campaigns.view"))
              add(
                "brief",
                { source: "brief", draftId: b.draft_id, ...savedIds(b) },
                label(b.title, "Campaign brief"),
                "saved",
                b.created_at,
                parent,
              );
          }
        }
        if (quotationEnabled(ctx) && can(ctx, "approvals.view")) {
          source = "private_quotations";
          const quotes = await read<PrivateRow & { brief_id: string; status: string }>(
            `with briefs as (${verifiedBriefSql}), drafts as (${saved})
          select q.id,q.brief_id,q.status,q.created_at,q.receipt_id,q.review_id
          from drafts q join briefs b on b.id=q.brief_id and b.receipt_id::text=q.offer->>'campaign_receipt'
          and b.hash=q.offer->>'source_hash' and b.company_name=q.offer->>'company'
          where q.offer->>'brief_id'=q.brief_id::text and (q.offer->>'reviewer_id') is not distinct from q.reviewer_id
          and (q.status in ('draft','pending_manager') or exists(
            select 1 from command_receipts c where c.id=q.decision_receipt and c.actor_id=q.reviewer_id
            and c.scope=$4 and c.idempotency_key=q.id::text and c.result->>'digest'=q.digest and c.result->>'status'=q.status))`,
            [owner, config.client, binding, "sales.quotation.decision", bindings],
          );
          for (const q of quotes) {
            const parent = ref("brief", q.brief_id);
            if (
              !nodes.has(parent) ||
              !permitted("sales_quotation_draft", q.id, "quotes.view") ||
              !permitted("private_quotation", q.id, "approvals.view")
            )
              continue;
            add(
              "quotation",
              { source: "private_quotation", briefId: q.brief_id, ...savedIds(q) },
              "Private quotation",
              q.status,
              q.created_at,
              parent,
            );
          }
          source = "conversions";
          for (const row of await read<Conversion>(verifiedConversions)) {
            const draft = nodes.get(ref("quotation", "private:" + row.draft_id));
            if (draft?.locator.source === "private_quotation")
              conversions.set(row.quote_id, { ...row, briefId: draft.locator.briefId });
          }
        }
      }
    }
    const deals = new Map<string, Deal>();
    const open = new Map<string, string>();
    const renewals = new Map<string, Renewal>();
    const quotes = new Map<string, Quote>();
    function agreesWithDeal(deal: Deal, ...links: (Link | undefined)[]) {
      const engagement = deal.renewal_engagement_id
        ? renewals.get(deal.renewal_engagement_id)
        : undefined;
      // A renewal can omit the lead that is populated on its verified baseline.
      const baseline = engagement?.quote_id ? quotes.get(engagement.quote_id) : undefined;
      return agree(
        deal,
        deal.quote_id ? quotes.get(deal.quote_id) : undefined,
        engagement,
        baseline,
        ...links,
      );
    }
    async function loadCommercialWork() {
      source = "quotations";
      const parents = new Map<string, string>();
      if (can(ctx, "quotes.view")) {
        for (const q of await ownedQuotes(ctx, undefined, db)) {
          const t = subject(q);
          if (
            t === undefined ||
            (q.contact_account && t !== accountsById.get(q.contact_account)) ||
            (q.contact_account &&
              (!accountsById.has(q.contact_account) ||
                !section(ctx, accountsById.get(q.contact_account)!, "commercial"))) ||
            (q.brief_id && !visible(ctx, "sales_brief", q.brief_id))
          )
            continue;
          quotes.set(q.id, q);
        }
        const rows = await read<{ id: string; parent_quote_id: string }>(
          `select id,parent_quote_id from quotes where created_by=$1 and parent_quote_id is not null`,
        );
        for (const r of rows) parents.set(r.id, r.parent_quote_id);
      }
      // Reject broken replacement chains before deals or renewals can copy their IDs.
      function validChain(q: Quote) {
        const visited = new Set<string>();
        let current: Quote | undefined = q;
        while (current) {
          if (
            visited.has(current.id) ||
            subject(current) !== subject(q) ||
            current.brief_id !== q.brief_id ||
            current.deal_id !== q.deal_id ||
            current.lead_id !== q.lead_id ||
            current.client_id !== q.client_id
          )
            return false;
          visited.add(current.id);
          const parent = parents.get(current.id);
          if (!parent) return true;
          current = quotes.get(parent);
        }
        return false;
      }

      source = "renewals";
      if (can(ctx, "engagements.view") && can(ctx, "accounts.view")) {
        const rows =
          await read<Renewal>(`select e.id,e.client_id,e.lead_id,e.quote_id,e.status,e.renewal_date::text due
        from engagements e where e.owner=$1 and e.status in ('active','paused')`);
        for (const e of rows) {
          const t = subject(e);
          const baseline = e.quote_id && quotes.get(e.quote_id);
          if (
            !t ||
            !visible(ctx, "engagement", e.id) ||
            (e.quote_id && (!baseline || baseline.client_id !== e.client_id || !agree(e, baseline)))
          )
            continue;
          renewals.set(e.id, e);
        }
      }
      source = "opportunities";
      const renewalDeals = new Map<string, string>();
      const quoteDeals = new Map<string, string | null>();
      const rows =
        await read<Deal>(`select d.id,d.name,d.stage,d.status,d.updated_at,d.account_id,d.lead_id,d.quote_id,d.source_campaign_id,d.contact_id,d.renewal_engagement_id
      from deals d left join campaigns c on c.id=d.source_campaign_id
      left join account_contacts ac on ac.id=d.contact_id left join accounts a on a.id=ac.account_id
      where d.owner=$1 and (d.source_campaign_id is null or c.owner=$1)
        and (d.contact_id is null or (a.account_owner=$1 and (d.account_id is null or ac.account_id=d.account_id)))`);
      for (const d of rows) {
        const t = subject(d);
        const q = d.quote_id ? quotes.get(d.quote_id) : undefined;
        const e = d.renewal_engagement_id ? renewals.get(d.renewal_engagement_id) : undefined;
        if (
          t === undefined ||
          !visible(ctx, "deal", d.id) ||
          !agreesWithDeal(d) ||
          (d.contact_id && !visible(ctx, "account_contact", d.contact_id)) ||
          (d.source_campaign_id && !visible(ctx, "campaign", d.source_campaign_id)) ||
          (d.quote_id && (!q || subject(q) !== t || (q.deal_id && q.deal_id !== d.id))) ||
          (d.renewal_engagement_id && (!e || subject(e) !== t))
        )
          continue;
        deals.set(d.id, d);
        if (d.quote_id) quoteDeals.set(d.quote_id, quoteDeals.has(d.quote_id) ? null : d.id);
      }
      // A rejected dependency can invalidate another link in the opposite
      // direction. Resolve the entire set before projecting any of their IDs.
      let size: number;
      do {
        size = quotes.size + renewals.size + deals.size;
        for (const q of quotes.values()) {
          const deal = q.deal_id && deals.get(q.deal_id);
          if (
            (q.deal_id && (!deal || !agreesWithDeal(deal, q))) ||
            quoteDeals.get(q.id) === null ||
            !validChain(q)
          )
            quotes.delete(q.id);
        }
        for (const e of renewals.values()) {
          if (e.quote_id && !quotes.has(e.quote_id)) renewals.delete(e.id);
        }
        for (const d of deals.values()) {
          if (
            (d.quote_id && !quotes.has(d.quote_id)) ||
            (d.renewal_engagement_id && !renewals.has(d.renewal_engagement_id))
          )
            deals.delete(d.id);
        }
      } while (size !== quotes.size + renewals.size + deals.size);
      for (const d of deals.values()) {
        if (d.status !== "open" || ["won", "lost"].includes(d.stage)) continue;
        const t = subject(d);
        const node = add(
          "opportunity",
          { source: "deal", id: d.id, quoteId: d.quote_id, engagementId: d.renewal_engagement_id },
          label(d.name, "Opportunity"),
          d.stage,
          d.updated_at,
          t ? root(t) : null,
        );
        open.set(d.id, node.reference);
        if (d.renewal_engagement_id) renewalDeals.set(d.renewal_engagement_id, d.id);
      }
      source = "renewals";
      for (const e of renewals.values()) {
        const dealId = renewalDeals.get(e.id) ?? null;
        add(
          "renewal",
          {
            source: "engagement",
            id: e.id,
            clientId: e.client_id,
            baselineQuoteId: e.quote_id,
            dealId,
          },
          "Renewal",
          e.status,
          e.due,
          dealId ? open.get(dealId)! : root(subject(e)!),
        );
      }
      source = "quotations";
      for (const q of quotes.values()) {
        const t = subject(q);
        const reverse = quoteDeals.get(q.id);
        const dealId = q.deal_id ?? (reverse && deals.has(reverse) ? reverse : null);
        const conversion = conversions.get(q.id);
        const parentQuoteId = parents.get(q.id) ?? null;
        const number = quoteNumber(q.number);
        const aliases = number ? [number] : [];
        let parent = (dealId && open.get(dealId)) || (t ? root(t) : null);
        const locator: ClientSessionLocator = {
          source: "quote",
          id: q.id,
          dealId,
          briefId: q.brief_id,
          parentQuoteId,
          leadId: q.lead_id,
          clientId: q.client_id,
          accountId: q.account_id,
        };
        if (conversion && q.lead_id === conversion.lead_id) {
          const from = ref("quotation", "private:" + conversion.draft_id);
          aliases.push(from);
          nodes.delete(from);
          locator.privateQuoteId = conversion.draft_id;
          locator.campaignBriefId = conversion.briefId;
          parent = ref("brief", conversion.briefId);
        }
        add("quotation", locator, number ?? "Quotation", q.status, q.updated_at, parent, aliases);
      }
    }
    async function loadJobs() {
      source = "jobs";
      if (can(ctx, "job_sheets.view")) {
        const jobs = await read<{
          id: string;
          quote_id: string;
          number: string;
          job_number: string | null;
          status: string;
          updated_at: string;
          accepted_quote_version_id: string;
        }>(`
        select j.id,j.quote_id,j.job_number,j.number,j.status,j.updated_at,j.accepted_quote_version_id
        from job_sheets j join quotes q on q.id=j.quote_id and q.created_by=$1 and q.status='accepted'
        join quote_versions v on v.id=q.accepted_version_id and v.quote_id=q.id and v.reason='accepted'
        where j.sales_owner=$1 and j.accepted_quote_version_id=v.id
          and j.account_id is not distinct from q.account_id and j.client_id is not distinct from q.client_id
          and j.contact_id is not distinct from q.contact_id
          and (select count(*) from job_sheets where quote_id=q.id)=1`);
        for (const j of jobs) {
          const parent = ref("quotation", j.quote_id);
          const q = quotes.get(j.quote_id);
          if (
            !q ||
            !nodes.has(parent) ||
            subject(q, "delivery_finance") === undefined ||
            !visible(ctx, "job_sheet", j.id)
          )
            continue;
          const numbers = [...new Set([j.job_number, j.number].filter(jobNumber))];
          add(
            "job",
            {
              source: "job",
              id: j.id,
              quoteId: j.quote_id,
              acceptedVersionId: j.accepted_quote_version_id,
            },
            numbers[0] ?? "Job",
            j.status,
            j.updated_at,
            parent,
            numbers,
          );
        }
      }
    }
    async function loadCampaigns() {
      source = "campaigns";
      if (canUseWorkforce(ctx, "campaign")) {
        const campaigns = await read<
          PilotCampaign & {
            session_id: string | null;
            title: string | null;
            starts_at: string;
            status: string;
            updated_at: string;
          }
        >(`
        select ${pilotCampaignColumns},c.status,c.updated_at,s.id session_id,s.title,s.starts_at
        from campaigns c ${pilotCampaignJoins} left join campaign_sessions s on s.campaign_id=c.id where c.owner=$1`);
        for (const c of campaigns) {
          const id = c.campaign_id;
          if (!visible(ctx, "campaign", id) || pilotCampaignAccess(ctx, c) !== "allowed") continue;
          const parent = ref("campaign", id);
          if (!nodes.has(parent))
            add(
              "campaign",
              { source: "campaign", id },
              label(c.campaign, "Campaign"),
              c.status,
              c.updated_at,
              null,
            );
          if (c.session_id && visible(ctx, "campaign_session", c.session_id))
            add(
              "campaign",
              { source: "session", id: c.session_id, campaignId: id },
              label(c.title, "Session"),
              "session",
              c.starts_at,
              parent,
              [],
              "Campaign session",
            );
        }
      }
    }
    async function loadTasks() {
      source = "tasks";
      const tasks = history
        ? [
            {
              ...history,
              id: history.task_id,
              linked: true,
              callback: true,
              restricted: history.held,
              created: null,
            },
          ]
        : await visibleTasks(ctx, db, null);
      const callbacks = history
        ? null
        : await readCallbackAvailability(
            ctx,
            db,
            tasks.filter((t) => t.linked).map((t) => t.id),
          );
      const titles = await read<{
        id: string;
        title: string;
        project_deal: string | null;
        project_quote: string | null;
        project_contact: string | null;
        project_owner: string | null;
      }>(
        `
      select t.id,t.title,p.deal_id project_deal,p.quote_id project_quote,p.contact_id project_contact,p.owner project_owner
      from tasks t left join projects p on p.id=t.project_id
      left join account_contacts pc on pc.id=p.contact_id
      left join accounts pa on pa.id=pc.account_id
      where t.assigned_to=$1 and t.id=any($2::uuid[])
      ${reviewOnly ? "and not exists(select 1 from guided_quotation_followups gf where gf.task_id=t.id)" : ""}
      and (p.contact_id is null or (pa.account_owner=$1 and pc.account_id=p.account_id))`,
        [owner, tasks.map((t) => t.id)],
      );
      const details = new Map(titles.map((r) => [r.id, r]));
      for (const task of tasks) {
        const row = details.get(task.id);
        const status = callbacks?.get(task.id)?.status;
        // A saved outcome may itself have created the hold. The historical
        // path already passed visibleOutcomeHistory and returns only whether
        // the task still belongs to the selected opportunity.
        if (
          !row ||
          (!history &&
            (task.restricted ||
              (task.linked && (!status || status === "restricted" || status === "unavailable"))))
        )
          continue;
        const t = subject(task, "delivery_finance");
        const accounts = new Set(
          [...task.accounts, task.account_id, task.linked_account, task.contact_account].filter(
            (id): id is string => !!id,
          ),
        );
        if (
          t === undefined ||
          accounts.size > 1 ||
          [...accounts].some((id) => {
            const account = accountsById.get(id);
            return !account || !section(ctx, account, "delivery_finance") || (t && t !== account);
          })
        )
          continue;
        const projectQuote = row.project_quote
          ? nodes.get(ref("quotation", row.project_quote))
          : null;
        const projectLink = row.project_quote ? quotes.get(row.project_quote) : undefined;
        const projectSubject = projectLink ? subject(projectLink) : null;
        const linkedAccount = [...accounts][0];
        if (
          projectQuote &&
          (!agree(task, projectLink) ||
            (linkedAccount && projectSubject !== accountsById.get(linkedAccount)) ||
            (t && t !== projectSubject))
        )
          continue;
        if (
          (task.project_id && row.project_owner !== owner) ||
          (row.project_contact && !visible(ctx, "account_contact", row.project_contact)) ||
          (row.project_quote && !projectQuote)
        )
          continue;
        const links = new Set(
          [
            task.deal_id,
            row.project_deal,
            projectQuote?.locator.source === "quote" ? projectQuote.locator.dealId : null,
          ].filter(Boolean),
        );
        if (links.size > 1) continue;
        const dealId = [...links][0] ?? null;
        const deal = dealId && deals.get(dealId);
        if (
          dealId &&
          (!deal ||
            !agreesWithDeal(deal, task, projectLink) ||
            (t && subject(deal) !== t) ||
            (linkedAccount && subject(deal) !== accountsById.get(linkedAccount)) ||
            (projectQuote && subject(deal) !== projectSubject))
        )
          continue;
        const parent =
          (dealId && open.get(dealId)) || projectQuote?.reference || (t ? root(t) : null);
        const code = refFor(owner, task.id).slice(0, 6).toUpperCase();
        const kind = task.callback ? "callback" : "task";
        const title = task.callback ? "Consultation callback" : label(row.title, "Follow-up task");
        add(
          kind,
          { source: kind, id: task.id, dealId, projectId: task.project_id },
          title,
          task.status,
          task.due ?? task.created,
          parent,
          [code],
          title + " · " + code,
        );
      }
    }
    if (!reviewOnly) await loadPrivateWork();
    await loadCommercialWork();
    if (!reviewOnly) {
      await loadJobs();
      await loadCampaigns();
    }
    if (!reviewOnly || history) await loadTasks();
    for (const node of nodes.values()) {
      if (node.parentReference) nodes.get(node.parentReference)!.children.push(node.reference);
    }
    for (const n of nodes.values()) {
      n.children.sort((a, b) => compare(nodes.get(a)!, nodes.get(b)!));
      n.expandable = n.children.length > 0 && (company(n) || n.kind === "campaign");
    }
    return { complete: true, unavailable: [], nodes };
  } catch {
    return { complete: false, unavailable: [source], nodes: new Map() };
  }
}

// Batch the same immutable conversion proof checked by official-quotation.stored.
const verifiedConversions = `select m.draft_id,m.quote_id,m.lead_id from official_quotation_conversions m
  join sales_quotation_drafts d on d.id=m.draft_id and d.owner_id=m.owner_id and d.status='approved'
    and d.decision_receipt=m.decision_receipt and m.approved_digest=encode(sha256(convert_to(d.offer::text,'UTF8')),'hex')
  join quotes q on q.id=m.quote_id and q.created_by=m.owner_id and q.approved_by=d.reviewer_id and q.lead_id=m.lead_id
  join leads l on l.id=m.lead_id and l.assigned_to=m.owner_id and l.company_name=d.offer->>'company'
  join command_receipts c on c.id=m.conversion_receipt and c.actor_id=m.owner_id and c.scope='sales.quotation.convert'
    and c.idempotency_key=m.draft_id::text and c.result->>'quote'=m.quote_id::text and c.result->>'digest'=m.approved_digest
    and c.result->>'pdf'=m.pdf_digest and c.result->>'commercial'=m.commercial_digest
    and c.result->>'snapshot'=encode(sha256(convert_to(m.snapshot::text,'UTF8')),'hex')
  where m.owner_id=$1 and q.status in ('approved','sent','viewed','accepted','expired')
    and m.snapshot->>'number'=q.number and m.snapshot->>'company'=l.company_name
    and m.commercial_digest=encode(sha256(convert_to(jsonb_build_array(q.id,q.number,q.created_by,q.approved_by,q.lead_id,q.client_id,q.account_id,q.deal_id,q.contact_id,q.currency,q.total_value,q.line_items,q.valid_until,q.quote_template_id,q.business_unit,q.cover_text,q.assumptions,q.payment_terms,q.terms_and_conditions,q.document_sections,q.parent_quote_id)::text,'UTF8')),'hex')`;
