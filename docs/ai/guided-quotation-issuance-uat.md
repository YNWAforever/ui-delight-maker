# Guided quotation issuance on isolated UAT

Use the original private Sales connection. Ask for the exact approved quote in the deals briefing. The named salesperson checks the original terms and PDF on the returned **Review and issue quotation** page. The one-hour form confirms one test version. A replacement takes effect at issuance. Earlier acceptance sends the proposed change for change-order review.

The receipt shows the version, issue time, approval, original PDF and issuance receipts. Reopen the same link after an interrupted request. The download uses the current Sales session and owner permissions. The internal and issued PDF files have distinct links and checksums.

Sasha checks the same quotation number in the briefing. When asked for copy, call `check_job_sheet_status` with `quote_number` and `include_copy=true`. The exact text and suggested follow-up apply to the current issued version. Sales handles sending separately. Client acceptance and Accounting use their own evidence.

## Activation and rollback

Apply migration `054_guided_quotation_issuance.sql` through the ClientOps migration ledger on `clientops_uat` only. An operator records the exact quote, owner, decision and PDF receipts in `guided_quotation_issue_grants`, with the operator identity, reason and test approval marker. The grant lasts at most 168 hours. Require the existing guided approval and PDF flags, the original pinned private reader, `CLIENTOPS_GUIDED_QUOTE_ISSUANCE=true`, `CLIENTOPS_OPS_SIMULATE=true` and `CLIENTOPS_OPS_EXPLAIN=false`.

Set `revoked_at` and `revoked_by` together to withdraw an active grant. An authorized owner can still inspect an existing receipt after expiry or revocation. Disable `CLIENTOPS_GUIDED_QUOTE_ISSUANCE` to withdraw the new actions and download routes while retaining the recorded versions, files and receipts.
