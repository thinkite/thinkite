# @thinkite/account

The Thinkite account service. It does seven things:

- **Sign-in** by email and a six-digit code ([Better Auth](https://www.better-auth.com), under `/api/auth`). An unknown address becomes a new account. There are no passwords.
- **Sign-in with Google or Apple**, in a browser that the app or the page opens (`src/browser-sign-in.ts`). It leads to the account of the same address. The browser goes back with a code that works once, for two minutes, and only for the app that asked. They tell the service the address and nothing else. Their tokens are not kept, except the one from Apple that ends the sign-in there when the account is deleted (`src/apple.ts`). Somebody who hides their address at Apple gets one that Apple forwards, and so an account of its own. Without `GOOGLE_CLIENT_ID` or `APPLE_KEY` that way is not there.
- **The list of computers** an account can reach. A computer adds itself when the user signs in there and leaves when they sign out.
- **Adding a computer without a screen**: `thinkite login` gets a code, and somebody signed in allows it on the page `app.thinkite.dev/device`. The computer is put on the list and learns which account that is, but gets no session (`src/pairing.ts`). The page is in [`packages/web`](../web), the only other site that may ask this service from a browser (`WEB_URL`).
- **The list of devices** the account is signed in on, each of which can be signed out from another. Phones have a session. A computer has none once it is in: it signs its requests with its own key (`src/device-key.ts`), whether the user signed in with the app or `thinkite login`.
- **Telling of a sign-in**: whoever is signed in can control the account's computers, so each new sign-in is told to its other devices, through Apple's push service (`src/sign-in-notice.ts`, `src/push.ts`). Apple can read these notifications. They hold the name of the new device. Without `APNS_KEY` there are none; in development they are printed in the terminal, as `xcrun simctl push` takes them.
- **Connect credentials**: short-lived tokens, signed with the service's own Ed25519 key, that a computer checks offline before it lets a device in.

The routes and their types are in [`@thinkite/protocol`](../protocol/src/account.ts), except those for `thinkite login`, which only the page and `packages/server` use. The service is a standard `fetch` handler (Hono) on Postgres; `src/function.ts` is the entry point for Neon Functions.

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

Each test file works in its own schema and drops it afterwards. `login.e2e.test.ts` signs the real server in and out. Whom the server refuses is in `packages/server/conformance/remote.ts`.

## Limits on verification emails

Better Auth's own: 3 requests a minute per IP address on the send route, and the same on the sign-in route. A code is void after 3 wrong tries. An address gets 5 codes of each kind an hour (`src/mailed-code.ts`).

Of the computers that wait for `thinkite login` there may be 10 for each IP address and 10,000 in all, each for 15 minutes.

## The account for App Review

Apple's reviewers can't read a code sent to an inbox. With `REVIEW_EMAIL` and `REVIEW_CODE` set, that one address always gets that code and no email; every other address works as usual. The pair goes into App Store Connect as user name and password. A fixed code can be guessed, so no computer that matters may be signed in to this account. If a reviewer deletes it, the next sign-in creates it again.

## Deploying

The service runs as a Neon Function at `account.thinkite.dev`, described by `neon.ts`. `bun run deploy` publishes it with the values in `.env.production`, which is not committed. The database address is not among them: Neon supplies it. A change to the tables needs `src/bin/migrate.ts` run against the production database first.

`.env.example` lists what a deployment needs. Two values deserve care:

- `CONNECT_SIGNING_KEY` is the root of who may connect to users' computers. Its public half is built into the server (`SERVICE_KEY` in `packages/server/src/remote`).
- `CLIENT_IP_HEADER` must name a header the hosting platform sets itself. The limits on tries by one IP address go by it: if clients can set the header they can sidestep it, and if the header is missing every client shares one bucket. Neon overwrites `x-forwarded-for`, the default (checked 2026-12-25, on its own address and on the custom domain).
