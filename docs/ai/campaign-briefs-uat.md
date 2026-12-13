# Private email and WhatsApp campaign briefs on UAT

A salesperson can turn one saved lead draft into a private plan. The source stays a draft. No lead conversion, quote, audience import, scheduling or delivery is part of this workflow.

## From Sasha to the signed-in browser

1. On the original Sales OAuth connector, verify identity and find the saved lead with `list_my_lead_drafts`. Select the exact draft by its returned receipt. Inspect `list_my_campaign_briefs` for existing work before preparing another review.
2. Use `prepare_campaign_brief` with the lead receipt and draft content. Include a proposed audience and channel permissions, objective, deliverables, timing, KPIs, budget, email subject and body, WhatsApp message, reminders, registration, attendance and open questions. Keep unconfirmed dates, rates and goals explicit.
3. Open **Review campaign brief** from Sasha in the same salesperson’s signed-in browser. Review the source enquiry, next step and both messages. Choose **Save campaign brief** or **Cancel**. A new preview for this draft replaces the previous pending one. A new review expires after 60 minutes. The displayed Singapore deadline comes from the stored expiry. Existing links keep their original deadlines.
4. Reopen a saved link for the original audit receipt. Ask Sasha for the saved brief by company. The five latest matching briefs include the original copy, source receipt and separate campaign brief receipt. A saved title is unique for the same lead draft.

## Activation and controls

Apply additive migration 044 only to the isolated UAT branch after approval. Enable `CLIENTOPS_CAMPAIGN_BRIEFS=true` alongside the UAT private lead draft pilot. The same Sales client, salesperson, current consent, UAT database pins and active permissions are required. The callback-only connector has no brief tools. Disable the brief flag to withdraw the tools and browser route while retaining saved records.

The encrypted review binds the owner, client, consent, draft and review ID. A signed browser submission verifies the current lead receipt and rechecks its contents. A changed source requires a new review. Saving uses an atomic command receipt under `sales.campaign.brief`. Repeated submissions resolve to the same receipt. The link contains a random review ID. No contact fields are copied from the lead.

### OAuth refresh and saved lead drafts

Dynamic client refresh can update a registration timestamp without changing consent. The current fingerprint uses the grant version, resource and client security settings. For the original UAT pilot, `CLIENTOPS_LEAD_SAVED_BINDINGS` holds the verified current and historical SHA-256 fingerprints separated by a colon. This optional mapping applies only to a saved lead under the same current owner and registered client. It cannot authorize an earlier pending decision. Never copy the setting across accounts or deployments with different grants.
