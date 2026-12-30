# Vercel infrastructure

Read the [root guide](../AGENTS.md) first.

## Entrypoint and routing

- [`index.ts`](index.ts) serves the Express app as a Vercel Node function backed by PostgreSQL. It returns 503 if `DATABASE_URL` is missing and does not run migrations.
- [`vercel.json`](../vercel.json) builds with `npm run build`, serves the Expo web export from `dist/`, and rewrites API and OAuth discovery requests to the function. Keep the exact `/api/mcp` rewrite before `/api/:path*`; see the [MCP routing regression](../docs/MCP_OAUTH.md#vercel-routing-regression). For iOS bank OAuth, also check the association and callback routes described in [Banking](../docs/BANKING.md).
- With the local dev API stopped and no production database URL configured, run `npm run build && npm run preview`. Check the web app at <http://localhost:3001> and run `curl --fail http://localhost:3001/api/health` (expect `{"status":"ok"}`). Preview uses the local Express server; it does not exercise Vercel rewrites. Run `npm test` for routing regression coverage.

## Environment and release safety

- **Required on Vercel:** `DATABASE_URL`, a server-only pooled PostgreSQL URL. Configure `ALLOWED_ORIGINS` with exact allowed web origins; the code's default is for local development. Leave `EXPO_PUBLIC_API_URL` unset for same-origin hosted web.
- **Deployment-specific:** set `OAUTH_ISSUER_URL` to the canonical HTTPS origin if the host differs from the default production origin. Local preview defaults to localhost. Never derive the issuer from incoming headers.
- **Optional integrations:** Clerk and Plaid are not needed for the base app. Use [`.env.example`](../.env.example), [Clerk sign-in](../docs/CLERK_AUTH.md), and [Banking](../docs/BANKING.md) for feature-specific variables. Anything prefixed `EXPO_PUBLIC_` is client-visible; never put a secret there.
- Use a separate database for deployment previews. Verify the target before applying the schema via the [migration guide](../scripts/AGENTS.md). Follow the [deployment runbook](../docs/DEPLOYMENT.md) for release verification, but do not treat its historical branch or deployment notes as current status. A production deployment is not part of routine PR verification; follow the root approval workflow.
