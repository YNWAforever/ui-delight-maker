# Callback outcomes in Sasha

Use the original ClientOps UAT Sales OAuth connection in private chat. A callback can use the outcome review only when it has a verified task link. That includes callbacks saved through the existing signed-in callback review and historical consultation tasks linked after owner, campaign member and consultation participation checks.

1. Call `whoami`, then `list_my_callback_outcomes`. Ask which callback to use if there is more than one. Use the fresh reference from the selected row without showing it in chat. When the Sales action centre shows `callback_outcome_review` with `Record callback outcome`, Sasha prepares that review first; the link appears in the action after preparation.
2. Ask what happened, whether the same task should stay open, and on which local date. Use only the salesperson's factual summary. Include a stated need or indicative budget only when provided. A retry requires a date on or after the salesperson's current local date.
3. Call `prepare_callback_outcome` once. Show the exact HTTPS review URL under `/api/callback-outcome-review` and its expiry. Only the signed-in salesperson can select **Save outcome**. Corrections use a new review and retain history.
4. Verify the receipt with `list_my_callback_outcomes`, then refresh the Sales action centre. A saved retry keeps the original task with its updated due date. A saved interested outcome without a next date completes it and removes it from My next actions. Report interest and offer the existing manual qualification handoff. No lead or message is created by saving the outcome.

An explicit stop request pauses outreach on the verified channels covered by the request. A wrong contact holds that consultation for identity review. An ordinary decline ends the callback. Send no messages, take no external actions and never expose roster information.

Apply migrations 048 and 060 before deploying the new build. Enable `CLIENTOPS_CALLBACK_OUTCOMES=true` only on the isolated UAT deployment with the existing browser callback pilot and Sales connection. Turning off outcomes removes new previews and saves. Contact holds stay in force. Keep paid inference off.
