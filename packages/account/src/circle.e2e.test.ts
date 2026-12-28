import { type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { PASS_HEADER } from "./circle.ts";
import {
  makeDevice,
  SERVER,
  startComputer,
  type TestComputer,
} from "./testing/computer.ts";
import {
  makeTestService,
  TEST_DATABASE_URL,
  type TestService,
} from "./testing/service.ts";

/**
 * Computers that share keys, with the real service between them, and with
 * one that does whatever it likes. `THINKITE_SERVER` names their program.
 */

interface View {
  state: "signedOut" | "waiting" | "in";
  accountID: string | null;
  publicKey: string;
  address: string;
  code: string | null;
  members: Array<{ publicKey: string; name: string }>;
  waiting: Array<{ publicKey: string; name: string }>;
  offers: Array<{
    id: string;
    name: string;
    url: string | null;
    isUpdate: boolean;
  }>;
}
interface Failure {
  kind?: string;
  message: string;
}

/** Changes what the service answers. */
type Evil = (path: string, answer: any, method: string) => unknown;

const CIRCLE = "/experimental/circle";
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function until<T>(what: string, look: () => Promise<T | false>) {
  for (const end = Date.now() + 25_000; Date.now() < end; await sleep(100)) {
    const found = await look();
    if (found) return found;
  }
  throw new Error(`waited in vain for ${what}`);
}

describe.skipIf(!TEST_DATABASE_URL || !SERVER)(
  "computers that share keys",
  { timeout: 60_000, concurrent: true },
  () => {
    let service: TestService;
    let real: { url: string; close(): void };
    beforeAll(async () => {
      service = await makeTestService();
      real = await service.listen();
    });
    // The tests run side by side, so each leaves this to the end.
    const cleanups: Array<() => unknown> = [];
    afterAll(async () => {
      await Promise.all(cleanups.map((clean) => clean()));
      real?.close();
      await service?.close();
    });

    /** Passes everything on, until it is told to do evil. */
    async function makeProxy() {
      const proxy = {
        url: "",
        evil: null as Evil | null,
        /** What gets lost: on the way there, or the answer to it. */
        loses: null as
          | ((path: string, method: string) => "request" | "answer" | false)
          | null,
        /** Everything that went through, both ways. */
        seen: [] as string[],
      };
      const server = createServer(async (req, res) => {
        const parts: Buffer[] = [];
        for await (const part of req) parts.push(part as Buffer);
        const body = Buffer.concat(parts);
        const lost = proxy.loses?.(req.url!, req.method!);
        if (lost === "request") return void res.destroy();
        const answer = await fetch(real.url + req.url, {
          method: req.method ?? "GET",
          headers: Object.fromEntries(
            ["authorization", "content-type", PASS_HEADER].flatMap((name) =>
              req.headers[name] ? [[name, String(req.headers[name])]] : [],
            ),
          ),
          ...(body.length ? { body: body.toString() } : {}),
        });
        let text = await answer.text();
        if (lost) return void res.destroy();
        let status = answer.status;
        if (proxy.evil && text) {
          const changed = proxy.evil(
            req.url!,
            JSON.parse(text),
            req.method!,
          ) as any;
          if (changed?.status) status = changed.status;
          text = JSON.stringify(changed);
        }
        proxy.seen.push(`${req.method} ${req.url} ${body} ${text}`);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(text);
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      proxy.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      cleanups.push(() => void server.close());
      return proxy;
    }

    async function makeHost(url: string, name?: string) {
      const host = await startComputer(service.signer.publicKey, url, name);
      cleanups.push(host.stop);
      return host;
    }

    const view = async (host: TestComputer) =>
      (await host.ask<View>("GET", CIRCLE)).body;
    const sync = (host: TestComputer) =>
      host.ask<View & Failure>("POST", `${CIRCLE}/sync`);
    const approve = (host: TestComputer, code: string, publicKey?: string) =>
      host.ask<{ name: string } & Failure>("POST", `${CIRCLE}/approve`, {
        code,
        publicKey,
      });
    const addKey = async (host: TestComputer, label: string, id = "openai") => {
      const res = await host.ask("POST", `/integration/${id}/connect/key`, {
        key: `sk-secret-${label}`,
        label,
      });
      expect(res.status).toBe(204);
    };
    const keys = async (host: TestComputer, id = "openai") => {
      const { body } = await host.ask<{
        data: { connections: Array<{ label: string }> };
      }>("GET", `/integration/${id}`);
      return body.data.connections.map((one) => one.label);
    };

    /** Moves providers of this computer into the account. */
    const share = async (host: TestComputer, providers: string[]) => {
      const res = await host.ask<View & Failure>("POST", `${CIRCLE}/provider`, {
        providers,
      });
      expect(res.status, res.body.message).toBe(200);
      const left = res.body.offers.map((one) => one.id);
      for (const id of providers) expect(left).not.toContain(id);
    };

    async function signIn(host: TestComputer, email: string) {
      const account = await service.signIn(email);
      const res = await host.signIn(account);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      // Its session is over by now.
      const { token } = await service.signIn(email);
      return { ...account, token, view: res.body as View };
    }

    /** Two computers of one account that share keys. */
    async function makePair(email: string, url: string) {
      const [a, b] = await Promise.all([
        makeHost(url, "a"),
        makeHost(url, "b"),
      ]);
      await addKey(a, "from a");
      const first = await signIn(a, email);
      expect(first.view.state).toBe("in");
      await share(a, ["openai"]);
      const second = await signIn(b, email);
      expect(second.view).toMatchObject({
        state: "waiting",
        members: [],
        offers: [],
      });
      const { status, body } = await approve(a, second.view.code!);
      expect(status, body.message).toBe(200);
      expect(body.name).toBe("b");
      expect((await view(b)).state).toBe("in");
      return { a, b, first, second };
    }

    /** A device that has a credential of the service, dialing a computer. */
    async function dial(
      host: TestComputer,
      userId: string,
      secret?: Buffer<ArrayBuffer>,
    ) {
      const device = await makeDevice(secret);
      cleanups.push(() => void device.close());
      const { credential } = service.signer.mint(
        { sub: userId, client: device.publicKey, host: host.publicKey },
        Date.now(),
      );
      const said = await device.hello(host.address(), credential);
      return said as { type: string; reason?: string };
    }
    const secretOf = (host: TestComputer) =>
      Buffer.from(JSON.parse(host.read("remote.json")).key, "base64url");

    const finish = async (child: ChildProcess) => {
      let said = "";
      child.stdout!.on("data", (part) => (said += part));
      child.stderr!.on("data", (part) => (said += part));
      const code = await new Promise((done) => child.once("exit", done));
      return { code, said };
    };

    it("use the keys of the account, and their own again after signing out", async () => {
      const proxy = await makeProxy();
      const [a, b] = await Promise.all([
        makeHost(proxy.url, "a"),
        makeHost(proxy.url, "b"),
      ]);
      await Promise.all([addKey(a, "from a"), addKey(b, "from b")]);
      await signIn(a, "share@example.com");
      await share(a, ["openai"]);
      const { view: waiting } = await signIn(b, "share@example.com");
      expect(waiting.code).toMatch(/^\d{6}$/);
      // Until it is let in, it works with what it has.
      expect(await keys(b)).toEqual(["from b"]);
      await sync(a);
      expect((await view(a)).waiting).toMatchObject([{ name: "b" }]);
      expect((await approve(a, waiting.code!)).status).toBe(200);
      expect(await keys(b)).toEqual(["from a"]);

      await addKey(b, "new");
      expect(await keys(b)).toEqual(["new"]);
      await until("the new key", async () => {
        await sync(a);
        return (await keys(a))[0] === "new";
      });
      expect(await keys(a)).toEqual(["new"]);
      expect(b.read("circle.json")).not.toContain("from b");

      await b.ask("DELETE", CIRCLE);
      expect(await keys(b)).toEqual(["from b"]);
      expect(b.read("circle.json")).not.toContain("sk-secret");
      // It needs no code to come back.
      const back = await signIn(b, "share@example.com");
      expect(back.view).toMatchObject({ state: "in", code: null });
      expect(await keys(b)).toEqual(["new"]);

      // All that went over the wire, and all that is stored.
      const tables = await Promise.all(
        ["circle", "circle_device"].map((name) =>
          service.pool.query(`select * from ${name}`),
        ),
      );
      const known = JSON.stringify([
        proxy.seen,
        tables.map((table) => table.rows),
      ]);
      const [saved] = Object.values(
        JSON.parse(a.read("circle.json")).known,
      ) as Array<{ key: string }>;
      expect(known).toContain("/v1/circle/answer");
      for (const secret of ["sk-secret", "from a", waiting.code!, saved!.key]) {
        expect(known.includes(secret), secret).toBe(false);
      }
    });

    /** An address that lists one model, with the keys that it was given. */
    async function makeEndpoint() {
      const given: Array<string | undefined> = [];
      const server = createServer((req, res) => {
        given.push(req.headers.authorization);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "a-model" }] }));
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      cleanups.push(() => void server.close());
      const { port } = server.address() as AddressInfo;
      return { url: `http://127.0.0.1:${port}/v1`, given };
    }

    it("move into the account what the user chooses, and keep the rest", async () => {
      const [a, b, here, other] = await Promise.all([
        makeHost(real.url, "a"),
        makeHost(real.url, "b"),
        makeEndpoint(),
        makeEndpoint(),
      ]);
      const endpoint = (name: string, baseURL: string) => ({
        name,
        package: "@opencode/ai/providers/openai-compatible",
        settings: { baseURL },
        models: { "a-model": {} },
      });
      const relay = "https://relay.example.com/v1";
      a.configure({
        providers: {
          "custom-relay": endpoint("Relay", relay),
          "custom-mine": endpoint("Mine", here.url),
        },
      });
      b.configure({
        providers: {
          "custom-relay": endpoint("Other", "https://other.example.com/v1"),
        },
      });
      await Promise.all([
        addKey(a, "from a"),
        addKey(a, "of the relay", "custom-relay"),
        addKey(b, "from b"),
        addKey(b, "deepseek of b", "deepseek"),
        addKey(b, "of the other", "custom-relay"),
      ]);
      const saved = async (host: TestComputer, id: string) =>
        (
          await host.ask<{ url?: string; isShared?: true }>(
            "GET",
            `/experimental/provider/${id}`,
          )
        ).body;
      const has = async (host: TestComputer, id: string) =>
        (
          await host.ask<{ data: Array<{ id: string }> }>("GET", "/provider")
        ).body.data.some((one) => one.id === id);

      const email = "choose@example.com";
      const { view: first } = await signIn(a, email);
      const offer = (id: string, isUpdate: boolean) =>
        expect.objectContaining({ id, isUpdate });
      expect(first.offers).toHaveLength(3);
      expect(first.offers).toEqual(
        expect.arrayContaining([
          offer("openai", false),
          offer("custom-relay", false),
          offer("custom-mine", false),
        ]),
      );
      // Until something moves, all goes on as before.
      expect(await keys(a)).toEqual(["from a"]);
      expect(await has(a, "custom-relay")).toBe(true);
      await share(a, ["openai", "custom-relay", "nothing-of-this-name"]);
      expect(await saved(a, "custom-relay")).toMatchObject({
        url: relay,
        isShared: true,
      });
      expect(await has(a, "custom-mine")).toBe(true);
      expect(await saved(a, "custom-mine")).not.toHaveProperty("isShared");

      const { view: waiting } = await signIn(b, email);
      expect((await approve(a, waiting.code!)).status).toBe(200);
      const { offers } = await view(b);
      expect(offers).toHaveLength(3);
      expect(offers).toEqual(
        expect.arrayContaining([
          offer("openai", true),
          offer("deepseek", false),
          offer("custom-relay", true),
        ]),
      );
      // The address and its key belong together.
      expect((await saved(b, "custom-relay")).url).toBe(relay);
      expect(await keys(b, "custom-relay")).toEqual(["of the relay"]);
      expect(await has(b, "custom-mine")).toBe(false);
      // It updates one, and keeps what is new to itself.
      await share(b, ["openai"]);
      expect(await keys(b)).toEqual(["from b"]);
      expect(await keys(b, "deepseek")).toEqual(["deepseek of b"]);
      await sync(a);
      expect(await keys(a)).toEqual(["from b"]);
      expect(await keys(a, "deepseek")).toEqual([]);
      // Changing it does not hand it to the others.
      await addKey(b, "deepseek again", "deepseek");
      await sync(a);
      expect(await keys(a, "deepseek")).toEqual([]);
      await share(b, ["deepseek"]);
      await sync(a);
      expect(await keys(a, "deepseek")).toEqual(["deepseek again"]);

      // One of the account stays there when it changes.
      const changed = await b.ask(
        "PUT",
        "/experimental/provider/custom-relay",
        { name: "Relay", api: "chat-completions", url: other.url, models: [] },
      );
      expect(changed.status).toBe(204);
      expect(other.given).toContain("Bearer sk-secret-of the relay");
      await sync(a);
      expect((await saved(a, "custom-relay")).url).toBe(other.url);
      // A new one goes in, wherever its address is.
      const mine = { name: "New", api: "chat-completions", url: here.url };
      await b.ask("PUT", "/experimental/provider/custom-new", mine);
      await sync(a);
      expect(await has(a, "custom-new")).toBe(true);

      // Gone for all. What b had itself and did not move counts again.
      await a.ask("DELETE", "/experimental/provider/custom-relay");
      expect(await has(a, "custom-relay")).toBe(false);
      await sync(b);
      expect((await saved(b, "custom-relay")).url).toContain("other.example");
      expect(await keys(b, "custom-relay")).toEqual(["of the other"]);

      // What moved leaves with the account, and comes back with it.
      await a.ask("DELETE", CIRCLE);
      expect(await keys(a)).toEqual([]);
      for (const id of ["custom-relay", "custom-new"])
        expect(await has(a, id)).toBe(false);
      expect(await has(a, "custom-mine")).toBe(true);
      const { view: another } = await signIn(a, "another@example.com");
      expect(another.offers.map((one) => one.id)).toEqual(["custom-mine"]);
      await a.ask("DELETE", CIRCLE);
      await signIn(a, email);
      expect(await keys(a)).toEqual(["from b"]);
    });

    /** `thinkite login`, up to where the page has allowed it. */
    async function logIn(
      host: TestComputer,
      account: { token: string; userId: string },
      beforeAllowed?: () => void,
    ) {
      const child = host.run("login", real.url);
      const ended = finish(child);
      const heard = { text: "" };
      child.stdout!.on("data", (part) => (heard.text += part));
      const hear = (what: RegExp) =>
        until(String(what), async () => heard.text.match(what)?.[1] ?? false);
      const page = await hear(/device\?code=([A-Z-]+)#/);
      const digits = await hear(/#(\d{6})\s/);
      beforeAllowed?.();
      const allowed = await service.request(`/v1/pairings/${page}/allow`, {
        token: account.token,
        method: "POST",
      });
      const { needsCode } = (await allowed.json()) as { needsCode: boolean };
      return {
        ended,
        page,
        digits,
        needsCode,
        code: () => hear(/^ {2}(\d{6})$/m),
      };
    }

    it("start with the box they made, even if they did not hear that it arrived", async () => {
      const proxy = await makeProxy();
      const a = await makeHost(proxy.url);
      await addKey(a, "from a");
      const account = await service.signIn("unheard@example.com");
      proxy.loses = (path, method) =>
        method === "PUT" && path === "/v1/circle/box" && "answer";
      expect((await a.signIn(account)).status).toBe(200);
      expect((await view(a)).state).toBe("waiting");
      proxy.loses = null;
      await sync(a);
      expect((await view(a)).state).toBe("in");
      expect(await keys(a)).toEqual(["from a"]);
    });

    it("change keys only if the others can hear of it", async () => {
      const proxy = await makeProxy();
      const a = await makeHost(proxy.url);
      await addKey(a, "old");
      await signIn(a, "offline@example.com");
      proxy.loses = () => "request";
      const move = { providers: ["openai"] };
      const lost = await a.ask("POST", `${CIRCLE}/provider`, move);
      expect(lost.status).toBe(400);
      expect(await keys(a)).toEqual(["old"]);
      proxy.loses = null;
      await share(a, ["openai"]);
      proxy.loses = () => "request";
      const connect = "/integration/openai/connect/key";
      const res = await a.ask<Failure>("POST", connect, {
        key: "sk-secret-new",
        label: "new",
      });
      expect(res.status).toBe(400);
      expect(res.body.message).toMatch(/^Couldn't reach the account service/);
      // What is there can be used all the same.
      expect(await keys(a)).toEqual(["old"]);
      proxy.loses = null;
      await addKey(a, "new");
      expect(await keys(a)).toEqual(["new"]);
    });

    it("lose a key that another one removed, also if both do it", async () => {
      const { a, b } = await makePair("copy@example.com", real.url);
      const { body } = await a.ask<{
        data: { connections: Array<{ id: string }> };
      }>("GET", "/integration/openai");
      const path = `/credential/${body.data.connections[0]!.id}`;
      expect((await b.ask("DELETE", path)).status).toBe(204);
      // Somebody presses the button here as well, before the list is new.
      expect((await a.ask("DELETE", path)).status).toBe(204);
      expect(await keys(a)).toEqual([]);
    });

    it("let in a computer without a screen by its code", async () => {
      const [a, box, thief] = await Promise.all([
        makeHost(real.url),
        makeHost(real.url),
        makeHost(real.url),
      ]);
      await addKey(a, "from a");
      const account = await signIn(a, "box@example.com");
      await share(a, ["openai"]);
      const login = await logIn(box, account);
      expect(login.needsCode).toBe(true);
      const code = await login.code();
      // The page has shown the same one.
      expect(code).toBe(login.digits);
      expect(await keys(box)).toEqual([]);

      // Two ask, and nobody is at the terminal to say which one it is.
      await signIn(thief, "box@example.com");
      const unsure = await finish(a.run("approve", real.url, code));
      expect(unsure.code).not.toBe(0);
      expect(unsure.said).toMatch(/1 {2}.+\n {2}2 {2}/);
      await a.ask("DELETE", `${CIRCLE}/device/${thief.publicKey}`);
      expect((await view(a)).waiting).toHaveLength(1);
      await sync(thief);
      expect((await view(thief)).state).toBe("signedOut");

      const approved = await finish(a.run("approve", real.url, code));
      expect(approved, approved.said).toMatchObject({ code: 0 });
      expect(await login.ended).toMatchObject({ code: 0 });
      // Now only the devices can take it out, however often the page asks.
      for (let i = 0; i < 2; i++) {
        const late = await service.request(
          `/v1/pairings/${login.page}/refuse`,
          {
            method: "POST",
          },
        );
        expect(late.status).toBe(409);
      }
      expect(await keys(box)).toEqual(["from a"]);
      expect(await view(box)).toMatchObject({
        state: "in",
        accountID: account.userId,
      });
      expect(await box.remote()).toMatchObject({
        ownerID: account.userId,
        listening: true,
      });
      const twice = await finish(box.run("login", real.url));
      expect(twice.said).toContain("already");
      const listed = await finish(box.run("devices", real.url));
      expect(listed.said).toContain("(this computer)");
      const out = await finish(box.run("logout", real.url));
      expect(out, out.said).toMatchObject({ code: 0 });
      expect(await keys(box)).toEqual([]);

      // It still has the key of the box, so nobody has to enter a code.
      const again = await logIn(box, account);
      expect(again.needsCode).toBe(false);
      expect(await again.ended).toMatchObject({ code: 0 });
      expect(await keys(box)).toEqual(["from a"]);
    });

    it("can go on where logging in was cut off", async () => {
      const [a, box] = await Promise.all([
        makeHost(real.url),
        makeHost(real.url),
      ]);
      await addKey(a, "from a");
      const account = await signIn(a, "again@example.com");
      await share(a, ["openai"]);
      const first = box.run("login", real.url);
      let said = "";
      first.stdout!.on("data", (part) => (said += part));
      const page = await until("a link", async () => {
        return said.match(/device\?code=([A-Z-]+)#/)?.[1] ?? false;
      });
      await service.request(`/v1/pairings/${page}/allow`, {
        token: account.token,
        method: "POST",
      });
      const code = await until("a code", async () => {
        return said.match(/^ {2}(\d{6})$/m)?.[1] ?? false;
      });
      first.kill();
      const second = finish(box.run("login", real.url));
      await approve(a, code, box.publicKey);
      const { code: exit, said: all } = await second;
      expect(exit, all).toBe(0);
      expect(all).toContain(code);
      expect(await keys(box)).toEqual(["from a"]);
    });

    it("ask with the code that the page shows, once the service answers", async () => {
      const proxy = await makeProxy();
      const [a, box] = await Promise.all([
        makeHost(real.url),
        makeHost(proxy.url),
      ]);
      await addKey(a, "from a");
      const account = await signIn(a, "late@example.com");
      await share(a, ["openai"]);
      let missed = 0;
      const login = await logIn(box, account, () => {
        proxy.loses = (path) =>
          path.startsWith("/v1/circle/box") && ++missed < 3 && "request";
      });
      expect(await login.code()).toBe(login.digits);
      expect(missed).toBeGreaterThanOrEqual(3);
      expect((await approve(a, login.digits)).status).toBe(200);
      expect(await login.ended).toMatchObject({ code: 0 });
      expect(await keys(box)).toEqual(["from a"]);
    });

    it("can start with one without a screen, which lets in the others", async () => {
      const [box, a] = await Promise.all([
        makeHost(real.url),
        makeHost(real.url),
      ]);
      await addKey(box, "from the box");
      const account = await service.signIn("first@example.com");
      const { code: exit, said } = await (await logIn(box, account)).ended;
      expect(exit, said).toBe(0);
      expect(said).toContain("thinkite approve <code>");
      // Nobody is at the terminal to say which providers go in.
      expect(said).toContain("Run `thinkite login` in a terminal");
      expect(await keys(box)).toEqual(["from the box"]);
      await share(box, ["openai"]);
      expect(await view(box)).toMatchObject({ state: "in", code: null });

      const second = await signIn(a, "first@example.com");
      expect(second.view.state).toBe("waiting");
      const digits = second.view.code!;
      const approved = await finish(box.run("approve", real.url, digits));
      expect(approved, approved.said).toMatchObject({ code: 0 });
      expect(await keys(a)).toEqual(["from the box"]);
      expect(await dial(box, account.userId, secretOf(a))).toMatchObject({
        type: "server_info",
      });
    });

    it("give up on a code after three wrong answers", async () => {
      const [a, b] = await Promise.all([
        makeHost(real.url),
        makeHost(real.url),
      ]);
      await signIn(a, "wrong@example.com");
      const { view: waiting } = await signIn(b, "wrong@example.com");
      const wrong = waiting.code === "000000" ? "111111" : "000000";
      for (let attempt = 0; attempt < 3; attempt++) {
        expect((await approve(a, wrong)).body.kind).toBe("wrong_code");
      }
      // Now the right one is too late.
      expect(await view(b)).toMatchObject({ state: "waiting", code: null });
      expect((await approve(a, waiting.code!)).status).not.toBe(200);
      const again = await b.ask<View>("POST", `${CIRCLE}/code`, {});
      expect(again.body.code).toMatch(/^\d{6}$/);
      expect((await approve(a, again.body.code!)).status).toBe(200);
    });

    it("take a device out", async () => {
      const { a, b, first } = await makePair("out@example.com", real.url);
      const c = await makeHost(real.url, "c");
      const { view: waiting } = await signIn(c, "out@example.com");
      expect((await approve(b, waiting.code!)).status).toBe(200);
      await a.remote("PUT");
      await sync(a);
      const stolen = secretOf(b);
      expect(await dial(a, first.userId, stolen)).toMatchObject({
        type: "server_info",
      });

      const old = b.read("circle.json");
      const removed = await a.ask("DELETE", `${CIRCLE}/device/${b.publicKey}`);
      expect(removed.status).toBe(200);
      expect(await dial(a, first.userId, stolen)).toMatchObject({
        reason: "not_let_in",
      });
      await sync(b);
      expect(await view(b)).toMatchObject({ state: "signedOut" });
      expect(await keys(b)).toEqual([]);

      // The others go on without a code, with a key that b does not have.
      await sync(c);
      expect((await view(c)).members.map((one) => one.name).sort()).toEqual([
        "a",
        "c",
      ]);
      const keyIn = (text: string) =>
        (Object.values(JSON.parse(text).known) as Array<{ key: string }>)[0]!
          .key;
      expect(keyIn(c.read("circle.json"))).toBe(keyIn(a.read("circle.json")));
      expect(keyIn(old)).not.toBe(keyIn(a.read("circle.json")));

      // Back again, it needs a code.
      const back = await signIn(b, "out@example.com");
      expect(back.view.state).toBe("waiting");
      expect((await approve(c, back.view.code!)).status).toBe(200);
    });

    it("learn a new key from a device that they have yet to hear of", async () => {
      const { a, b, first } = await makePair("newer@example.com", real.url);
      await a.remote("PUT");
      const c = await makeHost(real.url, "c");
      const { view: waiting } = await signIn(c, "newer@example.com");
      // While a is asleep, b makes room for c.
      expect((await approve(b, waiting.code!)).status).toBe(200);
      const path = `${CIRCLE}/device/${b.publicKey}`;
      expect((await c.ask("DELETE", path)).status).toBe(200);
      await addKey(c, "newer");
      expect((await sync(a)).status).toBe(200);
      const names = (await view(a)).members.map((one) => one.name);
      expect(names.sort()).toEqual(["a", "c"]);
      expect(await keys(a)).toEqual(["newer"]);
      expect(await dial(a, first.userId, secretOf(c))).toMatchObject({
        type: "server_info",
      });
    });

    it("need the right code to come back, even if they are still in the box", async () => {
      const { a, b } = await makePair("back@example.com", real.url);
      const c = await makeHost(real.url, "c");
      const { view: waiting } = await signIn(c, "back@example.com");
      expect((await approve(a, waiting.code!)).status).toBe(200);
      await b.ask("DELETE", CIRCLE);
      await a.ask("DELETE", `${CIRCLE}/device/${c.publicKey}`);
      const { view: back } = await signIn(b, "back@example.com");
      expect(back.state).toBe("waiting");
      const wrong = back.code === "000000" ? "111111" : "000000";
      expect((await approve(a, wrong)).body.kind).toBe("wrong_code");
      expect((await approve(a, back.code!)).status).toBe(200);
      expect(await keys(b)).toEqual(["from a"]);
    });

    it("are signed out when somebody starts over, which takes a code from the email", async () => {
      const email = "over@example.com";
      const { a, b, first } = await makePair(email, real.url);
      await a.remote("PUT");
      const c = await makeHost(real.url, "c");
      await addKey(c, "from c");
      await signIn(c, email);
      const startOver = async (code: string) => {
        const res = await c.ask<Failure>("POST", `${CIRCLE}/start-over`, {
          code,
        });
        return res.status === 200 ? "done" : res.body.kind;
      };
      // Neither being signed in nor the code to sign in with is enough.
      expect(await startOver("123456")).toBe("code_expired");
      expect(await startOver(service.sent.at(-1)!.otp)).toBe("code_expired");
      const removed = await c.ask<Failure>(
        "DELETE",
        `${CIRCLE}/device/${a.publicKey}`,
      );
      expect(removed.body.kind).toBe("not_let_in");
      await sync(a);
      expect((await view(a)).state).toBe("in");

      const sent = await c.ask("POST", `${CIRCLE}/start-over/mail`);
      expect(sent.status).toBe(204);
      const mail = service.sent.findLast(
        (one) => one.email === email && one.purpose === "start-over",
      )!;
      const wrong = mail.otp === "000000" ? "111111" : "000000";
      expect(await startOver(wrong)).toBe("invalid_code");
      expect(await startOver(mail.otp)).toBe("done");
      expect(await view(c)).toMatchObject({ state: "in", code: null });
      expect((await view(c)).members).toHaveLength(1);
      expect(await keys(c)).toEqual(["from c"]);

      for (const host of [a, b]) {
        await sync(host);
        expect(await view(host)).toMatchObject({
          state: "signedOut",
          wasTurnedOut: true,
        });
        expect(host.read("circle.json")).not.toContain("sk-secret");
      }
      // They went with the account.
      expect(await keys(a)).toEqual([]);
      expect(await keys(b)).toEqual([]);
      await until("remote control to end", async () => {
        return (await a.remote()).ownerID === null;
      });
      const credential = await service.request("/v1/credentials", {
        token: first.token,
        body: { host: a.publicKey, client: b.publicKey },
      });
      expect(credential.status).toBe(401);

      await share(c, ["openai"]);

      // Back again, it needs a code, and gets the new keys.
      const back = await signIn(a, email);
      expect(back.view.state).toBe("waiting");
      expect((await approve(c, back.view.code!)).status).toBe(200);
      expect(await keys(a)).toEqual(["from c"]);
    });

    it.for([["publicKey"], ["address"]] as const)(
      "do not hand the key to a device that the service puts in between: %s",
      async ([field]) => {
        const proxy = await makeProxy();
        const [a, b] = await Promise.all([
          makeHost(proxy.url),
          makeHost(real.url),
        ]);
        await addKey(a, "from a");
        const { userId } = await signIn(
          a,
          `between-${field.toLowerCase()}@example.com`,
        );
        const { view: waiting } = await signIn(
          b,
          `between-${field.toLowerCase()}@example.com`,
        );
        const other = randomBytes(32).toString("base64url");

        proxy.evil = (path, answer) => {
          for (const one of answer?.waiting ?? []) one[field] = other;
          // It lets everything look fine.
          return path.endsWith("/answer") ? { status: 204 } : answer;
        };
        const res = await approve(a, waiting.code!);
        expect(res.status, field).not.toBe(200);
        proxy.evil = null;
        await sync(a);
        expect((await view(a)).members).toHaveLength(1);
        await a.remote("PUT");
        expect(await dial(a, userId)).toMatchObject({ reason: "not_let_in" });
      },
    );

    it("do not go back to an older box", async () => {
      const proxy = await makeProxy();
      // A box from the time when there was only a, with its key.
      let old: any;
      proxy.evil = (path, answer) => {
        if (path.includes("/box?") && answer.box) old ??= answer;
        return answer;
      };
      const { a } = await makePair("older@example.com", proxy.url);
      expect(old.version).toBe(2);
      proxy.evil = (path, answer) => (path.includes("/box?") ? old : answer);
      const before = await view(a);
      const res = await sync(a);
      expect(res.status).toBe(500);
      expect(before.members).toHaveLength(2);
      expect((await view(a)).members).toEqual(before.members);
      expect(await keys(a)).toEqual(["from a"]);
    });

    it("do not believe a new key that no device of theirs wrote", async () => {
      // What a stranger would write: a real box and a real letter, but of
      // another account.
      const other = await makePair("forger@example.com", real.url);
      await other.a.ask("DELETE", `${CIRCLE}/device/${other.b.publicKey}`);
      const { rows } = await service.pool.query(
        `select c.box, d.letter, d.address from circle c join circle_device d on d.user_id = c.user_id
         where c.user_id = $1`,
        [other.first.userId],
      );
      const [{ box, letter: text, address }] = rows;
      const believe = async (writer: "stranger" | "other" | "itself") => {
        const proxy = await makeProxy();
        const { a, b, first } = await makePair(
          `forged-${writer}@example.com`,
          proxy.url,
        );
        await a.remote("PUT");
        const from = {
          stranger: other.a.publicKey,
          other: b.publicKey,
          itself: a.publicKey,
        }[writer];
        const voucher = randomBytes(72).fill(0, 0, 7).toString("base64url");
        const letter = { from, text, address, vouchedBy: b.publicKey, voucher };
        proxy.evil = (path, answer) =>
          path.includes("/box?")
            ? { ...answer, epoch: 2, version: 9, box, letter }
            : answer;
        proxy.seen.length = 0;
        await sync(a);
        // Like a new device, it goes on with what is its own.
        expect(await view(a), writer).toMatchObject({
          state: "waiting",
          members: [],
        });
        expect(proxy.seen.some((line) => line.startsWith("PUT"))).toBe(false);
        for (const secret of [undefined, secretOf(b), secretOf(other.a)])
          expect(await dial(a, first.userId, secret)).toMatchObject({
            reason: "not_let_in",
          });
        // The service comes to its senses.
        proxy.evil = null;
        const { body } = await a.ask<View>("POST", `${CIRCLE}/code`, {});
        expect((await approve(b, body.code!)).status).toBe(200);
        expect((await view(a)).state).toBe("in");
        expect(await dial(a, first.userId, secretOf(b))).toMatchObject({
          type: "server_info",
        });
      };
      await Promise.all(
        (["stranger", "other", "itself"] as const).map(believe),
      );
    });

    it("let in no stranger, even if the service says that they are signed out", async () => {
      const proxy = await makeProxy();
      const { a, b, first } = await makePair("lie@example.com", proxy.url);
      await a.remote("PUT");
      expect(await dial(a, first.userId)).toMatchObject({
        reason: "not_let_in",
      });
      expect(await dial(a, first.userId, secretOf(b))).toMatchObject({
        type: "server_info",
      });
      proxy.evil = () => ({ status: 401, error: "unauthenticated" });
      await sync(a);
      expect((await view(a)).state).toBe("signedOut");
      await until("remote control to end", async () => {
        return (await a.remote()).ownerID === null;
      });
      // Not even if it then makes the computer lose its key.
      proxy.evil = (path, answer) =>
        path.includes("/box?")
          ? { ...answer, epoch: 5, version: 50, box: "AAAA", letter: null }
          : answer;
      await a.signIn(first);
      expect((await view(a)).state).toBe("waiting");
      expect(await a.remote("PUT")).toMatchObject({
        ownerID: null,
        listening: false,
      });
    });

    it("do not follow an answer into another account", async () => {
      const [a, b] = await Promise.all([
        makeHost(real.url),
        makeHost(real.url),
      ]);
      await addKey(a, "of the attacker");
      await signIn(a, "attacker@example.com");
      const victim = await signIn(b, "victim@example.com");
      const thirdProxy = await makeProxy();
      const c = await makeHost(thirdProxy.url);
      const { view: waiting } = await signIn(c, "victim@example.com");
      // The service passes the attacker's answer to c, code and all.
      const asking = await service.pool.query(
        `update circle_device set user_id = (select user_id from circle_device where public_key = $1)
         where public_key = $2 returning message`,
        [a.publicKey, c.publicKey],
      );
      expect(asking.rowCount).toBe(1);
      expect((await approve(a, waiting.code!)).status).not.toBe(200);
      const now = await view(c);
      expect(now.state).toBe("waiting");
      expect(now.accountID).toBe(victim.userId);
      expect(await keys(c)).toEqual([]);
    });
  },
);
