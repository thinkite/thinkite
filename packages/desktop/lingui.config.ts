import { defineConfig } from "@lingui/cli";
import { formatter } from "@lingui/format-po";

// The app's texts are English in the code, marked with Lingui's macros.
// `bun run i18n:extract` gathers them into locales/*.po, where the
// translations are written. One catalog serves the window and the main
// process.
export default defineConfig({
  sourceLocale: "en",
  locales: ["en", "zh"],
  // Else every edit above a text changes the catalogs.
  format: formatter({ lineNumbers: false }),
  catalogs: [
    {
      path: "<rootDir>/locales/{locale}",
      include: ["src", "server"],
      exclude: ["**/*.test.ts"],
    },
  ],
});
