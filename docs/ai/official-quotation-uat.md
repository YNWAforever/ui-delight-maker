# Official quotation PDFs on isolated UAT

A saved quotation must have one committed decision from its assigned independent manager. The current salesperson converts the exact approved terms in their own signed-in browser. The conversion creates one company-only UAT lead, one numbered approved quote and one stored, unissued PDF. It preserves the private lead draft, campaign brief, pricing snapshot and original decision. Paid providers, client contact, issuance, acceptance and job creation are outside this action.

## Using Sasha

1. Use the private Sales connection. Check `whoami` and `list_my_quotation_drafts` and select the exact draft and its receipt. Never send a lead, campaign or decision receipt as the draft receipt.
2. Call `get_quotation_conversion` with `draft_receipt`. Pending and rejected drafts have no link. Present the current decision. For a rejection, use the feedback to prepare a new draft for review. No shortcut exists for an expired or changed decision.
3. For an approved draft, give the salesperson the **Review official quotation** link. Only the matching signed-in owner may review the business unit, customer, services, net amounts, exclusions, payment, rights and relative validity. Confirm **Create official quotation and PDF** within one hour. Closing the tab leaves everything unchanged. A matching CRM lead or client blocks automatic creation for human reconciliation.
4. After confirmation, reopen the same review for the receipt or request the saved PDF link in Sasha. The download requires the owner’s current session and access. The immutable snapshot is explicitly marked UAT and unissued. Do not present it as an issued document or proof of client delivery.

## Evidence and boundaries

- Migration 046 stores the conversion link, approved and commercial digests, client-facing snapshot and PDF with a checksum. The creation receipt also covers the snapshot and file. Repeated submissions resolve to the same record. Conversion and output rendering share one database transaction. Failed rendering cannot leave a lead or a partial quote.
- The current business-unit template must match the approved draft. Conversion does not inject new boilerplate, a budget ceiling, reviewer notes or internal pricing reasons. The PDF displays the approved net rates. Phase 1 uses the standard Latin PDF fonts and rejects text those fonts cannot encode.
- The authorized issuance command can verify the existing decision against the unmodified quote. Its separate issue permission and explicit action remain required. A changed source or commercial snapshot fails verification. A changed proposal requires fresh review.
- Enable `CLIENTOPS_OFFICIAL_QUOTATIONS=true` only in the existing isolated quotation pilot. The action depends on its existing Sales OAuth binding, permissions, database pins and source receipts. Disable the flag to withdraw the conversion tool and downloads. No general OAuth write grant is introduced.

## After issuance

Use the [verified acceptance and Accounting handoff](quotation-handoff-uat.md) for the current issued version. The salesperson can follow the handoff from the original private draft receipt. The approval and PDF receipts do not establish client acceptance.
