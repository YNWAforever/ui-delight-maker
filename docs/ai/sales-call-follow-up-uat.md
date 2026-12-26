# Sales call and follow-up pilot

The existing Sales Action Centre and Grok Daily Guide use the same owner-scoped ranking.
The pilot surfaces stale leads, current issued quotations approaching expiry, overdue promises,
and active renewals due in 0–60 days. Overdue renewals are labelled separately. An open dated
task takes the place of its lead, quotation, or renewal reminder where it covers that work.
Quotations already managed by the guided issuance and follow-up workflow stay in that
workflow; they do not get a second call reminder from expiry.

## Admission

Use the [isolated N4 release checklist](n4-isolated-uat-release-checklist.md) to pin and
verify the hosted build before starting this walkthrough.

- Verify through `064_lock_accepted_job_sheet_accounting_owner.sql` with the standard schema contract.
  New databases use `062_sales_call_reviews.sql`; the runner recognizes a previously recorded
  `062_sales_call_logs.sql` as its alternate, not as a second migration. Migration 063 keeps
  existing reviews and receipts while adding or retaining immutable call history and campaign-to-task links.
  Migration 064 keeps the reviewed Accounting owner immutable after acceptance, including direct SQL.
- This code remains off unless `CLIENTOPS_SALES_CALL_LOG=true`, `CLIENTOPS_SALES_ACTIONS=true`
  and the existing native cutover and isolated UAT controls permit it. Call confirmation also
  requires the designated Sales owner, its existing approved Grok connection and current consent.
  Leave the flag off outside the separately approved, owner-only hosted UAT test window.
- `CLIENTOPS_SALES_STALE_DAYS` optionally sets a calendar-day lead inactivity threshold
  (default 7, range 1–90). No provider key, workflow installer, or scheduled send is needed.

## Owner walkthrough

1. In Sales Action Centre or `get_daily_sales_briefing` with `view=guide`, check the three
   priorities and choose one. Compare title, reason, date, most recent verified contact (if any),
   and the original quotation currency. A row marked issued does not prove client delivery.
2. After a call happens, enter the factual result, happened-at time, one follow-up task and its
   due date. In Grok, `prepare_call_log` accepts the exact action reference. A deliberately
   unlinked general note does not advance any engagement clock. An owner-confirmed meaningful
   call may update only the selected owned engagement's last-contact clock; an explicit
   engagement update denial still blocks it. Preparation does not save a call or create a task.
3. Confirm the returned review once in the signed-in browser. The call, dated task and receipt
   commit together; a retry from the same review returns that receipt. In Grok, use
   `get_call_receipt` and a fresh briefing to verify, not the absence of the old card.
4. For a campaign handoff, use **Create follow-up tasks** with a due date. The pilot queues only
   matched, unrestricted, non-session attendees with an eligible Sales owner and a uniquely
   matched contact for that owner's account. Repeating the action does not create another task
   for the same attendee. Existing consultation and outbound workflows are unchanged.

Try two engagements on the same client, a backdated call, a double confirmation, revoked consent,
reassignment, an outreach hold and a failed task write. Record only stage, count, role, time and
redacted receipt evidence. No manager approval, invoice, client message or provider call is part
of this pilot.
