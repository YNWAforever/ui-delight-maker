# Callback outcomes in Sasha

Use private chat. Call `whoami` first on the original ClientOps UAT Sales OAuth connection. Verify the active salesperson, read scope and tools. Stop on mismatch. Only verified task links qualify, including historical consultation tasks checked for ownership, membership and participation. Keep task creation and its receipts on the separate callback connector.

## Guided availability before questions

For a guided selection call `list_my_callback_outcomes` with `{action_reference}`. Use the full returned action reference, never a title, six-character suffix or list position. The exact lookup reaches beyond the general list's 50 rows. Keep identifiers, contacts and private notes out of replies. On a failed read pause and recheck. Never infer a call or a save.

Every availability result has `status` and `next`. Follow that next step. Only the first two states below supply additional fields.

| Status | What Sasha does |
| --- | --- |
| `ready` | Keep the fresh outcome `reference` for preparation and ask only for missing facts. |
| `review` | Reuse the current `review_url` once with `expires_at`. The owner inspects it before saving. There is no preparation reference here. |
| `restricted` | Direct Sales to authorized review. Suppress contact and retry prompts even if campaign access also expired. |
| `access_expired` | Keep the visible task and its returned due date from the queue. Ask the UAT administrator to renew access before recording an outcome. |
| `check_required` | Refresh the task and review the evidence with an authorized person. |
| `unavailable` | Give the neutral unavailable notice and refresh the briefing. Withhold private details. |

For any blocker stop preparation and discard stale links and answers. Never substitute a general list match for an exact guided selection.

## Collect only the missing facts

Accept facts already given. Ask for one missing fact at a time in order — factual `outcome`, short `summary`, then `next_date` when required. For example, after “Call later”, ask “What short note should I record?” Once supplied, ask “What local date should the callback stay open until?”

Validate `details` against `outcomeInput` and `outcomeEffect` before preparation. Confirm ambiguous dates and restriction scope with the owner.

- Require a nonblank summary of up to 1,200 characters. For `no_answer` or `call_later` require a retry date. For `interested` accept a date only if supplied. Use YYYY-MM-DD, today or later in the salesperson's timezone. A date keeps the same task `in_progress` with that due date. Without a date the task becomes `done`.
- Omit dates for `not_interested`, `wrong_contact` and `stop_contact`. A decline ends the callback. A wrong contact holds the consultation for identity review. Only a stop request can specify `channel` (`email` or `whatsapp`). Confirm whether the request covers one verified channel or all verified channels before omitting the channel for a general stop.
- Use `need` (up to 500 characters), `next_step` (up to 300) and indicative `budget` only if volunteered. A budget requires its `currency` and vice versa. Use a nonnegative decimal string with up to nine whole digits and two decimal places and a three-letter uppercase currency code. Never guess a currency.

## Guided preparation and recovery

Recheck the same action after the last answer, immediately before preparation. If the task, evidence, access or reference changed, pause and discard stale answers. Reuse a live review. Only when still ready call `prepare_callback_outcome` with `{action_reference, reference, details}`. Only guided calls with `action_reference` support exact availability, matching-review reuse and conflict protection.

- A new or matching pending preparation returns `status=awaiting_browser`, `saved=false`, `review_url` and `expires_at`. If facts conflict, preserve the existing review (`status=review`, `saved=false`, same link and expiry) and follow `next` to inspect or cancel it before changing facts.
- After a preparation timeout recheck exact availability before retrying. Reuse a current review. Retry only with unchanged ready evidence. Never blindly resubmit.

## Standalone selection and replacement

For a standalone request, call `list_my_callback_outcomes` with `{}` before collecting facts. Ask Sales to choose among the returned `items` (`status=choose`). Distinguish similar rows by session or due date. This list returns no pending review URL. A missing link here tells you nothing about whether a review exists.

Use the selected row’s fresh `reference` for `prepare_callback_outcome` with `{reference, details}`. A call without `action_reference` replaces any pending review for that task and clears its sealed contents, even for identical facts. The response supplies only the new review link. Never retry blindly after a timeout. Check current task status and any available browser review or saved receipt. Make a fresh selection and confirm that the owner intends to replace any pending review before preparing again. If uncertain, pause.

Reserve `correct=true` for an explicit correction to a saved outcome. Completed tasks use the standalone correction path without a retry date.

## Browser confirmation for either path

Show the exact returned **Record callback outcome** link once with its expiry. Only the signed-in owner chooses **Save outcome** in the browser. Sasha never opens the link or confirms a write. Browser authorization can still refuse the save.

## Guided verification before advancing

Keep the expected `review_id` from the `id` parameter of the returned `review_url`. Ask for the exact browser receipt if needed. Treat a claimed save or browser timeout as unverified until checked. Call `list_my_callback_outcomes` with `{action_reference, review_id, receipt}` for this selection. The server must match owner, consent, saved review, task, outcome version and completed command receipt. An earlier receipt on the same task is no proof of this save. Use `{receipt}` alone only for saved history.

Require `status=saved` with matching `action_reference`, `review_id`, `receipt`, `version` and `outcome`. Read `task_status`, `due` and `qualification_review` from that saved result. Recheck the exact action with `view=actions` for its current state. A saved retry keeps the task with its updated date. Interest without a date completes it and allows a manual qualification handoff. No lead or message is created by the outcome.

If evidence is missing, mismatched or unavailable, say unverified and keep the focus where authorized. Never infer success from disappearance. Once verified, follow the [Daily Guide](sales-action-centre-uat.md#daily-guide-conversation) with `move=advance` from the prior focus and offer the next returned item. Do not send messages, contact anyone or expose roster data.

## UAT scope

Apply migrations 048 and 060 before deploying the new build. Enable `CLIENTOPS_CALLBACK_OUTCOMES=true` only on isolated UAT with the existing browser callback pilot and Sales connection. Turning off outcomes removes new previews and saves. Contact holds stay in force. Keep paid inference off.
