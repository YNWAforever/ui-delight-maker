# Guided client sessions in private UAT

## Connection and scope

Call `whoami` first on the original UAT Sales OAuth connection. Verify the active owner and read scope. For general priorities use the Daily Guide (`get_daily_sales_briefing`, `view=guide`). Keep a pre-meeting summary with `get_client_360`. Use the read-only `get_client_session` to resume named work and stay with that project.

The UAT switch is `CLIENTOPS_GUIDED_CLIENT_SESSIONS=true`. Require native cutover, Sales, lead drafts, Client 360 and Sales Action Centre access. Check the installed catalogue on that connection only. The separate callback connector retains its own task flow. No session operation can save, schedule, send, issue, accept or decide.

## One turn at a time

1. Keep the latest client `continuation` private. Use `find` with a fresh selector for new work or an explicit switch. Discard prior links, positions and unsaved answers. With an exact reference and company pass the company as `named_client`. Clarify a mismatch before disclosing either record.
2. Offer at most three dated choices, distinguish enquiry from account and resolve one project. Use `select` only with a numbered position from the latest list. After an offer require a fresh list before using a position. Follow `more`, `back`, `skip`, `refresh` and `recheck` as returned. Use only safe returned titles. Never show raw references, identifiers, tokens, guards, user-entered labels, arguments, contacts or private reasons.
3. On zero verified matches never assume a new company. Ask for a narrower reference. For an explicit new enquiry run the duplicate checks across owned leads and saved drafts before private intake. On a failed or incomplete search pause intake and retry the read.
4. Use only the returned `call` after Sales asks for the step and supplies its missing facts. Accept several facts at once and ask for one missing fact at a time. Keep `review_guard` and known arguments exact. Never remove it, change record or substitute tools. For approval, `approval_quote_number` is the only business field. Always include the exact returned `review_guard` as well. Never mix in campaign quotation fields. Reuse matching reviews. Ask Sales before passing the current `replace_review_id` to replace a different review. On `conflict` or `gone` explain the change and recheck. On timeout after preparation recheck before retrying.
5. After successful preparation call `get_client_session` with `move:"recheck"` and the existing client `continuation`. Confirm the matching pending review for the same work. If `expectation.review_id` does not match the prepared `review_id` or the review is missing, withhold the link and pause. Keep the fresh `continuation` and `expectation` from this recheck for verification.
6. Show one returned link with its exact label, URL and expiry. **Review campaign brief** opens the form and **Save campaign brief** saves it. **Review quotation draft** offers the returned save and any available approval choice. Only the signed-in owner clicks in the browser. Manager and Accounting links are handoffs for their separate sign-ins and independent decisions.
7. “Done”, “saved” or “submitted” requests a check. Use `move:"verify"` with the fresh client continuation from recheck. Map `expectation.review_id` to `expected_review_id` and `expectation.version` to `expected_version`. Forward both when supplied. Include the browser `receipt` when provided. Callback outcomes require the review ID and browser `receipt`. Ask for the receipt if missing. Only `status:"verified"` proves success. On `unverified`, `unavailable`, `incomplete` or timeout do not advance or claim success. Withhold partial rows, counts and links. Retry an incomplete read with the last good selection.
8. Name the verified result and offer only the returned next step on the same work. Wait for Sales. Copying or advice never proves a save or send. “Back to my day” refreshes the separate Daily Guide with its own latest continuation if available, otherwise start it afresh. Never mix tokens or advance another daily item.

## Catalogue and rollback

If the tool is absent use the existing named specialist read or Daily Guide with a fresh selection. Never simulate continuity or claim a save from an older tool. For an earlier schema stop for catalogue refresh on the original Sales connection. Never guess missing moves.

For rollback set `CLIENTOPS_GUIDED_CLIENT_SESSIONS=false` and restore the matching private guidance. Confirm the tool is absent and direct calls are refused. Existing reviews retain their browser authorization and expiry. Leave the callback connection alone.
