# Campaign Planner UAT

Use only the isolated ClientOps UAT project. Register migrations 036, 037 and 038 with the existing migration runner. The read tools require CLIENTOPS_CAMPAIGN_PILOT=true and APP_BASE_URL=https://clientops-uat-20260930.vercel.app. Turn the switch off to withdraw them. Existing grants remain read-only. A separate expiring campaign_pilot_access entry controls operator preparation and roster uploads on owned campaigns. Populate campaign_channel_permissions only from verified channel and purpose evidence. Absent, withdrawn and conflicting permissions block selection.

## Operator check

1. Open your webinar and add a dated session. Use the session-specific import panel. Keep the legacy attendee importer for historical attendee data only.
2. Review registration and attendance files separately. Both require registrant_id, email, status and source_at with timezone. Consultation can be yes or no. Use a stable external ID per person. Set registration to registered or cancelled. Use attended, no_show or unknown for attendance. Names alone cannot match. An unresolved row must be checked before release.
3. After the session ends and the complete report is imported, confirm the report. Check active, cancelled, unresolved, absent, walk-in and attended counts separately. Select only the requested consultation callbacks, pick a due date and confirm the list. A retry must leave the same number of tasks.
4. Select a purpose and eligible channels, prepare the drafts and preview exclusions. Export only after confirming the list. Recheck suppression in the sending tool. Delivery evidence comes from operator reports with member_id, channel, provider_event_id, outcome and occurred_at. No campaign messages or reminders are sent by ClientOps or Sasha.
5. In private Grok use [Campaign Planner](skills/campaign-planner.md) with ClientOps UAT OAuth. Check a second actor cannot see the campaign and that no roster data comes back in the response. Verify role and audit rows. A read-only caller should get counts and draft copy only. If any import reported conflicts, check every affected record in the operator preview. Import the corrected file, then explicitly confirm the replacement before finalizing. A partial clean upload alone cannot clear a conflict.

## Hosted write gate

The inspected issuer advertised openid, profile, email and offline_access only. The hosted tenant has not demonstrated a separate sales grant and private click confirmation. Keep MCP in the read and preview fallback. The UI handles saves under the signed-in operator. A future scoped pilot must prove consent, renewal, card isolation, stale preview rejection, revocation and replay protection before exposing any commit tool.
