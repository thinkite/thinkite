import { describe, expect, it } from "vite-plus/test";
import { consoleMailer, resendMailer } from "./email.ts";

describe("resendMailer", () => {
  it("posts the code to Resend with the API key", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const mailer = resendMailer({
      apiKey: "re_test",
      from: "Thinkite <login@example.com>",
      fetch: async (url, init) => {
        calls.push({ url: String(url), init: init! });
        return Response.json({ id: "1" });
      },
    });
    await mailer.send("user@example.com", "123456");

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("https://api.resend.com/emails");
    expect(calls[0]!.init.method).toBe("POST");
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe(
      "Bearer re_test",
    );
    const body = JSON.parse(String(calls[0]!.init.body));
    expect(body.from).toBe("Thinkite <login@example.com>");
    expect(body.to).toEqual(["user@example.com"]);
    expect(body.subject).toContain("123456");
    expect(body.text).toContain("123456");
  });

  it("says what the code to start over does", async () => {
    let body = { subject: "", text: "" };
    const mailer = resendMailer({
      apiKey: "re_test",
      from: "a@example.com",
      fetch: async (_, init) => {
        body = JSON.parse(String(init!.body));
        return Response.json({ id: "1" });
      },
    });
    await mailer.send("user@example.com", "123456", "start-over");
    expect(body.subject).toContain("start over");
    expect(body.text).toContain("123456");
    expect(body.text).toContain("signs out all your other devices");
  });

  it("throws when Resend refuses, with the status", async () => {
    const mailer = resendMailer({
      apiKey: "re_test",
      from: "a@example.com",
      fetch: async () =>
        Response.json({ name: "daily_quota_exceeded" }, { status: 429 }),
    });
    await expect(mailer.send("user@example.com", "123456")).rejects.toThrow(
      /HTTP 429.*daily_quota_exceeded/,
    );
  });
});

describe("consoleMailer", () => {
  it("prints the code instead of sending it", async () => {
    const lines: string[] = [];
    await consoleMailer((line) => lines.push(line)).send(
      "user@example.com",
      "123456",
    );
    expect(lines).toEqual([
      "[account] verification code for user@example.com: 123456",
    ]);
  });
});
