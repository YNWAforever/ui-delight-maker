# Private Grok callback rehearsal

The existing UAT OAuth connector can test an interactive review card without a CRM write. This branch cannot commit a callback from Grok. Keep manual review in ClientOps for any real task.

## Run the rehearsal

1. In a private Sasha chat, select one eligible test request through `preview_consultation_callback`. Verify the code and choose a local due date.
2. Call `review_consultation_callback` with just the current reference and date. A fresh check must succeed before the server provides the card. Do not paste tokens or request handles into chat.
3. Check the campaign, session, request code, proposed owner, due date and timezone. Only the card should receive its temporary rehearsal challenge. Use **Test confirmation** on the card. The result must explicitly say that no task was created. A text reply or a tool status alone does not verify a click.
4. Edit and Cancel retire the server challenge and close this rehearsal. Each test challenge expires in ten minutes and is usable once on its originating instance. A restart or a different server instance requires another preview. A date change requires a fresh preview. A rehearsal response has no authority to write or prove user consent. A real save would need a separate grant, single-use state and a committed receipt.

## Operator checks

The server requires native UAT, the existing campaign and callback pilot flags, OAuth read access and a Sales profile. Set `CLIENTOPS_CALLBACK_CARD` only for the verified UAT pilot. `CLIENTOPS_CALLBACK_PILOT_OWNER` must match that profile. `CLIENTOPS_CALLBACK_REHEARSAL_CLIENT` is the SHA-256 hex digest of the verified client identifier. `CLIENTOPS_CALLBACK_REHEARSAL_KEY` is a separate ephemeral 32-byte random value encoded as hex, rotated per deployment. It signs a no-save test and never authorizes access to ClientOps. Disable the card flag to remove card discovery and retain the existing preview.

[Grok Bot documents its supported MCP App lifecycle and click requirements](https://docs.grok.com/grok-bot/mcp). Check the actual host separately. The static resource uses the [MCP Apps protocol](https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx). It makes no external network requests. Resource discovery, rendering, private delivery and click status are separate checks. An authenticated document request emits a fixed diagnostic message without parameters. Inspect only that message and the redacted tool status. A verified click must not reach the app action through model-visible inputs.

If no card appears, do not fall back to a typed confirmation. Do not widen the current read grant, replace it with a token or expose the app-only tool to the model.
