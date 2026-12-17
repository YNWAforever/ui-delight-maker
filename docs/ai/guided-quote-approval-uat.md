# Guided quotation approval submission on UAT

Use this flow on isolated UAT with the original read-only Sales OAuth connection. Sasha can prepare a short-lived review for one owned quotation. The signed-in salesperson submits in their browser. The assigned UAT manager signs in separately to decide on `/api/guided-quote-approval?id=<approval>`.

## Activation and rollback

The pilot uses the already-installed migration 059 in `clientops_uat`. This phase uses the existing schema. Enable `CLIENTOPS_GUIDED_APPROVAL_SUBMISSION=true` on isolated UAT alongside the existing guided decision and lead-reader settings, with the configured manager reviewer and valid signer. Keep `CLIENTOPS_OPS_SIMULATE=true`, `CLIENTOPS_OPS_EXPLAIN=false`, and paid calls off.

Disable `CLIENTOPS_GUIDED_APPROVAL_SUBMISSION` to roll back. New submission-review preparation and links stop, `get_quotation_approval_status` is hidden, and `prepare_quotation_draft` returns to its campaign input and wording. The existing deals briefing, renewal progress and confirmed browser receipt remain available under their existing permissions and flags. Keep the guided decision settings enabled for separate manager decisions. Report a historical submission receipt only when the stored confirmed review verifies it.

## Discovery, preparation and verification

1. Use `get_daily_sales_briefing` with `view: "deals"` or `list_my_renewal_drafts` to find the exact owned quotation number. A returned briefing `reference` remains useful to follow the owner's quotation family across routing, review, revision and decision stages. An ordinary briefing creates no review.
2. For an eligible current draft, call `prepare_quotation_draft` with only `{ "approval_quote_number": "Q..." }`. This creates one private review valid for up to 30 minutes and limited by quotation validity. Show the exact returned `approval_review_url` as **Review and submit for approval** and repeat the total, validity, reviewer and internal pricing exception reason from `approval_summary` privately. The salesperson opens `/api/guided-quote-submission?id=<review UUID>` and submits in their signed-in browser.
3. After Sales reports a browser submission or a manager decision, call `get_quotation_approval_status` with only `{ "quote_number": "Q..." }`, using the exact owned quotation number. This read-only lookup uses the existing OAuth read scope and returns the current stage and matching evidence. Treat the report from Sales as the reason to check. Report the outcome from matching saved fields and use the returned IDs and URLs exactly. If the record or evidence cannot be matched, report the claim as unverified.
4. Report **Pending manager approval** only when the lookup returns `pending_manager` with matching `approval_id` and `approval_request_receipt`, the assigned UAT manager in `reviewer_name`, and the returned `manager_url`. Show the exact link as **Manager review** for the manager's separate sign-in. For a later stage, report the verified stage and retain the original submission receipt if returned.
5. Report a manager decision with its separate `decision_receipt`. Use **Approved internally** for `approved_internally`. Check official PDF and issuance progress separately. Use **Changes requested** for `changes_requested` and share only the returned `reviewer_notes` with the owner. Recheck the deals briefing or renewal progress for the current PDF or revise action.
6. Treat an error or timeout as unverified. Withhold claims that the attempted save succeeded or failed until there is matching persisted evidence. Recheck using the exact read and use a fresh canonical browser receipt GET when reconciling a possible lost response. Browser submission and manager decisions remain human actions.

## Reconciling browser outcomes

The pending review and confirmed receipt show a visible **Review link ID**. Use that ID to correlate the browser response with the server's `[guided-approval]` structured event. Each handled request records `method`, `httpStatus`, `outcome` and the verified persisted `state` when available. It includes `reviewId` after validation and the verified `quoteNumber`, `approvalId` and `receiptId` where applicable.

A confirmed POST logs HTTP 303 and the persisted identifiers that the canonical receipt GET should render and log at HTTP 200. A pending GET carries no approval or submission receipt. An internal error after validated POST proof can carry the review ID with an unknown state and no confirmed receipt identifiers. Use the receipt GET and exact status lookup to establish the outcome. Keep pricing, exception reasons, CSRF proofs, session identifiers and customer contact data out of diagnostic evidence.
