# Browser-confirmed renewal drafts on isolated UAT

Phase 5B extends the read-only renewal preview with one private review that the owning salesperson confirms in their browser. Saving creates one linked sales brief, open opportunity and draft quotation.

## Activation

Apply additive migration `056_renewal_drafts.sql` through the ClientOps migration ledger on `clientops_uat` only. Enable `CLIENTOPS_RENEWAL_DRAFTS=true` on the isolated UAT deployment with `CLIENTOPS_RENEWAL_PLANNER=true`, the existing original Sales OAuth connection, native cutover, simulation on, paid explanations off, seed-on-deploy off and the existing isolated quotation pilot. No new OAuth scope, provider or browser sign-in is introduced.

## Sasha workflow

1. Use `plan_renewal` first. Resolve one exact owned engagement and confirm the baseline, aggregate campaign evidence, possible plays and current active rates.
2. Use `prepare_renewal_draft` with that `engagement_id`, optional `baseline_quote_id`, the chosen goal and the salesperson-reviewed title, objective, audience, KPI, timeline, exclusions, dependencies, usage rights, payment terms, validity days and planning budget. Select current active rates from `available_rates` with positive integer quantities and a clear description per line. For renew-similar, the server can use verified standard baseline rates when all lines match an active rate.
3. Show the exact returned `review_url` as **Review renewal draft**. The review expires after 60 minutes and only the signed-in owner can save or cancel it. Sasha never opens or submits the link.
4. After the salesperson confirms, use `list_my_renewal_drafts` with the company name. Report the saved renewal draft receipt, opportunity stage and value, quotation number/status, assigned reviewer if present and the exact `quote_url` as **Open quotation draft**.

The browser confirmation creates the client sales brief, draft quotation, open opportunity in stage `proposal` with probability `0`, immutable renewal draft and command receipt in one transaction. In the exact-quote UAT reviewer pilot, an owner without a reporting manager receives the configured active manager as quotation reviewer. The quotation remains a draft and no approval request is submitted.

## Boundaries

Phase 5B uses current active standard rates only. Discounts, custom rates and mixed currencies are blocked. Stale sources, changed rates, duplicate open renewal opportunities and duplicate brief titles prevent saving. Repeating a confirmation returns the original receipt, opportunity and quotation.

Manager approval, official PDF generation, issuance, send records, client acceptance and job sheet creation remain separate human actions. Disable `CLIENTOPS_RENEWAL_DRAFTS` to remove both Phase 5B tools and the browser route while preserving saved drafts and receipts. Phase 5A remains controlled by `CLIENTOPS_RENEWAL_PLANNER`.
