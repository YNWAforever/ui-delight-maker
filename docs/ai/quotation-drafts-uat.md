# Private quotation drafts on UAT

Use the original Sales OAuth connector in private Sasha chat. This UAT workflow links the quotation to a saved campaign brief. It leaves active leads, issued quotes and job sheets unchanged.

## Sales

1. Run `whoami`, `list_my_campaign_briefs` and `list_my_quotation_drafts`. Select one current campaign receipt and check for an existing quote or manager decision. The campaign receipt is different from the source lead receipt.
2. Check `get_sales_catalog` for an active business unit and a matching service and currency. Confirm quantities, prices, discounts, payment terms, rights, exclusions and validity with Sales. Every unlisted rate or discount needs a manager-visible reason. A budget marked to confirm is never used as a rate.
3. Request `prepare_quotation_draft`. Open **Review quotation** in the matching Sales browser. Check the scope, assumptions, standard prices, net amounts and total. The one-hour review can be cancelled. A new preview replaces an earlier pending one for the same brief.
4. Choose **Save and request approval** or **Save draft only**. An assigned draft can also be submitted from the saved review within the original hour. Return to a saved link to check the receipt. Refresh and repeated submissions reuse it.
5. For a pending request, give the **Manager review** link to the assigned human for separate sign-in. No email or external notification is sent. Track the decision with `list_my_quotation_drafts`. A rejection permits a fresh proposal with a new review. Neither an approval nor its receipt triggers issuance or delivery.

## Manager

Sign in separately to UAT and open the exact manager link. Confirm the customer, scope, quoted quantities, pricing exceptions and terms. Choose **Approve draft** or **Reject draft**. A rejection needs notes for Sales. Reopening the link shows the recorded decision and its own receipt. Only the assigned manager can decide. The salesperson, Sasha and the MCP connector cannot do this.

## Isolation and rollback

Apply additive migration 045 on the approved UAT database. The private draft and review are separate from the live quotation lifecycle. The original sales session, grant, campaign and lead receipts, eligibility, pricing and browser request are checked on save. The commercial snapshot is hashed into its creation receipt. An independent manager session and an unchanged snapshot are required on decision. A final decision is idempotent and cannot be reversed by a second submission.

Enable `CLIENTOPS_QUOTATION_DRAFTS` only on the isolated sales pilot. The dedicated UAT exception for an owner without a reporting manager uses `CLIENTOPS_QUOTATION_REVIEWER`, `CLIENTOPS_QUOTATION_PILOT_BRIEF` and `CLIENTOPS_QUOTATION_SIGNER`. The last value pins the authorized provider user ID to the test manager profile. This is scoped to one campaign brief on the manager review endpoint. It does not change email verification, workspace permissions or the reporting line. No email-only identity matching is performed by this exception. Disable the quotation flag to stop reviews and new decisions while preserving records. Keep provider calls disabled.

## After a decision

The [official quotation PDF pilot](official-quotation-uat.md) adds a separate browser conversion for an unchanged, manager-approved private draft. The original approval, request and decision receipts are retained. A pending draft cannot convert.
