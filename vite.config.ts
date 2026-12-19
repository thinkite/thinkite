import { defineConfig } from "vite-plus";

// Workspace-wide config for the Vite+ toolchain: `vp test` (Vitest),
// `vp fmt` (Oxfmt), `vp lint` (Oxlint) and `vp check` (all three). Bun stays
// the package manager. The desktop renderer keeps its own
// packages/desktop/vite.config.ts for `vp dev` / `vp build`.

const generated = [
  "packages/app/src/uniwind-types.d.ts",
  "packages/desktop/src/routeTree.gen.ts",
];

export default defineConfig({
  test: {
    include: [
      "packages/*/src/**/*.{test,spec}.ts",
      // Electron-main code (no Electron window needed for these): the
      // `/oc` proxy handler + its gated live E2E.
      "packages/desktop/server/**/*.{test,spec}.ts",
    ],
    environment: "node",
  },

  fmt: {
    // Biome's defaults, which the code base was written in.
    printWidth: 80,
    sortPackageJson: false,
    sortImports: { newlinesBetween: false },
    // Biome never formatted these, and Oxfmt's output for them is worse:
    // it indents paragraphs that follow a list into the last item, and
    // breaks inline links in Astro templates onto their own lines.
    ignorePatterns: [
      ...generated,
      "**/*.md",
      "**/*.astro",
      "packages/app/assets/**/*.icon",
    ],
    overrides: [{ files: ["**/*.jsonc"], options: { trailingComma: "none" } }],
  },

  lint: {
    ignorePatterns: [...generated],
    plugins: ["typescript", "unicorn", "oxc", "react"],
    categories: { correctness: "error" },
    jsPlugins: [{ name: "vite-plus", specifier: "vite-plus/oxlint-plugin" }],
    rules: {
      "vite-plus/prefer-vite-plus-imports": "error",

      eqeqeq: ["error", "always", { null: "ignore" }],
      "no-fallthrough": "error",
      "no-case-declarations": "error",
      "no-self-compare": "error",
      "array-callback-return": "error",
      "no-prototype-builtins": "error",
      "no-sequences": "error",
      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
      "prefer-const": "warn",
      "prefer-template": "warn",
      "oxc/no-accumulating-spread": "warn",
      "typescript/consistent-type-imports": [
        "warn",
        { fixStyle: "inline-type-imports" },
      ],
      "typescript/no-explicit-any": "warn",
      "typescript/no-invalid-void-type": "warn",
      "unicorn/prefer-node-protocol": "warn",
      "react/rules-of-hooks": "error",
      "react/exhaustive-deps": "warn",
      "react/jsx-no-target-blank": "error",

      // Biome never ran its React rules here (the root package.json has no
      // react), so these already fire on existing code. Warnings until that
      // code is fixed on its own.
      "react/refs": "warn",
      "react/set-state-in-effect": "warn",
      "react/purity": "warn",
      "react/immutability": "warn",
      "react/preserve-manual-memoization": "warn",
      "unicorn/no-useless-fallback-in-spread": "warn",
      "unicorn/prefer-string-starts-ends-with": "warn",
      // Flags `[...map.values()]`, the snapshot a loop takes before it
      // deletes from the map; its fix would break that loop.
      "unicorn/no-useless-spread": "off",
    },
    overrides: [
      {
        // Only the desktop renders DOM; the app's React Native views have
        // their own accessibility props, which the a11y rules misread.
        files: ["packages/desktop/**"],
        plugins: ["jsx-a11y"],
        rules: { "react/preserve-manual-memoization": "off" },
      },
      {
        // useEffectEvent callbacks passed outside effects; see above.
        files: ["packages/app/src/lib/daemon-client-context.tsx"],
        rules: { "react/rules-of-hooks": "warn" },
      },
      {
        files: ["**/*.test.ts", "**/*.test.tsx"],
        plugins: ["vitest"],
        rules: {
          "typescript/no-explicit-any": "off",
          "vitest/expect-expect": "off",
          "vitest/valid-expect": "off",
          "vitest/no-conditional-expect": "off",
          "vitest/require-to-throw-message": "off",
          "vitest/require-mock-type-parameters": "off",
        },
      },
    ],
  },
});
