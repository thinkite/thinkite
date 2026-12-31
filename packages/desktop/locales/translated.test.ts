import { readFileSync } from "node:fs";
import { expect, test } from "vite-plus/test";

// A text without a translation shows in English, which is easy to miss.
test.each(["app", "desktop"])("every text of %s is in Chinese", (app) => {
  const path = new URL(`../../${app}/locales/zh.po`, import.meta.url);
  const catalog = readFileSync(path, "utf8");
  const missing = catalog.matchAll(/^msgid "(.+)"\nmsgstr ""$/gm);
  expect([...missing].map(([, text]) => text)).toEqual([]);
});
