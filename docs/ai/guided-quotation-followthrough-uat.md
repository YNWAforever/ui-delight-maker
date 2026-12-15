# Guided quotation follow-through on isolated UAT

Use the original private Sales OAuth connection to find a current issued quotation. Sasha returns `send_url` while the manual send is unconfirmed. The owner opens the review, confirms the exact file, channel, reported sent time and follow-up date in their signed-in browser. This records **Sent recorded by Sales**, never provider delivery.

The browser transaction creates one send claim, one existing ClientOps follow-up task and one receipt. A correction is permitted only before the first client outcome. Reopen the same link to see the existing receipt.

When a follow-up is due, Sasha returns `outcome_url`. The owner records no response, interested, changes requested, client-indicated acceptance, declined or wrong contact. No-response and interested update the same task with a new date. Terminal outcomes close it. Changes route to the existing revision flow. Client-indicated acceptance routes to the Accounting review. No Sales confirmation creates acceptance evidence or a job sheet.

Use `check_job_sheet_status` with an exact `quote_number` and `include_copy=true` only when the owner asks for copy. Show the issued email and WhatsApp text plus the neutral follow-up variants. The team attaches the file and sends through its own tools.

## Activation and rollback

Apply migration `055_guided_quotation_followthrough.sql` through the ClientOps migration ledger on `clientops_uat` only. Enable `CLIENTOPS_QUOTE_FOLLOWTHROUGH=true` on the isolated UAT deployment with the existing Sales OAuth, guided decision, guided PDF and issuance settings. Keep `CLIENTOPS_OPS_SIMULATE=true`, `CLIENTOPS_OPS_EXPLAIN=false` and provider credentials off.

Disable `CLIENTOPS_QUOTE_FOLLOWTHROUGH` to remove the two new review routes and Sasha links while retaining send records, outcome history, tasks and receipts. Do not delete customer or test history to roll back.
