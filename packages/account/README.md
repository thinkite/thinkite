# @thinkite/account

The Thinkite account service. It does seven things:

- **Sign-in** by email and a six-digit code ([Better Auth](https://www.better-auth.com), under `/api/auth`). An unknown address becomes a new account. There are no passwords.
- **The list of computers** an account can reach. A computer adds itself when it gets into the account and leaves when it signs out.
- **Adding a computer without a screen**: `thinkite login` gets a code, and somebody signed in allows it on the page `app.thinkite.dev/device`. The computer is put on the list and learns which account that is, but gets no session (`src/pairing.ts`). The page is in [`packages/web`](../web), the only other site that may ask this service from a browser (`WEB_URL`).
- **The box** with the API keys that the devices of an account share, and the messages by which a new device gets in (`src/circle.ts`). Only devices with its key may change it, or somebody with a code from the user's email who starts over (`src/mailed-code.ts`). The service cannot open the box: [how that works](../server/CODE.md#the-same-keys-on-all-devices).
- **The list of devices** the account is signed in on, each of which can be signed out from another. Phones have a session. A computer has none: it signs its requests with its own key (`requestMessage` in `src/circle.ts`), whether the user signed in with the app or `thinkite login`.
- **Notifications** to iPhones and Macs through Apple's push service, when a device asks to be let in (`src/push.ts`). They hold the name and the public key of that device, which Apple can read. Without `APNS_KEY` there are none; in development they are printed in the terminal, as `xcrun simctl push` takes them.
- **Connect credentials**: short-lived tokens, signed with the service's own Ed25519 key, that a computer checks offline before it lets a device in.

The routes and their types are in [`@thinkite/protocol`](../protocol/src/account.ts), except those for codes, which only the page and `packages/server/src/remote/command.rs` use, and those for the box, which `packages/server/src/sharing/service.rs` uses. The service is a standard `fetch` handler (Hono) on Postgres; `src/function.ts` is the entry point for Neon Functions.

## Run it locally

Nothing here needs a Neon, Resend or any other account. You need Docker.

```bash
bun run setup     # writes .env.local with fresh secrets, prints the service's public key
bun run db:up     # Postgres 19 in Docker, on 127.0.0.1:54319
bun run migrate   # creates the tables
bun run dev       # serves http://localhost:8787 with hot reload
```

With `EMAIL_MODE=console` (what `setup` writes) verification codes are printed in the `dev` terminal instead of being emailed.

For a Thinkite server on this computer to use this service, start it, or the app that starts it, with `THINKITE_ACCOUNT_URL=http://localhost:8787` and the `THINKITE_ACCOUNT_KEYS=…` line that `setup` prints.

## Tests

Tests that need Postgres are skipped unless `ACCOUNT_TEST_DATABASE_URL` is set. With the database from `db:up` running:

```bash
bun run test:db
```

Each test file works in its own schema and drops it afterwards. `login.e2e.test.ts` signs the real server in and out. `circle.e2e.test.ts` has several servers share keys, also through a service that cheats, and `phone.e2e.test.ts` in [`packages/app`](../app) adds the phone, with a credential issued over HTTP and an iroh handshake. Whom the server refuses is in `packages/server/conformance/remote.ts`.

## Limits on verification emails

Better Auth's own: 3 requests a minute per IP address on the send route, and the same on the sign-in route. A code is void after 3 wrong tries. An address gets 5 codes of each kind an hour (`src/mailed-code.ts`).

Codes for computers have no limit per IP address, only one for all: 1000 may wait at a time, each for 15 minutes.

## The account for App Review

Apple's reviewers can't read a code sent to an inbox. With `REVIEW_EMAIL` and `REVIEW_CODE` set, that one address always gets that code and no email; every other address works as usual. The pair goes into App Store Connect as user name and password. A fixed code can be guessed, so no computer that matters may be signed in to this account. If a reviewer deletes it, the next sign-in creates it again.

## Deploying

The service runs as a Neon Function at `account.thinkite.dev`, described by `neon.ts`. `bun run deploy` publishes it with the values in `.env.production`, which is not committed. The database address is not among them: Neon supplies it. A change to the tables needs `src/bin/migrate.ts` run against the production database first.

`.env.example` lists what a deployment needs. Two values deserve care:

- `CONNECT_SIGNING_KEY` is the root of who may connect to users' computers. Its public half is built into the server (`SERVICE_KEY` in `packages/server/src/remote`).
- `CLIENT_IP_HEADER` must name a header the hosting platform sets itself. The limits on tries by one IP address go by it: if clients can set the header they can sidestep it, and if the header is missing every client shares one bucket. Neon overwrites `x-forwarded-for`, the default (checked 2026-12-25, on its own address and on the custom domain).
