import { expect, test } from "vite-plus/test";
import { localeFor } from "./index";

test("a chosen language wins over the system's", () => {
  expect(localeFor("en", ["zh-Hans-CN"])).toBe("en");
  expect(localeFor("zh", ["en-US"])).toBe("zh");
});

test("the system's first language that the app has", () => {
  expect(localeFor("system", ["zh-Hans-US", "en-US"])).toBe("zh");
  expect(localeFor("system", ["en-US", "zh-Hans-US"])).toBe("en");
  expect(localeFor("system", ["fr-FR", "zh-Hant-TW", "en"])).toBe("zh");
});

test("English when it has none of them", () => {
  expect(localeFor("system", ["fr-FR"])).toBe("en");
  expect(localeFor("system", [])).toBe("en");
});
