import js from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores(["dist/", "work/", ".expo/", ".vercel/"]),
  js.configs.recommended,
  tseslint.configs.recommended,
  {
    rules: {
      "no-empty": ["error", { allowEmptyCatch: true }],
    },
  },
  {
    files: ["**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", ignoreRestSiblings: true },
      ],
    },
  },
  {
    // Existing unused declarations are being removed in separate cleanup PRs.
    files: [
      "App.tsx",
      "client/Banking.tsx",
      "client/ExpenseEditor.tsx",
      "client/ExpenseHome.tsx",
      "client/ExpenseTools.tsx",
      "client/Welcome.tsx",
      "tests/clerk.test.ts",
    ],
    rules: { "@typescript-eslint/no-unused-vars": "off" },
  },
);
