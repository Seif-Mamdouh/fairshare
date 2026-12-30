# Frontend

Read the [root guide](../AGENTS.md) first. Fairshare uses Expo and React Native, with React Native Web for browsers.

## Where to make changes

- [`App.tsx`](../App.tsx) coordinates the app's screens and workspace state. Screen and feature components live in this directory.
- [`api.ts`](api.ts) wraps API calls and handles native session tokens through SecureStore. Browser sessions use cookies. Keep this distinction when changing sign-in or API calls.
- [`design.tsx`](design.tsx) owns the design tokens, branding, and motion; [`components.tsx`](components.tsx) provides common controls. Reuse them and respect reduced motion.
- [`expense-form.ts`](expense-form.ts) turns expense form state into an API payload. Use [`shared/`](../shared/) for cross-platform logic, and keep conversion to integer minor units at the form boundary rather than doing accounting in display strings.
- Use extensionless imports for Metro's platform resolution. Clerk sign-in uses `ClerkAuth.web.tsx` on web and `ClerkAuth.tsx` on native. Plaid uses `PlaidConnect.web.tsx` and `PlaidConnect.native.tsx`; OCR uses `ocr.web.ts` and `ocr.native.ts`. The unsuffixed Plaid and OCR modules re-export web implementations. Native supports manual itemization, not receipt OCR. Plaid on native requires a development build or signed app, not Expo Go.

## Run and verify

- `npm run dev` starts Expo web and the API. Use `npm run web` if the API is already running. In web development the client defaults to `http://localhost:3001`; hosted web defaults to same-origin. Set `EXPO_PUBLIC_API_URL` to a reachable backend for native development.
- Run `npm run typecheck`, `npm run lint`, and `npm run build` (web export) along with the relevant tests from the root guide. For UI changes, exercise the affected flow in the browser, including a narrow viewport and applicable empty or error states. A web export does not verify native behavior; call out platforms you did not test.

Read [Design](../docs/DESIGN.md), [Workspaces](../docs/WORKSPACES.md), [Clerk sign-in](../docs/CLERK_AUTH.md), [Expense tools](../docs/EXPENSE_TOOLS.md), or [Banking](../docs/BANKING.md) for the flow you're changing.
