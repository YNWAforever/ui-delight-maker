# Browser-confirmed lead drafts on isolated UAT

The private Sales connector can call `prepare_lead_draft` and `list_my_lead_drafts` for the designated sales pilot. The callback-only connector, other clients and personal tokens do not expose these tools. No MCP tool can save, promote or send a draft.

## Sales workflow

1. Verify the salesperson with `whoami`. Gather the company, enquiry source, stated need and next step. Include contact details only when supplied. Do not infer consent to contact anyone.
2. Check the salesperson’s existing drafts and leads. For new work, request one preview. Share the exact **Review lead draft** link in the private chat.
3. In the same salesperson’s signed-in UAT browser, check the fields. Choose **Save lead draft** or **Cancel**. For corrections, request a replacement preview. A fresh preview for the same company supersedes the previous one.
4. Verify the audit receipt. Reopening the saved link shows the original receipt. Ask Sasha to list saved drafts by company. The ten most recent matching drafts include the next step and receipt and omit contact details. No active pipeline entry, campaign, quote, task, send or automation is created.

## Controls

Migration 043 stores encrypted pending reviews separately from saved drafts. Reviews expire after ten minutes. Later preparations clear expired pending data for the same owner. A cancelled or consumed review immediately discards its encrypted payload. Only a random ID appears in the link. The signed browser action binds the review and session, checks the same origin and revalidates current permissions and consent. A single transaction saves the owner’s draft and the matching `sales.lead.draft` receipt. Existing company and email matches in that salesperson’s leads or drafts block creation.

Enable only on the isolated UAT deployment with `CLIENTOPS_LEAD_DRAFTS=true`, the pilot’s profile ID in `CLIENTOPS_LEAD_DRAFT_OWNER`, the SHA-256 digest of the authorized Sales reader client ID in `CLIENTOPS_LEAD_DRAFT_CLIENT` and a separate random 32-byte hexadecimal `CLIENTOPS_LEAD_DRAFT_KEY`. The OAuth issuer and database pins use the existing UAT settings. Key rotation invalidates pending previews. Disable the feature flag to withdraw both tools and the browser route while preserving receipts and drafts. Keep provider explanations disabled and simulations enabled.
