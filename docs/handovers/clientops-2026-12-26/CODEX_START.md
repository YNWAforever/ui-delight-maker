# Codex implementation brief · Sprint 1

Start implementation in `YNWAforever/ui-delight-maker` (FIMMICK ClientOps). Complete the first independently testable change before expanding scope. Use the repository’s existing TanStack Start, Bun, Neon and governed-command conventions.

## 1. Select the correct source

1. Read the repository instructions and check branch, status, available refs and uncommitted work. Read this folder's README, the audit sections 10, 16 and 17, and verification/Roadmap.csv, verification/README.md and verification/UAT.md.
2. Inspect #261 and #262 and compare their current heads with the baseline in README. The reviewed #262 head was `1e66082383bc5163bbdca308847048e293f10c20` on `codex/uat-sales-release2`. It already includes #261. Use the latest applicable implementation or its merged successor. If it moved, report the relevant delta and reproduce before changing anything.
3. Use a separate local implementation branch or clean worktree. Preserve unrelated edits, the documentation branch and both original PR branches. If the handover branch is separate, use `git show origin/codex/clientops-handover-2026-12-26:docs/handovers/clientops-2026-12-26/CODEX_START.md` and the same prefix for the other files. Fetch missing refs read-only. Do not merge the documentation branch into the code.
4. Record the baseline SHA and inspect the served-build checks, schema manifest and current CI evidence as the local portion of N1. Treat unavailable hosted proof as pending. Continue independent local work.

## 2. First change · N2 billing consistency

Use a failing test first. Bring the proposed [finance regression cases](verification/finance-readiness.test.ts.txt) into the actual Vitest suite under `src/server/native-ops/__tests__/`, or extend equivalent existing tests without duplicating them. Adapt fixture types to the checked-out code. Use the production functions directly. Inspect the [recorded candidate results](verification/observations/handoff-262.json).

| Synthetic HKD 100 sheet with owner, instructions and PO | Expected for both Accounting and Sales |
| --- | --- |
| Dated HKD 100 active | Ready |
| Dated HKD 100 active plus HKD 40 cancelled | Ready. Retain the cancellation history |
| Dated HKD 60 active plus HKD 40 cancelled | Block for short allocation |
| USD 100 active | Block for currency mismatch |
| Active HKD 100 without an invoice date | Block for missing date |

Inspect the existing logic in these files before editing. Follow renamed or extracted modules on the current branch.

- `src/lib/quote-to-cash.ts` and `src/server/repositories/job-sheets.ts`
- `src/server/native-ops/handoff.server.ts` and `src/server/native-ops/sales-project-commercial.server.ts`
- `src/server/commands/sales-quote.server.ts`, `src/server/commands/quotation-handoff.server.ts` and `src/server-functions/job-sheets.ts`
- `src/routes/job-sheets.$id.tsx` and the existing Sales project components

Consolidate the billing rules in a shared typed evaluator. Use the same active portions, money rounding, currency and date rules across write and read paths. Require at least one positive eligible portion on a billable job. Represent blockers and commercial stages with stable codes instead of matching translated UI titles or array positions. Keep separate checks for authorization, accepted snapshot, active owner, instructions and PO or documented exception. Preserve historical locked records, receipts, exact quote versions and existing stale-save protection. Do not silently rewrite history or create an alternative acceptance path.

Prove the actual repository acceptance, Sales projection and UI agree. Add a concurrency test for stale acceptance versus plan edits on an isolated database if available. If new command versioning or a schema change is needed, document it separately and keep this first patch independently reviewable.

## 3. Verify and deliver

- Use the frozen lockfile. Run focused Vitest coverage for the new cases, quote-to-cash, job-sheet handoff, Sales projection and relevant UI. Record failing-before and passing-after results.
- Run `bun run typecheck`, `bun run typecheck:runtime`, `bun run lint`, `bunx vite build`, `bun run performance:bundles` and `git diff --check`.
- Use only verified disposable local PostgreSQL 17 with pgvector for database tests. Follow `.github/workflows/database-contract.yml` for serial execution and no-skip verification. Report any missing dependency, blocked check or skipped test explicitly. Use the 14 exploratory checks as a diagnostic, keeping unrelated forecast and ranking gaps visible.
- Keep this first task local. No push, PR edits, merge, deployment, remote database writes, live migration, seed, feature activation, paid calls, messages or accounting operations. The full build wrapper runs database operations. Use the source-only Vite build.
- Return the source SHA, changed files, concise diff summary, five-case results before and after, checks run, remaining risks and a draft PR description. Leave hosted four-role UAT pending until independently verified.

## After this change

Track N1 release evidence and N3 approval routing separately. The first adoption feature is N4, an extension of the existing Sales Action Centre and Grok Daily Guide for overdue promises, expiring quotes and inclusive 0–60 day renewals. Reuse owner confirmation for a call and next task. Do not start another inbox or enable customer-facing automation in this patch.
