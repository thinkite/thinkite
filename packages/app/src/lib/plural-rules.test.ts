import { i18n } from "@lingui/core";
import { plural } from "@lingui/core/macro";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { PluralRules } from "./plural-rules";

afterEach(() => vi.unstubAllGlobals());

it("counts through Lingui on an engine without Intl.PluralRules", () => {
  vi.stubGlobal("Intl", { NumberFormat: Intl.NumberFormat, PluralRules });
  i18n.loadAndActivate({ locale: "en", messages: {} });
  const files = (n: number) => plural(n, { one: "# file", other: "# files" });
  expect([0, 1, 2].map(files)).toEqual(["0 files", "1 file", "2 files"]);
});

it.each(["en", "zh"])("agrees with the platform's rules in %s", (locale) => {
  const own = new PluralRules([locale]);
  const real = new Intl.PluralRules(locale);
  for (const n of [0, 1, 2, 11, 21, 100])
    expect(own.select(n)).toBe(real.select(n));
});
