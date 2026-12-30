# Services

Read the [root guide](../AGENTS.md) first.

## Where to make changes

- [`app.ts`](app.ts) assembles the Express 5 API; [`local.ts`](local.ts) starts it for dev and preview. Vercel uses the [serverless entrypoint](../api/index.ts) instead.
- [`db.ts`](db.ts) provides PostgreSQL and local PGlite adapters; [`schema.sql`](schema.sql) is the schema applied by the [migration script](../scripts/AGENTS.md). Local dev and preview also apply the schema at startup. Only one process can open the disk-backed local PGlite database at a time.
- [`auth.ts`](auth.ts) provides token generation and hashing; workspace and agent access checks are wired in [`app.ts`](app.ts). [`clerk.ts`](clerk.ts) supports optional Clerk verification and linking. Group-agent keys are group-scoped and stored only as SHA-256 hashes; don't log or persist plaintext keys.
- [`oauth.ts`](oauth.ts) handles OAuth authorization code with S256 PKCE for MCP. [`mcp-http.ts`](mcp-http.ts) serves Streamable HTTP; [`mcp-tools.ts`](mcp-tools.ts) defines tools shared with the stdio adapter. [`agent-receipts.ts`](agent-receipts.ts) handles agent receipt and linked expense operations. Preserve group and agent ownership checks, idempotent submissions, and the distinction between a draft and a posted expense. For receipt or tool changes, update [Agent API](../docs/AGENT_API.md) and [OpenAPI](../public/openapi.json) together.
- [`banking.ts`](banking.ts) handles private bank transactions and reviewed imports; [`bank-provider.ts`](bank-provider.ts) is the Plaid provider layer. Bank data remains workspace-private; only the expense the user explicitly shares goes into the group.

## Verify

Use integer minor units (`amountMinor`) and the helpers in [`shared/domain.ts`](../shared/domain.ts) for accounting. Keep group and currency boundaries intact when changing balances or splits.

`npm test` runs `tsx --test tests/*.test.ts`. API integration suites use isolated in-memory PGlite and need no secrets. Add regression coverage in the matching suite under [`tests/`](../tests/) and run the checks in the root guide.

Read [Workspaces](../docs/WORKSPACES.md), [Clerk sign-in](../docs/CLERK_AUTH.md), [Agent API](../docs/AGENT_API.md), [MCP OAuth](../docs/MCP_OAUTH.md), or [Banking](../docs/BANKING.md) before changing those contracts.
