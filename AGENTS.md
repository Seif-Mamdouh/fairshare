# Fairshare contributor guide

Fairshare is an Expo expense-sharing app with an Express API for people and their agents. Start here, then read the guide for each area your change touches.

## Work from Linear

1. Start with your assigned or ready issue in the [Fairshare Shared Expense Beta project](https://linear.app/seifmamdouh/project/fairshare-shared-expense-beta-99fe52320fb2). Read its acceptance criteria before changing code.
2. For new work, fetch `origin/main` (`git fetch origin main`) and create a descriptive branch from it (`git switch -c feature/<short-name> origin/main`, replacing the placeholder). Keep unfinished work on its existing feature branch.
3. Inspect the staged diff, run the relevant checks from `package.json`, commit coherent changes, and push the feature branch to GitHub as work progresses. Open a PR against `main`, link the Linear issue in its description, and include the checks run and any verification gaps.
4. **Never push directly to `main` or merge without Seif's explicit approval.** Wait for Seif's review and approval and for all required checks to pass. Do not bypass branch protections or rewrite published history. After an approved merge, sync `main` and verify the merged result; see the [deployment guide](api/AGENTS.md) for release work.

## Repo map

| Area           | Start here                                                                       |
| -------------- | -------------------------------------------------------------------------------- |
| Frontend       | [Client guide](client/AGENTS.md) and root `App.tsx`                              |
| Services       | [Server guide](server/AGENTS.md)                                                 |
| Infrastructure | [Vercel guide](api/AGENTS.md) and [scripts and CI guide](scripts/AGENTS.md)      |
| Shared logic   | [`shared/`](shared/) for accounting, onboarding, and other client/server helpers |
| Tests          | [`tests/`](tests/) for domain, API, and integration coverage                     |
| Documentation  | [`docs/`](docs/) for product and technical contracts                             |

## Run locally

```sh
source ~/.nvm/nvm.sh
nvm use 22
npm ci
npm run dev
```

Use Node 22 to match CI. Open Expo web at <http://localhost:8081>; the API defaults to <http://localhost:3001>. No cloud credentials are needed for the base app. With `DATABASE_URL` unset, the API uses PGlite at `work/database/` by default. Only one process can open that database at a time: stop the dev API before running preview or a migration against that path. See [`.env.example`](.env.example) for optional configuration; do not copy hosted OAuth settings into local development.

Run `npm run typecheck`, `npm run lint`, `npm run format:check`, and `npm test` before opening a PR. `npm run build` exports Expo web to `dist/` and also runs in CI. To serve that export locally, stop the dev API and run `npm run preview` on port 3001.

## Guardrails

- Keep app source, migrations, tests, and docs in the repo. Never commit credentials, local databases, dependencies, exported bundles, or scratch evidence. Use fake data for examples and tests.
- Store and calculate money in integer minor units (`amountMinor`), not floating-point currency amounts. Keep the split total equal to the expense and don't aggregate different currencies into one amount.
- For agent receipt behavior or tool changes, read [`docs/AGENT_API.md`](docs/AGENT_API.md) and update it and [`public/openapi.json`](public/openapi.json) alongside the implementation.
- If using Splitwise as a reference, read [`docs/REVERSE_ENGINEERING.md`](docs/REVERSE_ENGINEERING.md) to distinguish observed evidence from independent design choices.
