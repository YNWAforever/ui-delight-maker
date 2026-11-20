import { createServerFn } from "@tanstack/react-start";
import { z } from "zod";
import { parseOperationInput } from "@/lib/operations/errors";
import { QuotationTermsSchema, UuidSchema } from "@/lib/operations/input-schemas";
import { requireCapability } from "@/server/auth/authorization.server";
import {
  listQuoteTemplates,
  updateBusinessUnitQuoteTerms,
} from "@/server/repositories/quote-templates";

const QuoteTemplateTermsSchema = z.strictObject({
  id: UuidSchema,
  terms_and_conditions: QuotationTermsSchema,
});

export const getQuoteTemplateSettings = createServerFn({ method: "GET" }).handler(async () => {
  await requireCapability("quotes.manage_templates");
  return listQuoteTemplates();
});

export const saveQuoteTemplateTerms = createServerFn({ method: "POST" })
  .validator((data: unknown) => parseOperationInput(QuoteTemplateTermsSchema, data))
  .handler(async ({ data }) => {
    await requireCapability("quotes.manage_templates");
    return updateBusinessUnitQuoteTerms(data.id, data.terms_and_conditions);
  });
