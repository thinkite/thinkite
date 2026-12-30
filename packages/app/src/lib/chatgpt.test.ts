import type { Client } from "@thinkite/client";
import { expect, it, vi } from "vite-plus/test";
import { signInToChatGpt } from "./chatgpt";

type Status = Awaited<ReturnType<Client["oauthStatus"]>>;

/** `said` is what the computer says each time, and the last stays. */
function make(...said: (string | Error)[]) {
  let close = () => {};
  const page = {
    listen: vi.fn(async () => {}),
    open: vi.fn(() => new Promise<void>((done) => (close = done))),
    close: vi.fn(() => close()),
  };
  const client = {
    startOAuth: vi.fn(async () => ({
      attemptID: "a1",
      url: "https://openai.example/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A4567%2Fauth%2Fcallback",
    })),
    oauthStatus: vi.fn(async () => {
      const next = said.length > 1 ? said.shift()! : said[0]!;
      if (next instanceof Error) throw next;
      return { status: next, message: "You did not allow it" } as Status;
    }),
    cancelOAuth: vi.fn(async () => {}),
  };
  const run = () =>
    signInToChatGpt(client as unknown as Client, "openai", page, 1);
  return { page, client, run };
}

it("closes the page once the computer is signed in", async () => {
  const { page, client, run } = make(
    "pending",
    new Error("offline"),
    "complete",
  );
  expect(await run()).toBe(true);
  expect(page.listen.mock.calls).toEqual([[4567], [null]]);
  expect(page.close).toHaveBeenCalledOnce();
  expect(client.cancelOAuth).not.toHaveBeenCalled();
});

it("says what went wrong", async () => {
  const { page, run } = make("pending", "failed");
  await expect(run()).rejects.toThrow("You did not allow it");
  expect(page.close).toHaveBeenCalledOnce();
  expect(page.listen).toHaveBeenLastCalledWith(null);
});

it("ends with the page, unless the computer was faster", async () => {
  const left = make("pending");
  left.page.open.mockResolvedValue(undefined);
  expect(await left.run()).toBe(false);
  expect(left.client.cancelOAuth).toHaveBeenCalledWith("openai", "a1");

  const done = make("pending", "complete");
  done.page.open.mockResolvedValue(undefined);
  expect(await done.run()).toBe(true);
});
