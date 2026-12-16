# Consultation conversion with Sasha

Use the original ClientOps UAT Sales OAuth connection in a private chat. Verify the latest **Interested** callback receipt with `list_my_callback_outcomes`. Confirm the company name and the enquiry the salesperson wants in CRM. Never copy callback notes or budget into lead fields.

Call `prepare_consultation_conversion` with `outcome_receipt`, `company`, and `enquiry`. A matching company alone, conflicting contact details, an existing client or account, or a private lead draft requires manual reconciliation. A denied check does not identify someone else's record. A confirmed relationship already in place needs no second link.

Show the exact returned review URL on ClientOps UAT. The signed-in salesperson has one hour to review the company and contact, then select **Create active lead**, **Link existing lead**, or **Cancel**. If the source outcome or matching records change, ask for a fresh review. Linking preserves the existing lead's fields. Creation uses the reviewed enquiry and attributes the lead to its source campaign.

Check the committed receipt with `get_consultation_conversion_receipt` and share the result. Reopening the signed-in review returns the same receipt. No customer contact, task changes, paid provider calls, quote changes, or further approvals are triggered.

Apply additive migration 049 to the verified UAT database before enabling `CLIENTOPS_CONSULTATION_CONVERSION=true` on that deployment. Disabling the flag prevents new conversion reviews and saves. Existing lead relationships remain in ClientOps.
