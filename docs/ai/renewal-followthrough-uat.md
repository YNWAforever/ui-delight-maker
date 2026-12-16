# Renewal follow-through on isolated UAT

Phase 5C completes an existing-client renewal from its saved draft through official PDF, issuance, manual delivery and independently verified acceptance. It adds no lead and no write tool to the original read-only Sales OAuth connection.

Sasha uses `list_my_renewal_drafts` to read the current `progress` object. Report only its returned stage, next owner and action. Never approve, issue, mark sent, record an outcome or accept on the user's behalf.

## Approval and official quotation

1. The owning salesperson opens `quote_url`, checks the saved scope and requests approval. An assigned manager signs in separately. Sasha never decides.
2. After approval, the owner confirms the official PDF at `/api/guided-quotation-pdf?id=<quote>`. It remains unissued.
3. Under an active UAT operator grant, the owner reviews and confirms `/api/guided-quotation-issue?id=<quote>`. The issued PDF and version are immutable. A missing grant shows **Issuance authorization needed**.
4. Sales downloads the current issued PDF and sends it with existing email or WhatsApp tools. The browser records a manual send at `/api/guided-quotation-send?id=<quote>`, creates one follow-up task and later records outcomes at `/api/guided-quotation-outcome?id=<quote>`. No message is sent by ClientOps.
5. A client change request uses the existing signed-in guided revision path. The current version stays binding until a replacement is issued.

## Accounting verification

When Sales records **Client indicated acceptance**, the returned `accounting_url` opens `/api/renewal-acceptance?id=<quote>&version=<issuedVersion>`. Sales may share it with a separate active Accounting user. Sasha never opens it. The Accounting user signs in, checks original client evidence outside ClientOps, chooses signed quotation, written confirmation or purchase order, supplies a reference and attests.

Confirming creates one accepted version, one new job sheet in `accounting_review`, assigns that Accounting owner and moves only the unchanged open renewal opportunity to won. The original baseline quotation, version and job stay intact. Repeating the browser confirmation returns the original job and receipt.

Accounting job-sheet sign-off remains separate. No invoice, Xero record or payment is created.

## Activation and rollback

Apply additive migrations 057 and 058 to `clientops_uat` only through its migration ledger after their respective releases are green. Set `CLIENTOPS_RENEWAL_FOLLOWTHROUGH=true` alongside the existing approved renewal, guided decision, PDF, issuance, follow-through and revision flags on the isolated UAT project. Keep `CLIENTOPS_OPS_SIMULATE=true`, `CLIENTOPS_OPS_EXPLAIN=false`, paid calls off, seed-on-deploy off and production unchanged.

Reassignment does not transfer a renewal. Current ownership and role checks can refuse an action after reassignment while preserving evidence. Disable `CLIENTOPS_RENEWAL_FOLLOWTHROUGH` to withdraw client-renewal follow-through reads and actions while retaining saved drafts, receipts, versions, jobs and history.
