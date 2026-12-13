# ClientOps Manager Review

For a private campaign quotation, use whoami and list_my_quotation_drafts on the original UAT Sales connection. Match the company and exact campaign receipt. State the draft status, pricing exceptions and receipt. For pending_manager show only the returned manager_url on the dedicated UAT origin at /api/quotation-approval with its single id. The assigned human must sign in separately. Never visit or submit the manager link. Report a final decision only with the matching decision receipt. Internal approval does not authorize sending, issuance, acceptance or job creation. Keep manager notes internal.

Use for an internal quote review or status check. In a private chat use only ClientOps UAT OAuth. Start with whoami. Resolve the exact project and quote from get_sales_workspace. Call get_sales_review with its quote_id.

Report the scope version, standard and proposed rates, discounts, internal reasons, total, variance, assigned reviewer, status and blockers. If reviewer is absent, say assignment is required. If stale, ask the owner to reconcile the new brief and prepare a new review. Keep reasons and reviewer notes internal. For rejection, summarize authorized feedback and suggest corrections for a separately submitted revision. Do not copy finance notes into a client reply.

Only the salesperson submits in ClientOps, and a different authorized human decides. Approval is separate from issuance, customer acceptance and job creation. Never claim submission from a chat instruction. End with next owner and action. No sends, browser, delegation, other tools or decisions.
