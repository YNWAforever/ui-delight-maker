# Official guided quotation PDFs on UAT

Use this flow only for an approved guided quotation owned by the signed-in salesperson. The approval must come from an independent manager through the existing guided decision receipt. December Lab stays pending at Phase 4.6 activation.

## Sasha

Use the original private Sales OAuth connection and its read-only daily briefing. For an approved guided quotation, `conversion_url` points to **Review official quotation**. Give that exact link to the salesperson and say the PDF is created only after their browser confirmation. Never open or submit the link.

After confirmation, recheck the same briefing item. `pdf_url`, `conversion_receipt` and **Official quotation PDF ready** confirm the stored file. The HTML title and PDF header mark it UAT and unissued. A link is not evidence of issue, customer sending or acceptance.

## Sales browser

Open the exact review link. Check the customer, title, business unit, line services, quantities, net rates, total, payment terms, usage rights, exclusions and absolute validity date. Internal manager notes, pricing reasons, discounts, budgets and assumptions are omitted. Confirm **Create official quotation PDF** within one hour.

The action creates no lead or quotation. It stores one immutable PDF snapshot against the existing numbered approved quote. The quote stays approved and unissued, with no quote version, issuance, PDF delivery, acceptance or job sheet. Reopening the link returns the same PDF receipt. The authenticated download requires the current Sales session, owner scope and unchanged commercial digest.

## Activation and rollback

Apply additive migration 053 to the approved UAT database. Enable `CLIENTOPS_GUIDED_QUOTE_PDFS=true` alongside the existing official quotation, private quotation, guided decision and quotation-reviewer flags. Keep paid explanations off and simulation on.

The PDF command verifies the exact approved quote, owner, lead, active template, current business unit, canonical commercial digest, one approved manager decision, dedicated `quote.guided_decision` receipt, approval digest and browser proof. PDF rendering and the stored receipt commit atomically. Repeated confirmation returns the existing record. Disable `CLIENTOPS_GUIDED_QUOTE_PDFS` to remove the review and download routes plus Sasha’s PDF links while retaining stored history.

No MCP write permission is added. No customer contact, production deployment or issuance occurs.
