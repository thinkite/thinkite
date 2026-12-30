import { describe, expect, it } from "vite-plus/test";
import { readConfig } from "./config.ts";

const base = {
  DATABASE_URL: "postgres://localhost/db",
  BETTER_AUTH_URL: "http://localhost:8787",
  BETTER_AUTH_SECRET: "secret",
  CONNECT_SIGNING_KEY: "seed",
};

describe("readConfig", () => {
  it("names the first missing required variable", () => {
    expect(() => readConfig({})).toThrow("DATABASE_URL is not set");
    expect(() =>
      readConfig({ ...base, EMAIL_MODE: "console", BETTER_AUTH_SECRET: " " }),
    ).toThrow("BETTER_AUTH_SECRET is not set");
  });

  it("will not start without email settings unless console mode is asked for", () => {
    expect(() => readConfig(base)).toThrow("RESEND_API_KEY is not set");
    expect(() => readConfig({ ...base, RESEND_API_KEY: "re_x" })).toThrow(
      "EMAIL_FROM is not set",
    );
    expect(() => readConfig({ ...base, EMAIL_MODE: "smtp" })).toThrow(
      /EMAIL_MODE/,
    );
    expect(() => readConfig({ ...base, EMAIL_MODE: "console" })).not.toThrow();
    expect(() =>
      readConfig({ ...base, RESEND_API_KEY: "re_x", EMAIL_FROM: "a@b.c" }),
    ).not.toThrow();
  });

  it("takes a review account only whole, with a code the apps can enter", () => {
    const set = { ...base, EMAIL_MODE: "console" };
    expect(readConfig(set).reviewAccount).toBeNull();
    expect(
      readConfig({
        ...set,
        REVIEW_EMAIL: "Review@Example.com",
        REVIEW_CODE: "493817",
      }).reviewAccount,
    ).toEqual({ email: "review@example.com", code: "493817" });
    expect(() => readConfig({ ...set, REVIEW_EMAIL: "a@b.c" })).toThrow(
      "REVIEW_CODE is not set",
    );
    expect(() => readConfig({ ...set, REVIEW_CODE: "493817" })).toThrow(
      "REVIEW_EMAIL is not set",
    );
    expect(() =>
      readConfig({ ...set, REVIEW_EMAIL: "a@b.c", REVIEW_CODE: "letmein" }),
    ).toThrow("6 digits");
  });

  it("takes Google and Apple only whole", () => {
    const set = { ...base, EMAIL_MODE: "console" };
    expect(readConfig(set).google).toBeNull();
    expect(() => readConfig({ ...set, GOOGLE_CLIENT_ID: "id" })).toThrow(
      "GOOGLE_CLIENT_SECRET is not set",
    );
    expect(readConfig(set).apple).toBeNull();
    expect(() => readConfig({ ...set, APPLE_KEY: "key" })).toThrow(
      "APPLE_CLIENT_ID is not set",
    );
  });

  it("applies defaults and parses the optional values", () => {
    const defaults = readConfig({ ...base, EMAIL_MODE: "console" });
    expect(defaults.clientIpHeaders).toEqual(["x-forwarded-for"]);
    expect(defaults.trustedOrigins).toEqual([]);

    const set = readConfig({
      ...base,
      EMAIL_MODE: "console",
      CLIENT_IP_HEADER: "x-real-ip",
      TRUSTED_ORIGINS: "https://a.example, https://b.example,",
    });
    expect(set.clientIpHeaders).toEqual(["x-real-ip"]);
    expect(set.trustedOrigins).toEqual([
      "https://a.example",
      "https://b.example",
    ]);
  });
});
