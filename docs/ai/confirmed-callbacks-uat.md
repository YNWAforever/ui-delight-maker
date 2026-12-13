# Confirmed callback pilot on isolated UAT

The normal ClientOps connection at `/api/mcp` always stays read-only for Grok. A separate public PKCE client uses the single resource `https://clientops-uat-20260930.vercel.app/api/mcp-callbacks`. It cannot access general CRM tools. The registered client, exact audience, UAT issuer, database, branch, compute, service role, pilot profile, active grant, record access and current consultation evidence are checked independently. The separate connection can operate with saving off.

## Registered Grok redirects

Keep the UAT public client's redirect list aligned with `isGrokCallback` in `src/server/mcp/callback-oauth.server.ts`. Check all three exact HTTPS returns with PKCE before handing off for sign-in. The [cloud MCP callback](https://docs.grok.com/build/agents-window/mcp) and bot callback have different paths.

- `https://www.cursor.com/agents/mcp/oauth/callback`
- `https://www.cursor.com/bot/mcp/oauth/callback`
- `https://grok.com/connectors-oauth-exchange-code/`

No wildcards or loopback addresses are permitted. If the provider returns `invalid_redirect`, start a new authorization through the existing connector once the exact return is registered. The previous error page cannot resume consent.

## Connect and rehearse

1. In Grok Bot, open **Connect apps**, then **Add custom connector**. Keep the existing ClientOps reader. Name the second connection **ClientOps UAT Callbacks**. Select remote HTTPS, use the callback resource above and enter the pre-registered public client ID in the client ID field. Leave HTTP headers and client secret empty.
2. Authorize with the matching UAT Sales account. Read the single-purpose consent page. Stop if it requests generic write access, targets another account or offers to skip consent. Only the account owner may authorize it.
3. Call `whoami` on the selected connector. Ask Sasha to list consultation requests using `preview_consultation_callback`. Pick one code and an explicit due date. No personal contact list is returned. Select only the current reference for a single code.
4. When the host supports native forms, use `request_callback_confirmation`. For a host supporting an MCP App, use `review_consultation_callback`. A rehearsal is labelled **Test only**. Check campaign, session, request code, title, owner, priority and local due date. A positive test result requires an actual user interaction. A rehearsal never creates a task.
5. On the dedicated connection with saving disabled, `review_consultation_callback` also returns a `review_url`. Open the exact HTTPS link in the browser already signed in to the matching UAT sales account. It goes directly to one review. The page and the in-chat card share the same five-minute deadline and single decision. Choose **Test confirmation** or **Cancel** on one surface only. For a different date, ask Sasha for a fresh preview.
6. The link contains a review ID and confers no authority. Only the named account with current consent and agent access can load it. Posting requires the same browser session, origin and form proof. Each attempt checks the current record. Consumed, expired, superseded or revoked reviews show no details. The page is disabled when real saves are enabled. It cannot create a task or satisfy the in-chat verification requirement.
7. If the host only renders text and there is no review link, do not rely on chat approval. Match the code in **Campaigns → webinar → session → Consultation requests** for separate manual review. Never create an additional task to resolve an uncertain response.

## Activation and rollback

- Keep the UAT project, operator, existing worker and simulation-only provider settings. Apply `042_callback_reviews.sql` through the migration ledger. No raw approval handle, address or customer content is retained in this table.
- `CLIENTOPS_CALLBACK_CONNECT` enables the dedicated resource. Configure `CLIENTOPS_CALLBACK_WRITE_CLIENT`, `CLIENTOPS_CALLBACK_PILOT_OWNER`, `CLIENTOPS_CALLBACK_ISSUER_PIN`, `CLIENTOPS_CALLBACK_BRANCH_PIN` and `CLIENTOPS_CALLBACK_ENDPOINT_PIN` for exactly this UAT deployment. The existing read client is identified separately by its digest. Keep the rehearsal signing key private. Rotate it on redeployment.
- `CLIENTOPS_CALLBACK_HOST_PROMPT` allows a supported MCP client to negotiate forms or app UI. Only the authenticated session can answer an outstanding form. It expires in 45 seconds. Closing or editing requires another preview. When a client does not forward the negotiated UI session, the private card can complete a no-save test with a short-lived proof from the authenticated UI document. This path requires saving to be off. It cannot establish permission to save. A real card still requires its signed MCP session. The separate connector stores a one-use review for up to five minutes for either a test or a save. The card and the click can reach different server instances. Only the original reader uses an in-memory rehearsal that expires after ten minutes or an instance change.
- Default `CLIENTOPS_CALLBACK_SAVES=false` and `CLIENTOPS_CALLBACK_CLICK_VERIFIED=none`. Do not enable a real save until separately consented, the target client has passed a live rehearsal and the exact interaction channel has been verified. Only the verified channel (form or card) may be enabled with a separate save key. The other remains a rehearsal. A committed command receipt is required before reporting success.
- Disable saving to remove write access immediately on the next deployed build. Disable the separate OAuth client or revoke its consent to block subsequent authorized operations. Leave the read client registered. No token sharing or fallback to static bearer credentials.

See [Grok Bot MCP support](https://docs.grok.com/grok-bot/mcp), [MCP elicitation](https://modelcontextprotocol.io/specification/2025-06-18/client/elicitation) and [Streamable HTTP](https://modelcontextprotocol.io/specification/2025-06-18/basic/transports).
