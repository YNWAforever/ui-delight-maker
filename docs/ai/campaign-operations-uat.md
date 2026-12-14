# Campaign operations in private Sasha chat

Use the original ClientOps UAT Sales OAuth connection. An active pilot grant and current campaign permissions are required. Personal tokens and the callback-only connector cannot access these operator tools.

## Select the work

Call `whoami`, then `get_campaign_operations` with a campaign name and, for a webinar, a session title or local date. If the search returns choices, ask the salesperson to choose. Pass the selected campaign and session IDs together. Show the time zone, report version, audience counts, exclusions, copy and next step. An outbound campaign has no attendance step.

## Email and WhatsApp

- Before a webinar, prepare an invitation for eligible non-registrants and separate logistics for registrants. For standalone outreach use the outreach purpose. After final attendance, separate attendee thanks and approved recording offers for confirmed no-shows. No recording is assumed.
- The audience check applies suppression, purpose-specific permission, preferred channels, unresolved identities and duplicate contact checks. Counts are per purpose. No provider evidence means delivery is unknown.
- If the message review feature is enabled, use `prepare_campaign_messages` once per purpose. Provide one email subject, body, WhatsApp message, call to action and proposed timing. In the signed-in browser review the draft and choose **Save message drafts** or **Cancel**. A change to attendance, eligibility or the report blocks an older preview. Reopening a saved review returns the original receipt. `list_campaign_messages` reads up to five confirmed versions for that campaign and session.
- No tool sends or schedules messages. Replace placeholders, check the actual links, confirm consent and run a fresh suppression check before the team exports or delivers through its existing tools.

## Webinar reports

The signed-in workspace accepts CSV uploads or pasted CSV. Do not send a roster through chat. Use one report mode at a time. The pilot page limits the whole form to 3 MiB. Use the existing imports page for larger supported files.

```csv
registrant_id,email,contact_name,status,source_at,consultation
demo-001,person@example.invalid,Example Person,registered,2026-12-12T10:00:00+08:00,yes
```

Registration supports registered and cancelled. Attendance supports attended, no_show and unknown. Use a stable ID for new participants and a timestamp with a time zone. Use yes only for explicit consultation requests. A blank consultation field preserves the earlier value. Use unknown for unresolved attendance.

Preview first. Correct invalid or ambiguous rows and review the counts. **Apply** commits only the bound report for that salesperson, session and mode. Large reports run in batches. Continue until the result reports completion and recheck any conflicts. Finalize only after the session ends and the complete attendance file is verified. Report changes reopen attendance for review. Use the existing campaign page for corrections.

## Follow-up

Report active registrations, cancellations, registered attendees, walk-ins and unresolved matches separately. Suppress no-shows and post-event messages while a report is pending or disputed. Use only the returned consultation codes for a personal follow-up. Ask which person and due date the salesperson wants before using the existing separate callback confirmation workflow. Do not create tasks or leads from attendance alone.

## UAT rollout

Enable `CLIENTOPS_CAMPAIGN_OPERATIONS=true` with the existing Sales pilot, native checks and individual campaign grants. No extra schema is required for the reports workspace. The optional custom message reviews require migration 047 and `CLIENTOPS_CAMPAIGN_MESSAGE_REVIEWS=true`. The signed-in review lasts an hour. The server stores only encrypted pending copy, removes it on save or cancellation and records the confirmed content in the existing outreach draft store. Disable the flags to withdraw the new tools. Keep paid explanations, sends and scheduling off.
