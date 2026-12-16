# Guided quotation manager decisions on UAT

Use this flow only for the owner-named quotation reviewer pilot. December Lab Q202600002 remains pending until its assigned UAT manager decides in their own sign-in.

## Sales

Ask Sasha what needs attention or recheck the pending quotation. When the briefing returns `manager_url`, share the **Manager review** link with the assigned manager. ClientOps sends no email or external message. The link is not an authorization token. Only the bound manager profile can open it, and Sales cannot approve or reject.

After a decision, recheck the briefing. An approved quotation is **Approved internally** and shows its decision receipt. It is still unissued. A rejection shows **Changes requested**, its receipt and the manager's shared feedback. Revise through the quotation page, then submit the new version again in the salesperson's browser.

## Manager

Open the exact link in a browser signed in separately as the assigned UAT manager. Check the scope, prices, reasons, total and version. Choose **Approve quotation** or **Reject with reason**. Rejection requires feedback. Notes are shared with the salesperson. Reopen the link to see the same recorded decision and receipt, including after the reviewer assignment is revoked. Suspending the manager, revoking the session or disabling the pilot removes access.

## Activation and rollback

The UAT deployment requires `CLIENTOPS_QUOTATION_QUOTE_PILOT=true`, `CLIENTOPS_GUIDED_QUOTE_DECISIONS=true`, `CLIENTOPS_GUIDED_QUOTE_REVIEWER=demo-manager-user`, and `CLIENTOPS_GUIDED_QUOTE_SIGNER=sha256("uat-guided-quote-v1:" + reviewer + ":" + providerUserId)`. The signer is separate from the private-quotation signer and does not bind a workspace login generally.

The manager page writes only through `decideGuidedQuote`, which verifies the approval, exact active assignment, current reviewer eligibility, owner, approval digest and version in one transaction. Existing approval rows, activity logs and `command_receipts` scope `quote.guided_decision` hold the decision. Ordinary guided approval commands and approval reassignment refuse pilot quotations. Disabling `CLIENTOPS_GUIDED_QUOTE_DECISIONS` removes the manager route and briefing manager links. History remains. Keep paid explanations off and simulation on. No MCP write permission is added.
