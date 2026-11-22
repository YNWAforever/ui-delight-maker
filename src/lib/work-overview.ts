import { z } from "zod";
import type { CurrencyTotal } from "@/lib/money";
import type { QuoteBusinessUnit } from "@/lib/quote-business-units";

export const workKinds = ["approval", "draft", "job"] as const;
export type WorkKind = (typeof workKinds)[number];
export const workPageSize = 4;
export const workFiltersSchema = z.object({
  kind: z.enum(workKinds).optional(),
  weekday: z.coerce.number().int().min(0).max(6).optional(),
  page: z.coerce.number().int().positive().max(1000000000).optional(),
});
export type WorkFilters = z.infer<typeof workFiltersSchema>;
export type WorkRecord = {
  id: string;
  kind: WorkKind;
  number: string | null;
  company: string | null;
  code: string | null;
  unit: QuoteBusinessUnit | null;
  template: string | null;
  terms: string | null;
  day: string | null;
  amount: string | null;
  currency: string;
};
export type WorkOverviewData = {
  today: string;
  monday: string;
  page: number;
  total: number;
  counts: Record<WorkKind, number>;
  amounts: CurrencyTotal[];
  records: WorkRecord[];
  week: { day: string; quotes: number; jobs: number }[];
  access: {
    quotes: boolean;
    jobs: boolean;
    tasks: boolean;
    approvals: boolean;
    leads: boolean;
    create: boolean;
  };
};
