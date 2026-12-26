# N4 isolated UAT release checklist

**Owner-only UAT window completed and closed.** Isolated UAT was updated under separate
approval. Customer production was not deployed, merged, or given new workflows. Hosted
sign-off remains incomplete: Daily Guide agreement, an unentitled session, Grok
`get_call_receipt`, and the remaining denial and handoff cases were not run.

The earlier hosted blocker is cleared for the restored alias. On 26 December 2026 at
18:24 HKT, `https://clientops-uat-20260930.vercel.app` resolved to flag-off deployment
`dpl_HwDSL91TpKtHW6GafRRRitcBdCcQ`, `/api/build` returned HTTP 200 with the reviewed SHA, and
`/api/native-ops/tick` returned HTTP 404. `/api/build` returns only `commitSha`; the
deployment ID was confirmed from the Vercel alias record for the same alias.

## 1. Review and pin the candidate

- [x] Review and approve an exact, full, lowercase 40-character commit SHA containing N2, N3,
  N4, and the Sales header fix. The implementation branch is `codex/clientops-sprint1-n2`.
  Reviewed SHA: `2fe3cc4ea65b777408cdc7fc086f100fbc80bebf`.
- [x] Prepare a clean source checkout of that commit without local `.env` files or test
  artifacts. Verify the frozen install, type and runtime checks, lint, source-only Vite build,
  bundle budget, and no-skip focused N2/N3/N4 tests against disposable PostgreSQL 17 + pgvector.
  The release commit passed those local gates before the isolated deploy.
- [x] Confirm the Vercel team, isolated project `prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ`, and
  `clientops-uat-20260930.vercel.app` alias. Record the current alias target and an approved,
  schema-compatible rollback target. The isolated project uses its own Vercel `production`
  target for native cutover; this is **not** the customer production project. Rollback target
  after the window: flag-off `dpl_HwDSL91TpKtHW6GafRRRitcBdCcQ`.
- [x] Confirm the app and Auth point to the independently approved Neon `clientops_uat`
  database, branch, endpoint, and issuer. Use redacted identifiers, not connection strings.
  Confirm migrations `001`–`062` in the ledger and run `bun run clientops:verify-schema`
  with read-only access to the verified UAT database. If `062` is missing or the contract
  fails, stop and obtain separate database-owner approval. The deploy must not migrate or seed.
  Migration `062` was applied only after separate database-owner approval. The later
  read-only contract check reported 62 migrations and zero mismatches.
- [x] Keep the customer production build hold, N2/N3 permissions, and native cutover
  unchanged. Do not enable the skipped GitHub sync as a workaround. Keep legacy n8n, native
  schedules, outbound messages, paid providers, and accounting integrations inactive.
  Rechecked after restoration: customer production target and build hold unchanged, and
  customer production cron count 0.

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
The isolated project already had a `VERCEL_GIT_COMMIT_SHA` value. The first candidate of this
SHA therefore served `a18aa46273b10edc9cc75dbb11188ad9d49c98e6` and was not promoted. The
verified deployments set both `VERCEL_GIT_COMMIT_SHA` and `GITHUB_SHA` to the reviewed SHA
on that deployment only. Persistent project settings were not changed.
If Vercel supplies a different or malformed value, stop; do not stamp the reviewed SHA
onto an existing or unverified deployment. Record the new deployment ID and origin from Vercel.
`--skip-domain` keeps the stable alias out of this step; confirm it did not move.

## 3. Verify the candidate, then the stable alias

- [x] Confirm that the returned deployment belongs to the isolated project, is ready, and has
  no registered cron. Check `/api/build` on its exact deployment origin before considering
  an alias move. Use existing authorized deployment access if protected; do not weaken it.
  Flag-off candidate `dpl_HwDSL91TpKtHW6GafRRRitcBdCcQ` and owner-only candidate
  `dpl_DQ12LMNjT9PMjkoJotK8MVuhaVGc` were both `READY`, on the isolated project, with cron count 0.
- [x] Require HTTP 200 and JSON `commitSha` exactly equal to `REVIEWED_SHA`. `null`, a different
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

- [x] For a **separately approved owner-only test window**, prepare an isolated deployment of
  the same reviewed SHA with `CLIENTOPS_SALES_CALL_LOG=true` at runtime. Preserve the
  existing approved Sales Action Centre, native cutover, and OAuth consent/binding; do not
  grant new access to make the test pass. Repeat the deployment and SHA checks on this
  deployment ID. Only after explicit alias approval, point the isolated alias at that
  verified deployment and run `verify_uat_sha 'https://clientops-uat-20260930.vercel.app'`.
  Check the actual alias target ID as well as the SHA; flag-off and flag-on deployments use
  the same commit. The scheduler endpoint must be unavailable (HTTP 404).
  Signed reviews and Grok OAuth use that canonical alias, not the deployment URL.
  The owner-only deployment was `dpl_DQ12LMNjT9PMjkoJotK8MVuhaVGc`. After promotion, the alias
  served the reviewed SHA and the scheduler returned HTTP 404. The signed-in Sales header
  showed **Log call**, **My projects**, and **Refresh**.

## 4. Sign off or stop

- [ ] Use a dedicated Sales owner and a separate unentitled session. Check that the
  Action Centre and Daily Guide agree on the top three, including overdue and stale
  work, expiring issued quotations in their original currency, and the 60-day renewal
  boundary. Confirm the header's **Log call**, **My projects**, and **Refresh** actions.
  The signed-in Sales owner session confirmed those header actions. Daily Guide agreement,
  the unentitled session, quotation currency, and the 60-day renewal boundary were not
  checked in this hosted window.
- [ ] Follow the [owner walkthrough](sales-call-follow-up-uat.md#owner-walkthrough). Confirm
  preparation records only a pending review, not a call, task, or business receipt. Browser confirmation creates one call and one dated, owned
  task; replay returns the same receipt without duplicates; `get_call_receipt` verifies it;
  refresh shows the task. Use only disposable records. Check scope denial, revoked consent,
  unrelated engagement clocks, and dated campaign handoff deduplication. Use an existing
  campaign operator with `campaigns.manage` and `tasks.create` for the handoff; its recipient
  must be the approved Sales pilot owner.
  The browser confirmation path passed and is recorded below. Grok `get_call_receipt`,
  scope denial, revoked consent, unrelated engagement clocks, and campaign handoff
  deduplication were not run in this hosted window.
- [ ] Confirm the reviewed N2 Finance and N3 routing regressions are green and no existing
  commercial record, receipt, or approval was changed by the walkthrough. Recheck the
  alias SHA at the end. Record expected and served SHA, deployment ID, test time, role,
  stage, counts, task due date, receipt suffix, and pass/fail. Do not record tokens,
  complete review URLs, or client evidence.
  Local N2/N3/N4 regressions were green before release. The hosted walkthrough added one
  call, one task, and one receipt, and did not change existing commercial records. Hosted
  N2/N3 re-acceptance was not repeated.
- [ ] On failure, stop new confirmations and record the blocker. Under separate rollback
  approval, return only the isolated alias to the recorded compatible deployment with N4
  off. Keep migration `062`, receipts, and native cutover intact; never replay or delete
  commercial records to make UAT pass. Hosted sign-off is not production approval.
  The walkthrough did not fail. After it, the alias was restored to flag-off
  `dpl_HwDSL91TpKtHW6GafRRRitcBdCcQ`. Migration `062` and the saved receipt were left in place.

## 5. Recorded evidence — 26 December 2026

Times are Asia/Hong_Kong unless noted. No tokens, complete review URLs, or client names
are recorded here.

| Item | Result |
|---|---|
| Reviewed SHA | `2fe3cc4ea65b777408cdc7fc086f100fbc80bebf` |
| Isolated project | `prj_jlIsv7mLYGpZR4XEV4njX05jAZYJ` |
| Alias | `clientops-uat-20260930.vercel.app` |
| Alias UID | `24f8ffa996fdc50221eeb5a6e0c32ca84895b081d878fedf00d3448fb2d979da2ef59bc68c4dc4b305cec5dece2f4bd55264b8777fc6a005e226923225ce4812` |
| Flag-off deployment | `dpl_HwDSL91TpKtHW6GafRRRitcBdCcQ` |
| Owner-only deployment | `dpl_DQ12LMNjT9PMjkoJotK8MVuhaVGc` |
| Restored deployment | `dpl_HwDSL91TpKtHW6GafRRRitcBdCcQ` |
| Restored `/api/build` | HTTP 200, exact reviewed SHA, rechecked 18:24 HKT |
| Restored scheduler | HTTP 404 |
| UAT cron count after restore | 0 |
| Customer production | Target and build hold unchanged; cron count 0 |
| Schema | Migrations `001`–`062`; read-only contract ready |

### Owner walkthrough

- Role: signed-in Sales owner. Test time: 17:43–17:46 HKT.
- Before confirmation, Top priorities were lead `F660F3` (no recorded contact for 14 days,
  overdue by 7 days, due 19 Dec 2026), then consultation callbacks `FD6D6C` and `B1447B`
  (overdue tasks, due 22 Dec 2026). Both callbacks were blocked because campaign access
  had expired.
- Preparation created one pending review only. Counts before confirmation: reviews 1,
  calls 0, tasks 587, receipts 459.
- Browser confirmation saved one connected call and one owned open task due `2026-12-29`.
  Receipt suffix: `627f2dd7`. Reloading the saved review returned the same receipt.
- Counts after confirmation: reviews 1, calls 1, tasks 588, receipts 460, pending reviews 0.
  The receipt linked the saved review, call, task, and owner.
- After refresh, Top priorities were callbacks `FD6D6C` and `B1447B`, then quotation
  `Q202600001`. The new follow-up appeared as `C5D8BE`, upcoming on `2026-12-29`, with
  last contact `2026-12-26`.
- After restoration, `/sales-actions` reported Sales actions unavailable and did not show
  **Log call**. The saved receipt and task remained.
- Result: owner browser walkthrough **pass**. Full hosted sign-off **not complete**.
