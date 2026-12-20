import ts from "typescript-eslint";
export default [
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      ".bootstrap/**",
      ".smoke/**",
      ".clean/**",
    ],
  },
  ...ts.configs.recommended,
  {
    files: ["**/*.cjs"],
    rules: { "@typescript-eslint/no-require-imports": "off" },
  },
];
