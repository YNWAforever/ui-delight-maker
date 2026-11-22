export const QUOTE_BUSINESS_UNIT_NAMES = {
  fimmick: "Fimmick",
  adfocate: "Adfocate",
  fimmick_crm: "Fimmick CRM",
  eldage: "Eldage",
  kinnso: "Kinnso",
} as const;

export type QuoteBusinessUnit = keyof typeof QUOTE_BUSINESS_UNIT_NAMES;

export const QUOTATION_TERMS_MAX_LENGTH = 10_000;

export function readQuoteBusinessUnit(value: unknown): QuoteBusinessUnit | null {
  return typeof value === "string" && Object.hasOwn(QUOTE_BUSINESS_UNIT_NAMES, value)
    ? (value as QuoteBusinessUnit)
    : null;
}
