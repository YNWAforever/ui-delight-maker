# FIMMICK ClientOps · Audit checks and implementation handoff

26 December 2026  |  YNWAforever/ui-delight-maker

- Main commit f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db
- Draft PR #261 bcf3c4a4116e17e4c18542f82ec9097f796b2a7d
- Stacked PR #262 1e66082383bc5163bbdca308847048e293f10c20

## Contents

- Roadmap.csv translates the 14 work items into a proposed delivery backlog. Estimates are engineering days. The accountable roles, dependencies, fixtures and thresholds are recommendations.
- UAT.md covers synthetic cross-role acceptance. It contains no credentials or live test links.
- ClientOps_checks.mjs runs 14 synthetic checks against the current checkout’s pure modules. Use Bun 1.3.14 or the approved team version from the trusted repository root. Run `bun /path/to/ClientOps_checks.mjs` to print observations. Add `--assert` to exit nonzero if the proposed expectations are not met. This is an exploratory harness. Update its input and output adapters when moving aggregation or ranking into SQL. Do not add it to mandatory CI unchanged.
- finance-readiness.test.ts is a proposed Vitest regression file. On an isolated development branch place it in src/server/native-ops/__tests__ and run `bunx vitest run src/server/native-ops/__tests__/finance-readiness.test.ts` after the frozen install. The proposed assertions should fail before remediation. Keep repository integration tests as a separate gate.
- observations contains outputs for the two revisions. Each handoff file follows the case order in the test. A failedReadChecks entry is the title of the read-side check that rejected the plan.

## Results and limits

The 14 observations differ from the proposed targets in seven cases on main and four on PR #262. The latter are a missing active invoice date, two mixed-currency calculations and priority ties preserving newest-first input. A matching result for an undated task means the current Today filter excludes it. Fix the upstream creation path by making eligible handoffs dated.

The five overlapping handoff cases compare the actual lock helper with the pure billingChecks export. Main matched both expectations in one of five. PR #262 matched three of five. Its cancelled-history plan and missing-date plan still disagree. These are proposed regression expectations, not failures reported by the repository’s current CI. The 14 and five sets overlap and should not be added.

GitHub Actions supplied full-stack evidence. Local verification used connector-fetched TypeScript modules, a minimal alias map and Bun. For the five cases, the unchanged billingChecks function and types were isolated from the server module and Vitest imports changed to bun:test. The full module, browser, remote database and proposed Vitest file in the installed repository were not run here. A separate 53-test subset from seven existing files passed with the same import adaptation and a parent-directory permission warning. Local checks did not make service calls.

## Evidence

- [Main database job](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51113529021/job/157839917981)
- [PR #262 database job](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51826368471/job/160224779645)
- [UAT workflow steps](https://github.com/YNWAforever/ui-delight-maker/actions/runs/51113529157)
- [Current handoff review](https://github.com/YNWAforever/ui-delight-maker/pull/262#discussion_r5056446946)

No code, CI, cloud configuration or customer data was changed by this audit.
