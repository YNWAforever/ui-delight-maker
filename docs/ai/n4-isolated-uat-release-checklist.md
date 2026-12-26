# N4 isolated UAT release checklist

**Prepared only — no release authorized.** Do not run the deployment example, move an alias,
apply a hosted migration, change settings, or start a workflow until separately approved.

Hosted acceptance is currently **blocked**: the latest read-only check of the isolated alias
`/api/build` returned HTTP 200 with `commitSha: "2fe3cc4ea65b777408cdc7fc086f100fbc80bebf"`,
which is the parallel `codex/clientops-sprint1-n2` branch, not the reconciled PR #263
candidate. That alias cannot be treated as reviewed-candidate evidence. PR #263's Vercel
preview is authentication-protected. Local integration, MCP, migration, build and bundle
checks pass with disposable PostgreSQL and fixture authentication; hosted alias target-ID
verification, live sign-in and Grok OAuth remain to be checked.

## 1. Review and pin the candidate

- [ ] Review and approve an exact, full, lowercase 40-character commit SHA from PR #263
  (`codex/clientops-sprint1-reconciled`, stacked on `codex/uat-sales-release2`). Confirm the
  selected SHA is that PR's current head with green CI; do not treat a mutable branch name or
  the separately deployed `codex/clientops-sprint1-n2` alias as approval.
- [ ] Prepare a clean source checkout of that commit without local `.env` files or test
  artifacts. Verify the frozen install, type and runtime checks, lint, source-only Vite build,
  bundle budget, and no-skip focused N2/N3/N4 tests against disposable PostgreSQL 17 + pgvector.
- [ ] Confirm the Vercel team, isolated project `prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ`, and
  `clientops-uat-20260930.vercel.app` alias. Record the current alias target and an approved,
  schema-compatible rollback target. The isolated project uses its own Vercel `production`
  target for native cutover; this is **not** the customer production project.
- [ ] Confirm the app and Auth point to the independently approved Neon `clientops_uat`
  database, branch, endpoint, and issuer. Use redacted identifiers, not connection strings.
  Confirm migrations through `064` in the ledger and run `bun run clientops:verify-schema`
  with read-only access to the verified UAT database. If `064` is missing or the contract
  fails, stop and obtain separate database-owner approval. The deploy must not migrate or seed.
- [ ] Keep the customer production build hold, N2/N3 permissions, and native cutover
  unchanged. Do not enable the skipped GitHub sync as a workaround. Keep legacy n8n, native
  schedules, outbound messages, paid providers, and accounting integrations inactive.

## 2. Pass the reviewed SHA at runtime

**Future operator example — only after deployment approval.** Set `REVIEWED_SHA` from the
approval record (not from the current shell's `HEAD`), and set `UAT_TEAM_SLUG` to the verified
team slug. Use the approved Vercel CLI version and existing authorized session.

```bash
set -euo pipefail
[[ "${REVIEWED_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || { echo "Missing or invalid reviewed SHA"; exit 1; }
[[ "$(git rev-parse --verify HEAD)" == "$REVIEWED_SHA" ]] || { echo "Checkout mismatch"; exit 1; }
[[ -z "$(git status --porcelain --untracked-files=all)" ]] || { echo "Checkout is not clean"; exit 1; }
: "${UAT_TEAM_SLUG:?Set the verified isolated UAT team slug}"

vercel deploy --prod --skip-domain \
  --project prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ --scope "$UAT_TEAM_SLUG" \
  --build-env CLIENTOPS_SEED_ON_DEPLOY=0 \
  --build-env CLIENTOPS_OPS_SCHEDULE=false \
  --env "GITHUB_SHA=$REVIEWED_SHA" \
  --env CLIENTOPS_SEED_ON_DEPLOY=0 \
  --env CLIENTOPS_OPS_SCHEDULE=false \
  --env CLIENTOPS_SALES_CALL_LOG=false
```

Use the isolated project's reviewed build command from `vercel.json`
(`bunx vite build && node scripts/vercel-build.mjs`), **not** the package build wrapper.
`--env` supplies the SHA to the **runtime**; `--build-env`, `.vercel` metadata, or exporting
`GITHUB_SHA` in the operator's shell alone does not. `/api/build` reads
`VERCEL_GIT_COMMIT_SHA` first and falls back to `GITHUB_SHA` only when the first is absent.
If Vercel supplies a different or malformed value, stop; do not stamp the reviewed SHA
onto an existing or unverified deployment. Record the new deployment ID and origin from Vercel.
`--skip-domain` keeps the stable alias out of this step; confirm it did not move.

## 3. Verify the candidate, then the stable alias

- [ ] Confirm that the returned deployment belongs to the isolated project, is ready, and has
  no registered cron. Check `/api/build` on its exact deployment origin before considering
  an alias move. Use existing authorized deployment access if protected; do not weaken it.
- [ ] Require HTTP 200 and JSON `commitSha` exactly equal to `REVIEWED_SHA`. `null`, a different
  SHA, a redirect, an inaccessible endpoint, or missing evidence is a **stop**. Use a
  cache-busting request. Example for an accessible, verified origin (Bash, `curl`, and `jq`):

  ```bash
  verify_uat_sha() {
    local response status
    [[ "${REVIEWED_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || return 1
    response=$(curl -q --silent --show-error --max-time 15 --proto '=https' \
      --header 'Cache-Control: no-cache' --write-out $'\n%{http_code}' \
      "${1%/}/api/build?verify=$(date +%s)-$RANDOM") || return 1
    status=${response##*$'\n'}
    [[ "$status" == 200 ]] || { printf 'Unexpected HTTP status: %s\n' "$status" >&2; return 1; }
    jq -es --arg sha "$REVIEWED_SHA" \
      'length == 1 and (.[0].commitSha == $sha)' <<< "${response%$'\n'*}" >/dev/null
  }
  verify_uat_sha "$UAT_DEPLOYMENT_ORIGIN"
  ```

- [ ] For a **separately approved owner-only test window**, prepare an isolated deployment of
  the same reviewed SHA with `CLIENTOPS_SALES_CALL_LOG=true` at runtime. Preserve the
  existing approved Sales Action Centre, native cutover, and OAuth consent/binding; do not
  grant new access to make the test pass. Repeat the deployment and SHA checks on this
  deployment ID. Only after explicit alias approval, point the isolated alias at that
  verified deployment and run `verify_uat_sha 'https://clientops-uat-20260930.vercel.app'`.
  Check the actual alias target ID as well as the SHA; flag-off and flag-on deployments use
  the same commit. The scheduler endpoint must be unavailable (HTTP 404).
  Signed reviews and Grok OAuth use that canonical alias, not the deployment URL.

## 4. Sign off or stop

- [ ] Use a dedicated Sales owner and a separate unentitled session. Check that the
  Action Centre and Daily Guide agree on the top three, including overdue and stale
  work, expiring issued quotations in their original currency, and the 60-day renewal
  boundary. Confirm the header's **Log call**, **My projects**, and **Refresh** actions.
- [ ] Follow the [owner walkthrough](sales-call-follow-up-uat.md#owner-walkthrough). Confirm
  preparation records only a pending review, not a call, task, or business receipt. Browser confirmation creates one call and one dated, owned
  task; replay returns the same receipt without duplicates; `get_call_receipt` verifies it;
  refresh shows the task. Use only disposable records. Check scope denial, revoked consent,
  unrelated engagement clocks, and dated campaign handoff deduplication. Use an existing
  campaign operator with `campaigns.manage` and `tasks.create` for the handoff; its recipient
  must be the approved Sales pilot owner.
- [ ] Confirm the reviewed N2 Finance and N3 routing regressions are green and no existing
  commercial record, receipt, or approval was changed by the walkthrough. Recheck the
  alias SHA at the end. Record expected and served SHA, deployment ID, test time, role,
  stage, counts, task due date, receipt suffix, and pass/fail. Do not record tokens,
  complete review URLs, or client evidence.
- [ ] On failure, stop new confirmations and record the blocker. Under separate rollback
  approval, return only the isolated alias to the recorded compatible deployment with N4
  off. Keep the call migrations, receipts, and native cutover intact; never replay or delete
  commercial records to make UAT pass. Hosted sign-off is not production approval.
