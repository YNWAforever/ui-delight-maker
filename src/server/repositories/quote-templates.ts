import { OperationError } from "@/lib/operations/errors";
import { QUOTE_BUSINESS_UNIT_NAMES, type QuoteBusinessUnit } from "@/lib/quote-business-units";
import type { PdfDocumentType, PdfTemplate, QuoteTemplate } from "@/lib/types";
import { query, queryOne, type Queryable } from "@/server/db/neon.server";

type BusinessUnitQuoteTemplate = QuoteTemplate & { business_unit: QuoteBusinessUnit };

export async function listQuoteTemplates(): Promise<BusinessUnitQuoteTemplate[]> {
  return query<BusinessUnitQuoteTemplate>(
    `select id, name, description, active, business_unit, default_terms_and_conditions,
            default_cover_text, default_scope_sections, default_assumptions, default_payment_terms,
            default_validity_days, starter_line_items, default_pdf_template_id,
            created_by, created_at, updated_at
     from quote_templates
     where active and business_unit is not null
     order by array_position($1::text[], business_unit)`,
    [Object.keys(QUOTE_BUSINESS_UNIT_NAMES)],
  );
}

export async function getBusinessUnitQuoteTemplate(id: string, db: Queryable) {
  return queryOne<BusinessUnitQuoteTemplate>(
    "select * from quote_templates where id = $1 and active and business_unit is not null",
    [id],
    db,
  );
}

export async function updateBusinessUnitQuoteTerms(id: string, terms: string | null) {
  const template = await queryOne<BusinessUnitQuoteTemplate>(
    `update quote_templates set default_terms_and_conditions = $2
     where id = $1 and active and business_unit is not null returning *`,
    [id, terms],
  );
  if (!template) throw new OperationError("NOT_FOUND", "Business unit template is unavailable.");
  return template;
}

export async function listPdfTemplates(documentType?: PdfDocumentType): Promise<PdfTemplate[]> {
  if (documentType) {
    return query<PdfTemplate>(
      `
        select *
        from pdf_templates
        where active = true
          and document_type = $1
        order by name
      `,
      [documentType],
    );
  }

  return query<PdfTemplate>(
    `
      select *
      from pdf_templates
      where active = true
      order by document_type, name
    `,
  );
}

export async function listCompactQuotePdfTemplates(limit = 10): Promise<PdfTemplate[]> {
  const boundedLimit = Math.min(10, Math.max(1, Math.trunc(limit)));
  return query<PdfTemplate>(
    `
      select id, name, document_type, active, brand_settings, sections,
             created_by, created_at, updated_at
      from pdf_templates
      where active = true and document_type = 'quote'
      order by name asc, id asc
      limit $1
    `,
    [boundedLimit],
  );
}
