import { defineConfig } from "@lingui/cli";
import { formatter } from "@lingui/format-po";

// As in the desktop app: the texts are English in the code, marked with
// Lingui's macros. `bun run i18n:extract` gathers them into locales/*.po,
// where the translations are written. Metro compiles those (metro.config.js).
export default defineConfig({
  sourceLocale: "en",
  locales: ["en", "zh"],
  // Else every edit above a text changes the catalogs.
  format: formatter({ lineNumbers: false }),
  catalogs: [
    {
      path: "<rootDir>/locales/{locale}",
      include: ["src"],
      exclude: ["**/*.test.ts"],
    },
  ],
});
