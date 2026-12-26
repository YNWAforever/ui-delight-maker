# Native AI Ops on isolated UAT

The native view is selected server-side by CLIENTOPS_NATIVE_OPS=true and APP_BASE_URL=https://clientops-uat-20260930.vercel.app together. Migrate through 041_native_ai_ops.sql with the existing migration runner first. Turn the flag off and redeploy to remove the pilot and refuse new work. Rollback leaves the native history available to a subsequent authorized deployment. Keep the legacy run ledger, approval queue and dispatch configuration intact.

## Operator walkthrough

1. Open /agents in UAT. Check all five tabs, the twelve roles and the three runnable checks. A viewer without agents.run cannot start checks or acknowledge findings.
2. Choose Run checks. The three checks record only native operational data. Look for the missing reviewer on the unsubmitted guided quote, any paused event imports, attendance exceptions and repeated joins. The available findings depend on the signed-in owner. Do not create artificial problems in shared CRM records to populate this screen.
3. Check the per-role result and attempt count under History & Costs. Do not interpret an empty result as a clean scan when no successful check ran. A failed read is eligible for delayed retry only on the worker allowlist. No business action, model request, direct CRM write or external dispatch belongs to this worker.
4. Marking an item acknowledged records an operational decision. Only a shared-address or repeated-join finding can be marked expected, for seven days. Changed evidence invalidates the decision. To avoid changing shared state, test decisions and pause/resume only on a disposable database during the first pilot.
5. Open Legacy Workforce. Old approvals and history stay in their original screens. No automatic cancellation or recovery. Compare aggregate IDs, statuses, quote versions and approval links with the preflight snapshot, separately accounting for any audited human changes.

## Automatic maintenance checks on isolated UAT

The isolated project uses the [Vercel Build Output API](https://vercel.com/docs/build-output-api/configuration) to register one minute-level wake. The worker creates health and approval jobs every 15 minutes and a quality check at 00:00 UTC (08:00 Singapore). After downtime it scans the current outstanding conditions. An active owner added partway through a day gets a first check. Duplicate wakes reuse the same window. The schedule column shows delivery separately from job outcomes. An overdue window is more than two minutes late. View per-attempt results in History & Costs.

After native cutover, a scheduled Approval Coordinator job processes a bounded SLA batch even when the cron owner's own findings do not include the assigned review. It records an in-app notice for an eligible reviewer or an audit exception for authorized operators. The notice never decides or reassigns an approval. On-demand scans do not send these notices. The legacy SLA webhook stays retired.

- Confirm the Vercel project is clientops-uat-20260930, which has its own production target for UAT. Set APP_BASE_URL to the isolated UAT origin. Use CLIENTOPS_OPS_SCHEDULE=true in both the build and runtime environments. System environment variables must include the project ID and environment. The UAT function timeout is 60 seconds.
- Set a random server-only CRON_SECRET of at least 32 characters as a sensitive variable in the isolated project, without a trailing newline. Vercel sends it as a bearer to GET /api/native-ops/tick. Set CLIENTOPS_OPS_OWNER_IDS to the single approved active UAT profile UUID and CLIENTOPS_OPS_OWNER_SHA256 to the SHA-256 hex digest of that UUID. Supply the same flags, owner, digest and server secret at build time and runtime. The secret uses at least 32 URL-safe alphanumeric, underscore or dash characters. A missing secret, disabled flag or empty owner list disables processing. Review [Vercel scheduling](https://vercel.com/docs/cron-jobs/manage-cron-jobs) before changing cadence.
- Set CLIENTOPS_NATIVE_OPS=true, CLIENTOPS_OPS_SIMULATE=true, CLIENTOPS_OPS_EXPLAIN=false and CLIENTOPS_SEED_ON_DEPLOY=0. The preview uses fixed examples and the same rule and text checks as the direct adapter. Simulation overrides provider credentials. No billing receipts, customer text or network requests to a provider. AI Quality Auditor shows real withheld results and missing cost data separately.
- Check the scheduled definition, delivery timestamp and one job per role and window on the current deployment. An alias assignment alone may leave the previous schedule in place. Activate only the verified isolated build. A missing bearer should return 401 after activation.
- To stop automatic jobs, set CLIENTOPS_OPS_SCHEDULE=false at build and runtime and promote the updated UAT build. Confirm an empty cron list and a 404 tick response. On-demand checks remain available. Set CLIENTOPS_OPS_RETRIES=false to block retries while keeping the scheduler. Never replay a legacy workflow to recover a failed read.

## Developer investigation

System Health shows restricted, redacted cases to administrators with agent configuration access. Reports use the latest check per pilot owner and role. An operator can copy a case for a developer. No customer information, raw failure messages, tokens or business IDs are included. The inspected build is the version displaying the report and may differ from the failing revision.

For this pilot, inspect the brief offline only. ClientOps does not launch a provider. A future authorized developer can select the clientops-maintenance primary agent in [OpenCode v2](https://opencode.ai/docs/agents/) using a clean checkout, a separate [Go connection](https://opencode.ai/docs/console/go/) and an approved code-sharing budget. Check the model and the [permissions](https://opencode.ai/docs/permissions/) before pasting the case. Use an isolated environment without secrets, global plugins or connected tools. The project profile permits only specified source reads. Do not use a general build agent as a fallback. All changes require separate human review.

## Original manual mode

For the original on-demand pilot leave CLIENTOPS_OPS_SCHEDULE=false and CLIENTOPS_OPS_EXPLAIN=false, with simulation disabled. The UI reports on-demand operation and no paid model usage. No OpenCode key or n8n configuration is required. An unavailable scheduler leaves retries pending and a subsequent on-demand check is a separate request.


An approved future explanation pilot requires a direct DEEPSEEK_API_KEY, CLIENTOPS_OPS_DATA_APPROVED=rules-only, CLIENTOPS_OPS_DAILY_MICROS as a daily UTC budget in millionths of a US dollar and explicit explanation enablement. Reserve 2,000 microdollars per attempt. The provider receives a rule identifier and generic description only. Verify current DeepSeek model IDs and rates before enabling. The cost estimate uses a conservative cache-miss calculation and must be reviewed if pricing changes. No automatic paid fallback, generated code execution or client-directed output.

## Outside this release

The full cutover still needs a separate review of old dispatchers and inbound callbacks, renewal reminders, overdue approval scheduling, Note Tidy and invitation delivery. Seven business roles are descriptions only. Technical Maintenance prepares cases for developer review. AI Quality Auditor covers validation and usage exceptions. Broader daily quality sampling remains deferred. No old run has been converted into a native job.
