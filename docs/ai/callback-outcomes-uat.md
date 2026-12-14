# Callback outcomes in Sasha

Use the original ClientOps UAT Sales OAuth connection in private chat. First save one selected consultation callback through the existing signed-in callback review. Only newly confirmed callbacks with an explicit task link can use the outcome review.

1. Call `whoami`, then `list_my_callback_outcomes`. Ask which callback to use if there is more than one. Use the fresh reference from the selected row without showing it in chat.
2. Ask what happened, whether the same task should stay open, and on which local date. Use only the salesperson's factual summary. Include a stated need or indicative budget only when provided. A retry requires a date on or after the salesperson's current local date.
3. Call `prepare_callback_outcome` once. Show the exact HTTPS review URL under `/api/callback-outcome-review` and its expiry. Only the signed-in salesperson can select **Save outcome**. Corrections use a new review and retain history.
4. Verify the receipt with `list_my_callback_outcomes`. A saved retry keeps the original task. A saved interested outcome without a next date completes it. Report interest and offer the existing manual qualification handoff. No lead is created in this phase.

An explicit stop request pauses outreach on the verified channels covered by the request. A wrong contact holds that consultation for identity review. An ordinary decline ends the callback. Send no messages, take no external actions and never expose roster information.

Apply migration 048 before deploying the new build. Enable `CLIENTOPS_CALLBACK_OUTCOMES=true` only on the isolated UAT deployment with the existing browser callback pilot and Sales connection. Turning off outcomes removes new previews and saves. Contact holds stay in force. Keep paid inference off.
