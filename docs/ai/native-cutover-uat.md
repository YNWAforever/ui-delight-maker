# Native workflow cutover on isolated UAT

The deployment must be the production target of the separate clientops-uat-20260930 project. Keep the previous [schedule and simulation settings](native-ops-uat.md), and set CLIENTOPS_NATIVE_CUTOVER=true on that deployment only. No schema change or external credential is required. Use the approved pilot owner. No automatic model calls, message sends, pricing decisions, approval decisions or CRM changes.

## Replacements

| Original export | Native operation | Next human action |
| --- | --- | --- |
| qualify-lead | Revenue Desk or Lead detail checks recorded contact, timing, budget and topics | Confirm qualification and change the stage manually |
| draft-reply | Revenue Desk prepares a local template for review | Confirm wording and permission. Nothing is sent |
| draft-quote | A local outline matches enquiry topics against active pricing templates | Open the existing quote editor and confirm quantities, price and approval |
| relationship-intelligence | Account detail presents recorded health, activity and next action | Review with the account owner |
| score-renewal-risk | Renewals presents the recorded risk, date and inactivity indicators | Review renewal intent. No replacement score is written |
| retention-sweep | Each health scan checks owned active engagements at 90, 60 and 30 days, overdue and 30 days without contact | Inspect the linked client. Existing notification keys suppress repeating an alert for the same episode |
| approval-sla | The scheduled Approval Coordinator lists routing problems, overdue reviews and changes requested | Use the existing authorized review. The four-hour indicator never decides or escalates a request |

The five local previews are unsaved. Unmatched rates are left for a person to select. When the independently gated governed reply feature is available, a newly approved generation request produces a separate pending wording review in the same transaction. Existing dispatch intents cannot be delivered by this path. Keep the existing MCP grants and sandbox feature state unchanged.

Note Tidy normalizes spaces and blank lines locally under the current policy. The invitation flow keeps its existing authorized manual-link handoff. Admins must protect that link like a credential. Do not include invitation URLs or client details in technical reports.

## Verification and rollback

Before promotion verify the UAT project, SHA, OAuth metadata, the single protected /api/native-ops/tick schedule, and all retired endpoints. Valid and invalid old workflow tokens must reach the same HTTP 410 response before any read or write. Keep the static workflow exports for historical reference. Shared external n8n installations and production credentials are outside the UAT cutover.

Verify original approval IDs, status, versions and links. A stuck run needs an individual decision with evidence, a locked unchanged attempt and an audit entry. Never replay it or infer a successful result. Never apply this procedure to a run with a linked approval. Preserve all original run IDs and histories.

To pause automatic checks without restoring n8n, follow the scheduler stop procedure and leave the cutover flag set. Pausing native operations must not re-enable the old transport. Retain the cutover guard during rollback. Before reverting to any earlier build, independently confirm external worker secrets, legacy schedules and paid provider credentials are absent. Verify the history after rollback. Never reverse a human decision as a deployment side effect.
