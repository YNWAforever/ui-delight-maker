# Native AI Ops on isolated UAT

The native view is selected server-side by CLIENTOPS_NATIVE_OPS=true and APP_BASE_URL=https://clientops-uat-20260930.vercel.app together. Migrate through 041_native_ai_ops.sql with the existing migration runner first. Turn the flag off and redeploy to remove the pilot and refuse new work. Rollback leaves the native history available to a subsequent authorized deployment. Keep the legacy run ledger, approval queue and dispatch configuration intact.

## Operator walkthrough

1. Open /agents in UAT. Check all five tabs, the twelve roles and the three runnable checks. A viewer without agents.run cannot start checks or acknowledge findings.
2. Choose Run checks. The three checks record only native operational data. Look for the missing reviewer on the unsubmitted guided quote, any paused event imports, attendance exceptions and repeated joins. The available findings depend on the signed-in owner. Do not create artificial problems in shared CRM records to populate this screen.
3. Check the per-role result and attempt count under History & Costs. Do not interpret an empty result as a clean scan when no successful check ran. A failed read is eligible for delayed retry only on the worker allowlist. No business action, model request, direct CRM write or external dispatch belongs to this worker.
4. Marking an item acknowledged records an operational decision. Only a shared-address or repeated-join finding can be marked expected, for seven days. Changed evidence invalidates the decision. To avoid changing shared state, test decisions and pause/resume only on a disposable database during the first pilot.
5. Open Legacy Workforce. Old approvals and history stay in their original screens. No automatic cancellation or recovery. Compare aggregate IDs, statuses, quote versions and approval links with the preflight snapshot, separately accounting for any audited human changes.

## Deployment controls

Leave CLIENTOPS_OPS_SCHEDULE=false and CLIENTOPS_OPS_EXPLAIN=false in the first pilot. The UI reports on-demand operation and no paid model usage. No OpenCode key or n8n configuration is required. An unavailable scheduler leaves retries pending and a subsequent on-demand check is a separate request.

A later schedule requires an approved operator list in CLIENTOPS_OPS_OWNER_IDS, a server-only CLIENTOPS_OPS_TICK_SECRET of at least 32 characters and a verified schedule calling GET /api/native-ops/tick with the matching bearer. Configure that schedule separately. A minute-level wakeup is needed for prompt retries. Health and approvals use 15-minute windows, quality a daily window. Set CLIENTOPS_OPS_RETRIES=false for a global stop on new retries. Never retry the original legacy workflow to recover a read.

An approved future explanation pilot requires a direct DEEPSEEK_API_KEY, CLIENTOPS_OPS_DATA_APPROVED=rules-only, CLIENTOPS_OPS_DAILY_MICROS as a daily UTC budget in millionths of a US dollar and explicit explanation enablement. Reserve 2,000 microdollars per attempt. The provider receives a rule identifier and generic description only. Verify current DeepSeek model IDs and rates before enabling. The cost estimate uses a conservative cache-miss calculation and must be reviewed if pricing changes. No automatic paid fallback, generated code execution or client-directed output.

## Outside this release

The full cutover still needs a separate review of old dispatchers and inbound callbacks, renewal reminders, overdue approval scheduling, Note Tidy and invitation delivery. Nine planned roles are descriptions only. No old run has been converted into a native job.
