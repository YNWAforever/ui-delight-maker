# Guided quotation approval submission on UAT

Use this flow only on the isolated UAT environment with the original read-only Sales OAuth connection. It lets Sasha prepare a short-lived review for one selected quotation draft; only the signed-in salesperson can submit it in their browser. Sasha never submits, approves, rejects, issues or sends.

## Activation and migration gate

Apply additive migration 059 only to `clientops_uat`, through its migration ledger and after explicit approval. Never apply it to customer production. Enable `CLIENTOPS_GUIDED_APPROVAL_SUBMISSION=true` on the isolated UAT project alongside the existing guided decision and lead-reader settings. Keep `CLIENTOPS_OPS_SIMULATE=true`, `CLIENTOPS_OPS_EXPLAIN=false`, paid calls off and production unchanged.

Disable `CLIENTOPS_GUIDED_APPROVAL_SUBMISSION` to roll back. New preparation and review links stop, and the tool descriptions and `prepare_quotation_draft` campaign input schema return to their original wording and shape. Existing pending or decided briefing and renewal readers remain available even before migration 059 is applied; once 059 exists, approval records, receipts, confirmed history and manager decisions remain readable with the write flag off. Migration 059 protects completed guided approval receipts from later update or deletion. Pre-6B approvals without a confirmed guided review never show a fabricated submission receipt.

## Read-only boundary

No new MCP tool, write scope or permission is added. Sasha uses the existing `prepare_quotation_draft` tool with a strict alternate input `{ "approval_quote_number": "Q..." }` for one exact owned current quotation, never mixed with campaign quotation fields. The command creates one private review that expires after 30 minutes and never after quotation validity. The manager remains a separate person who decides on the existing `/api/guided-quote-approval?id=<approval>` page.

`get_daily_sales_briefing` is a read-only transaction. An ordinary briefing creates no review. Only the requested `view: "deals"` over the original pinned Sales OAuth connection (`leadReader`) attaches prepared review fields, and normal briefings stay free of pricing and internal reasons. The signed-in salesperson submits the exact returned `approval_review_url`, `/api/guided-quote-submission?id=<review UUID>`, in their own browser.

## Showing a review and checking submission

1. For an eligible guided draft, call `prepare_quotation_draft` with only `approval_quote_number`. Show the exact returned `approval_review_url` as **Review and submit for approval**. Repeat the exact quotation total, validity, reviewer and any pricing exception reason from `approval_summary`, and explain that only the signed-in salesperson can submit it.
2. After the salesperson submits, recheck the deals briefing or `list_my_renewal_drafts`. A returned briefing `reference` stays valid for the owner as the quotation family moves through routing, review, revision and decision stages. Require pending status together with the matching `approval_request_receipt`, `approval_id`, `reviewer_name` and `manager_url` before saying it was submitted. Never predict success after a timeout.
3. Never open the link, submit it, decide approval or describe approval as issuance or sending. A manager approval reads **Approved internally** with its decision receipt and PDF next step and is still unissued and unsent. A rejection reads **Changes requested** with the shared `reviewer_notes` and revise action. Submission evidence stays readable after the manager decision.
