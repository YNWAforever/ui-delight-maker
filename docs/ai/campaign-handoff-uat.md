# Campaign Manager and Job Sheet Assistant on UAT

Open AI Ops and choose **Plan campaign** or **Check handoff** from Overview or Agent Workforce. Both are on demand and read-only. The automatic checks remain separate. The native cutover flag, dedicated deployment, relevant campaign or sales pilot and current access are required.

## Plan campaign

Choose an owned campaign or webinar session. The campaign preparation grant must be active. The planner generates local email and WhatsApp drafts and shows eligible totals for each channel. Existing audience rules apply to each purpose, including channel permission, opt-outs, duplicate contact details and channel preference. The assistant never returns recipient addresses.

| Record | Plan |
| --- | --- |
| Campaign without a session | General outreach |
| Upcoming session | Invitation and registration reminder |
| Session under way, report incomplete or follow-up blocked by unresolved issues | Instructions to finish attendance review |
| Completed, finalized session | Separate attendee thanks and recording copy for confirmed no-shows |

Copy the wording for review. Replace bracketed links with verified links. A zero count means no eligible recipients on that channel. Draft text does not confer contact permission. Open the campaign to edit a draft or preview the current audience before any separately authorized save or export. No message or reminder is scheduled by an assistant.

## Check handoff

Choose an owned quote. A draft shows the next approval step. The review distinguishes supersession, change orders, issuance, client acceptance and Accounting review. The existing acceptance command is the only way to generate a sheet. Missing or ambiguous links need reconciliation.

For an accepted quote, verify its evidence, document version, linked sheet and amount. The checklist highlights missing PO or exception, owner eligibility, billing instructions, active portions, currencies, allocation and target dates. A reviewable sheet still requires an authorized Accounting decision. No private acceptance reference, PO text or instructions are returned.

## Rollout

The build inherits the UAT-only [cutover](native-cutover-uat.md), [schedule and simulation settings](native-ops-uat.md). No new environment variables, grants or schema changes. Roll back to the previous verified UAT build if needed, leaving paid inference and n8n dispatch disabled. Retest the 401 worker challenge, OAuth metadata, retired workflow routes, record visibility and original schedule.
