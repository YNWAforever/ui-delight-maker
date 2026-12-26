# FIMMICK ClientOps · Engineering handover

26 December 2026 · Repository audit, delivery backlog and synthetic verification

**Start with [CODEX_START.md](CODEX_START.md).** The first implementation task is to make Accounting sign-off and Sales handoff agree on the same job. Work on an isolated branch based on the current #262 implementation, keeping the handover branch for reference.

## What to read

| File | Use |
| --- | --- |
| [Audit and roadmap](FIMMICK_ClientOps_Audit_and_Roadmap.md) · [PDF](FIMMICK_ClientOps_Audit_and_Roadmap.pdf) | Findings, source links, team workflows, sequencing and estimates |
| [Delivery backlog](verification/Roadmap.csv) | 14 proposed work items across Now, Next and Later |
| [UAT walkthrough](verification/UAT.md) | Four independent commercial roles and synthetic regression checks |
| [Verification notes](verification/README.md) | Local test procedure, assumptions and limitations |
| [Original verification kit](FIMMICK_ClientOps_Verification_Kit.zip) | Executable check script, proposed Vitest file, backlog, walkthrough and observations |
| [Recorded observations](verification/observations/) | Synthetic main and PR #262 results |
| [File checksums](SHA256SUMS.txt) | SHA-256 digest of every handover file except the checksum list |

The ZIP preserves the original filenames. The two unpacked code samples have an extra `.txt` extension to keep them out of test discovery and lint. Copy a sample into the appropriate isolated test location and remove its final `.txt` there. Keep this folder unchanged as baseline evidence.

## Source boundaries

| Revision | Commit | Use |
| --- | --- | --- |
| [Audited main](https://github.com/YNWAforever/ui-delight-maker/commit/f53a206e3e6d2bdd304c218c0ef7a39cdf6e08db) | `f53a206e3e6d` | Audit baseline and parent of the handover branch |
| [PR #261](https://github.com/YNWAforever/ui-delight-maker/pull/261) | `bcf3c4a4116e` | Sales project view and assigned manager queue |
| [PR #262](https://github.com/YNWAforever/ui-delight-maker/pull/262) | `1e66082383bc` | Includes #261 and adds read-only Sales handoff and billing fixes |

At handover, #262 was one commit ahead of #261. Check the latest refs before implementation. Do not duplicate the stacked changes or use this documentation commit as the application baseline.

## First decision

The [open handoff review](https://github.com/YNWAforever/ui-delight-maker/pull/262#discussion_r5056446946) describes a disagreement on cancelled portions. The additional date case shows the reverse problem. A complete active schedule with cancelled history should pass. An active portion missing its invoice date should block both workflows. The original CI suite and the additional acceptance fixtures measure different things.

The hosted walkthrough remains pending. A green workflow with skipped deploy steps does not establish which commit is running. No production action is part of this handover.
