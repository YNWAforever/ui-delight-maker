export type IdentityMatchReason = "email" | "phone" | "company";

export interface IdentityContact {
  id: string;
  account_id: string | null;
  email?: string | null;
  phone?: string | null;
  account_name?: string | null;
}

export interface AcquisitionIdentity {
  company_name?: string | null;
  contact_email?: string | null;
  contact_phone?: string | null;
}

export interface IdentityMatch {
  contactId: string;
  accountId: string | null;
  reason: IdentityMatchReason;
}

export interface ForecastDeal {
  id: string;
  stage: string;
  status: "open" | "won" | "lost";
  value: number | null;
  probability: number | null;
  expected_close_date?: string | null;
  currency?: string | null;
}

export interface ForecastStageSummary {
  openValue: number | null;
  weightedValue: number | null;
  count: number;
}

export interface WeightedForecast {
  openValue: number | null;
  weightedValue: number | null;
  openByCurrency: Record<string, number>;
  byCurrency: Record<string, number>;
  byStage: Record<string, ForecastStageSummary>;
}

export interface CampaignAttributionDeal {
  id: string;
  source_campaign_id: string | null;
  status: "open" | "won" | "lost";
  value: number | null;
  currency?: string | null;
}

export interface CampaignAttribution {
  campaignId: string;
  wonRevenue: number | null;
  openPipeline: number | null;
  wonDeals: number;
  openDeals: number;
  byCurrency: Record<string, number>;
  pipelineByCurrency: Record<string, number>;
}

function currencyKey(currency: string | null | undefined) {
  const key = currency?.trim().toUpperCase() ?? "";
  return /^[A-Z]{3}$/.test(key) ? key : "UNSPECIFIED";
}

function addAmount(totals: Record<string, number>, currency: string, amount: number) {
  totals[currency] = (totals[currency] ?? 0) + amount;
}

function singleCurrencyTotal(totals: Record<string, number>) {
  const amounts = Object.values(totals);
  return amounts.length > 1 ? null : (amounts[0] ?? 0);
}

export interface ProjectSourceDeal {
  id: string;
  name: string;
  account_id: string | null;
  contact_id: string | null;
  quote_id: string | null;
  owner: string | null;
  status: "open" | "won" | "lost";
  value: number | null;
  currency: string;
}

export interface ProjectDraft {
  account_id: string | null;
  contact_id: string | null;
  deal_id: string;
  quote_id: string | null;
  name: string;
  owner: string | null;
  status: "onboarding";
  value: number | null;
  currency: string;
}

export type RenewalRiskLevel = "low" | "medium" | "high";

export interface RenewalRiskInput {
  health_score: number | null;
  renewal_date: string | null;
  today?: string;
}

export interface RenewalRiskAssessment {
  level: RenewalRiskLevel;
  nextBestAction: string;
  daysUntilRenewal: number | null;
}

export function normalizeEmail(email: string | null | undefined): string | null {
  const normalized = email?.trim().toLowerCase();
  return normalized || null;
}

export function normalizePhone(phone: string | null | undefined): string | null {
  const digits = phone?.replace(/\D/g, "");
  if (!digits) return null;
  if (digits.length === 8) return `852${digits}`;
  return digits;
}

export function findIdentityMatch(
  contacts: IdentityContact[],
  identity: AcquisitionIdentity,
): IdentityMatch | null {
  const email = normalizeEmail(identity.contact_email);
  if (email) {
    const contact = contacts.find((item) => normalizeEmail(item.email) === email);
    if (contact) {
      return { contactId: contact.id, accountId: contact.account_id, reason: "email" };
    }
  }

  const phone = normalizePhone(identity.contact_phone);
  if (phone) {
    const contact = contacts.find((item) => normalizePhone(item.phone) === phone);
    if (contact) {
      return { contactId: contact.id, accountId: contact.account_id, reason: "phone" };
    }
  }

  const company = identity.company_name?.trim().toLowerCase();
  if (company) {
    const contact = contacts.find((item) => item.account_name?.trim().toLowerCase() === company);
    if (contact) {
      return { contactId: contact.id, accountId: contact.account_id, reason: "company" };
    }
  }

  return null;
}

export function calculateWeightedForecast(deals: ForecastDeal[]): WeightedForecast {
  const byCurrency: Record<string, number> = {};
  const openByCurrency: Record<string, number> = {};
  const stages = new Map<
    string,
    { open: Record<string, number>; weighted: Record<string, number>; count: number }
  >();
  for (const deal of deals) {
    if (deal.status !== "open") continue;
    const currency = currencyKey(deal.currency);
    const value = deal.value ?? 0;
    const probability = Math.min(Math.max(deal.probability ?? 0, 0), 100);
    const weighted = value * (probability / 100);
    addAmount(openByCurrency, currency, value);
    addAmount(byCurrency, currency, weighted);
    const stage = stages.get(deal.stage) ?? { open: {}, weighted: {}, count: 0 };
    addAmount(stage.open, currency, value);
    addAmount(stage.weighted, currency, weighted);
    stage.count++;
    stages.set(deal.stage, stage);
  }
  return {
    openValue: singleCurrencyTotal(openByCurrency),
    weightedValue: singleCurrencyTotal(byCurrency),
    openByCurrency,
    byCurrency,
    byStage: Object.fromEntries(
      Array.from(stages, ([name, stage]) => [
        name,
        {
          openValue: singleCurrencyTotal(stage.open),
          weightedValue: singleCurrencyTotal(stage.weighted),
          count: stage.count,
        },
      ]),
    ),
  };
}

export function attributeCampaignRevenue(
  campaignId: string,
  deals: CampaignAttributionDeal[],
): CampaignAttribution {
  const byCurrency: Record<string, number> = {};
  const pipelineByCurrency: Record<string, number> = {};
  let wonDeals = 0;
  let openDeals = 0;
  for (const deal of deals) {
    if (deal.source_campaign_id !== campaignId) continue;
    if (deal.status === "won") {
      addAmount(byCurrency, currencyKey(deal.currency), deal.value ?? 0);
      wonDeals++;
    } else if (deal.status === "open") {
      addAmount(pipelineByCurrency, currencyKey(deal.currency), deal.value ?? 0);
      openDeals++;
    }
  }
  return {
    campaignId,
    wonRevenue: singleCurrencyTotal(byCurrency),
    openPipeline: singleCurrencyTotal(pipelineByCurrency),
    wonDeals,
    openDeals,
    byCurrency,
    pipelineByCurrency,
  };
}

export function buildProjectFromWonDeal(deal: ProjectSourceDeal): ProjectDraft | null {
  if (deal.status !== "won") return null;

  return {
    account_id: deal.account_id,
    contact_id: deal.contact_id,
    deal_id: deal.id,
    quote_id: deal.quote_id,
    name: deal.name,
    owner: deal.owner,
    status: "onboarding",
    value: deal.value,
    currency: deal.currency,
  };
}

export function assessRenewalRisk(input: RenewalRiskInput): RenewalRiskAssessment {
  const healthScore = input.health_score ?? 50;
  const daysUntilRenewal = getDaysUntilRenewal(input.renewal_date, input.today);

  if (healthScore < 45 && daysUntilRenewal !== null && daysUntilRenewal <= 60) {
    return {
      level: "high",
      nextBestAction: "Schedule executive check-in before renewal",
      daysUntilRenewal,
    };
  }

  if (healthScore < 60 || (daysUntilRenewal !== null && daysUntilRenewal <= 90)) {
    return {
      level: "medium",
      nextBestAction: "Review account plan and confirm success milestones",
      daysUntilRenewal,
    };
  }

  return {
    level: "low",
    nextBestAction: "Continue planned success cadence",
    daysUntilRenewal,
  };
}

function getDaysUntilRenewal(
  renewalDate: string | null,
  today = new Date().toISOString(),
): number | null {
  if (!renewalDate) return null;

  const renewal = Date.parse(renewalDate);
  const current = Date.parse(today);
  if (Number.isNaN(renewal) || Number.isNaN(current)) return null;

  return Math.ceil((renewal - current) / (1000 * 60 * 60 * 24));
}
