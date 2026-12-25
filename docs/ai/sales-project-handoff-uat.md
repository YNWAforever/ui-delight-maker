# Sales project handoff on isolated UAT

The Sales project continues from private manager approval to official quotation, issuance, Accounting verification of client acceptance and a locked job sheet. The project detail reads saved evidence and links to existing pages. It does not perform those actions.

## Enablement

- `CLIENTOPS_SALES_PROJECT_HANDOFF` is off unless explicitly set to `true`. Enable it only on the separately approved, isolated ClientOps UAT deployment.
- Keep the existing private Sales, draft, consent and reviewer configuration intact. `CLIENTOPS_OFFICIAL_QUOTATIONS=true` is required for the official conversion and project extension; `CLIENTOPS_QUOTATION_HANDOFF=true` enables the Accounting review link.
- This uses the converted-private quotation flow. Do not enable the separate guided PDF, guided issuance or follow-through flags to unlock it. This slice does not record a manual send or Sales client outcome.
- Verify the candidate at `/api/build`, the independent Neon/Auth binding and the approved migration ledger before any state-changing walkthrough. No new migration, seed, external messaging or provider calls are needed for this slice. Leave paid explanations off and simulation on.

## Walkthrough

Use new disposable UAT work. Sign in separately as the Sales owner, the assigned manager, an issuer with `quotes.issue` on the exact quote and an eligible Accounting reviewer. The issuer and Sales owner may be the same only if that owner already has the capability. The Accounting verifier is independent of Sales.

1. Submit the exact private quotation, then decide from the assigned manager's session. Reopen the original project as Sales. Check that submission and manager-decision receipts are separate.
2. Follow **Review official quotation** and confirm the conversion. Reopen the project from the same link. Check one official quote, the unissued PDF and a conversion receipt. Repeating the same confirmation must not create another quote or lead.
3. Follow **Open quotation** if allowed, or have the authorized issuer open it separately. Issue the approved quote and confirm the frozen version. The legacy lifecycle status `sent` means the quote was issued here; it is not proof anyone sent or received it.
4. Give **Accounting review** to the authorized reviewer. Use only disposable client acceptance evidence against that issued version. After confirmation, Sales should see one job sheet and the client-acceptance receipt. An exact replay returns the existing job; a stale version or wrong role must not proceed.
5. In Accounting, verify the active owner, PO or documented exception, instructions, currency, amounts and invoice dates. Sign off on the job sheet independently. Refresh the project and check the final locked status. The lock is a separate event, not a second use of the client-acceptance receipt.
6. Try the project and handoff from a wrong-role or unrelated UAT account. Confirm links and private evidence do not cross the access boundary. Confirm existing pending approvals did not change and no external message was sent.

Record safe observations only: tested SHA, roles, timestamps, stage and record counts, and receipt endings. Do not record session material, full review URLs or client evidence in the shared report.

## If the project cannot proceed

- **Waiting for an authorized issuer:** do not change the reviewer or role just to proceed. Ask an authorized issuer to use the existing quotation page.
- **Quotation expired:** do not verify acceptance of the expired version; ask Sales to check the current quotation.
- **Evidence needs review:** refresh once, then have the authorized owner or Accounting verify the existing quote, issued version or sheet. An inaccessible or inconsistent record is not proof one is missing. Do not make a replacement simply because the project cannot verify a link.
- **Project extension rollback:** turn off `CLIENTOPS_SALES_PROJECT_HANDOFF`. The project returns to its private review view. This does not delete receipts, undo financial actions or disable the underlying version-bound Accounting control. Do not turn off `CLIENTOPS_QUOTATION_HANDOFF` to roll back the project view.

Local tests do not substitute for this signed-in walkthrough. Hosted UAT requires separate approval, an exact candidate and eligible UAT identities. Nothing in this guide enables customer production.
