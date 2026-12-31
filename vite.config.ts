import { lingui } from "@lingui/vite-plugin";
import { defineConfig } from "vite-plus";

// Workspace-wide config for the Vite+ toolchain: `vp test` (Vitest),
// `vp fmt` (Oxfmt), `vp lint` (Oxlint) and `vp check` (all three). Bun stays
// the package manager. The desktop renderer keeps its own
// packages/desktop/vite.config.ts for `vp dev` / `vp build`.

const generated = [
  "packages/app/src/uniwind-types.d.ts",
  "packages/desktop/src/routeTree.gen.ts",
];

// Rust, and tests of its own for bun.
const server = "packages/server/**";

export default defineConfig({
  // For the tests of the apps' code.
  plugins: [
    lingui({
      macroTransform: true,
      cwd: `${import.meta.dirname}/packages/desktop`,
    }),
  ],

  test: {
    setupFiles: ["./packages/app/locales/for-tests.ts"],
    include: [
      "packages/*/src/**/*.{test,spec}.ts",
      // Electron-main code that needs no Electron.
      "packages/desktop/server/**/*.{test,spec}.ts",
      "packages/desktop/locales/*.test.ts",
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
      server,
      "**/*.md",
      "**/*.astro",
      "packages/app/assets/**/*.icon",
    ],
    overrides: [{ files: ["**/*.jsonc"], options: { trailingComma: "none" } }],
  },

  lint: {
    ignorePatterns: [...generated, server],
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
        rules: {
          "react/preserve-manual-memoization": "off",
          // What a dialog opens for is the field to type in.
          "jsx-a11y/no-autofocus": "off",
          // Base UI's and shadcn's own patterns: ARIA roles on plain
          // elements, and `render={<button />}`, whose content is elsewhere.
          "jsx-a11y/prefer-tag-over-role": "off",
          "jsx-a11y/anchor-has-content": "off",
          "jsx-a11y/control-has-associated-label": "off",
        },
      },
      {
        // As shadcn wrote them.
        files: ["packages/desktop/src/components/ui/**"],
        plugins: ["jsx-a11y"],
        rules: {
          eqeqeq: "off",
          "jsx-a11y/click-events-have-key-events": "off",
          "jsx-a11y/label-has-associated-control": "off",
          "jsx-a11y/no-noninteractive-element-interactions": "off",
          "jsx-a11y/no-noninteractive-tabindex": "off",
        },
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
