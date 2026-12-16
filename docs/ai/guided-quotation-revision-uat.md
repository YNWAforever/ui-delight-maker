# Guided quotation revisions on isolated UAT

After a guided issued quotation receives the factual outcome **Changes requested**, Sasha’s existing read-only Sales OAuth briefing returns `revision_url` as **Review and revise quotation**. The signed-in Sales owner edits and confirms the replacement in that browser workspace. MCP tools never save commercial terms or request approval.

The workspace shows the issued original, client note and signed receipt. The owner may change the brief scope, deliverables, active rates, custom prices, discounts, template, validity and payment terms. Customer, owning salesperson, business unit, currency and original confirmed budget stay fixed. Custom rates, discounts and overrides require a reason. A total above the original confirmed budget requires explicit acknowledgement. All pricing and deltas are recalculated on the server.

**Review changes** renders the server-calculated comparison without writing. **Save replacement draft** commits the draft only. The receipt reports one linked replacement, the changed brief version if scope changed, its actual reference and the delta from the issued original. Reopening the link shows the saved draft and receipt. Repeating an identical confirmation returns the same result. The original issued PDF, version, pointer and evidence remain unchanged.

## Manager approval and replacement issue

**Request manager approval** is a second signed action on an editable replacement draft. The saved draft becomes read-only while pending. Sasha shares the existing manager link with the Sales owner, and the assigned manager signs in separately. Manager approval, official PDF preparation and formal issuance continue through their existing flows. A rejected replacement returns to the signed workspace. Saving it again creates one linked successor with the same eligible unrevoked reviewer, and fresh approval is required.

The original remains eligible for Accounting acceptance while valid until the replacement is formally issued. Once issued, the replacement becomes the current version for send and follow-up, and the original is superseded for acceptance. Saving, requesting approval, approving or issuing a replacement sends no message, creates no job and records no acceptance. Delivery remains unverified unless separately recorded.

## Change-order guardrail

If Accounting accepts the original, or a job sheet exists, guided replacement writes stop. An existing draft, pending request or approved replacement stays in history as **Change-order review required** and cannot be saved, approved or issued through this flow. The accepted quotation, acceptance evidence and existing job remain intact. Automatic change-order pricing, job creation and invoicing are outside this release.

## Activation and rollback

No new migration is required. Existing brief versions, replacement quotation links, quote reviews, reviewer assignments, receipts and audit history support the workflow. Enable `CLIENTOPS_GUIDED_QUOTE_REVISIONS=true` only on the isolated ClientOps UAT deployment with the existing Sales OAuth, guided decision, guided PDF, issuance and follow-through settings. Keep `CLIENTOPS_OPS_SIMULATE=true`, `CLIENTOPS_OPS_EXPLAIN=false`, seed-on-deploy off, and production on its existing deployment.

Disable `CLIENTOPS_GUIDED_QUOTE_REVISIONS` to remove the workspace and its Sasha actions. Saved drafts and history remain standard ClientOps records for authorized review. Do not delete them to roll back.
