# Thinkite

> A desktop and mobile client for opencode — drive the agents on your Mac from your phone, peer-to-peer.

https://github.com/user-attachments/assets/88c80bd0-5623-41da-8a24-e018a3178936

<p align="center">
  <a href="https://thinkite.dev/mac"><img alt="Download for macOS" src="https://img.shields.io/badge/Download-macOS-000000?style=for-the-badge&logo=apple&logoColor=white" /></a>
  <a href="https://thinkite.dev/ios"><img alt="iOS via TestFlight" src="https://img.shields.io/badge/iOS-TestFlight-0D96F6?style=for-the-badge&logo=apple&logoColor=white" /></a>
</p>

<p align="center">
  <img alt="platform: macOS + iOS" src="https://img.shields.io/badge/platform-macOS%20%2B%20iOS-black" />
  <img alt="license: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-blue" />
  <img alt="status: early" src="https://img.shields.io/badge/status-early-orange" />
</p>

**Thinkite is a Mac app and an iPhone app for [opencode](https://opencode.ai) sessions.** Work at your desk in the desktop app, then pick the same session up on your phone: start tasks, answer the agent's questions, approve permissions, and steer a running turn. The phone connects to your Mac **directly, peer-to-peer** over an encrypted [iroh](https://www.iroh.computer/) QUIC link, so your prompts, code, and diffs travel only between your own devices.

---

## Features

- **One session, every client** — Thinkite talks to the same local opencode service as OpenCode Desktop and the TUI, so a turn started in any of them streams live in all the others.
- **Start and steer from your phone** — pick any folder on your Mac, start a session, and send follow-ups while the agent is still working.
- **Answer the agent from anywhere** — questions and permission requests appear as cards on the phone and the desktop; answer from whichever is closer.
- **Preview your Mac's localhost on your phone** — when the agent starts a dev server, tap the `localhost` link in its reply and the page opens on your iPhone at the same address, over the same encrypted link, while the app is open.
- **Your real browser, in the app** — the browser panel streams tabs of the Chrome or Edge you already use, signed in as you are there, and the agent can work in those same tabs.
- **Peer-to-peer & private** — the phone dials your Mac by its public key over end-to-end encrypted QUIC, roaming between Wi-Fi and cellular. A public relay is used only when NAT blocks a direct path, and it only ever forwards encrypted bytes.
- **Any model** — use any provider opencode supports; add one with an API key in Settings, and pick the model and reasoning effort per session on either device.
- **A full desktop workspace** — transcript, multiple terminals per session, the branch diff, your own browser in a panel, session info cards (environment, context, changes, cost including subagents), subagents that open as sessions of their own, and revert / redo / fork for prompts.
- **Real mobile rendering** — markdown that is both selectable and syntax-highlighted, fast syntax-highlighted diffs, and the images tools return.
- **Catches up after a drop** — lose the connection mid-reply and the transcript returns to the current state as soon as you reconnect.

---

## Your real browser, in the app

https://github.com/user-attachments/assets/c024677b-e949-4d58-95a0-46c5bc038e26

The browser panel shows tabs of the Chrome or Edge you already use. A small extension streams the page into the panel and carries your clicks and typing back, so there is no second browser, no new profile, and nothing to sign in to again.

- **Yours to use** — open a page from the panel's address bar, or drag a tab of your own into the browser's 🪁 Thinkite tab group to bring it in. Only the tabs in that group reach the app.
- **The agent's to use, too** — the agent works in the same tabs through its `thinkite_browser_*` tools (open, read, click, fill, type, press keys, pick from a list, run a script, wait), so what it does happens on the page you are looking at.
- **The same page, not a copy** — a click in the panel lands in your real tab, and what the agent changes there is what you see. Dialogs, dropdown lists and file pickers a page opens are drawn in the panel.

It needs the Thinkite extension: see [Browser extension](#browser-extension-optional) below.

---

## How it works

```
                      account service: sign-in, your list of Macs,
                      and a short-lived credential for each connection
   ┌──────────────┐                                                   ┌──────────────────────────┐
   │   iOS app    │                                                   │  Thinkite for Mac        │
   │  (Expo / RN) │ ◄════════ iroh QUIC (P2P, end-to-end) ══════════► │  daemon ──► opencode     │
   └──────────────┘   HTTP/SSE to opencode + a small RPC for git      │  desktop app (Electron)  │
                      direct paths preferred, relays as fallback      └──────────────────────────┘
                                                                         ▲
                                                 OpenCode Desktop / TUI ─┘  (same opencode service)
```

opencode runs the agents. On your Mac it runs as a shared local service (`opencode serve --service`) that every opencode client attaches to, and Thinkite starts it when a task needs it if nothing is running yet.

The **daemon** inside the Mac app is the phone's way in. It holds the Mac's identity, accepts the phone's iroh connection while remote control is on, carries its HTTP and event-stream requests to the opencode service, and answers a small RPC for git status, diffs, and the folder picker. Sessions, prompts, and transcripts are opencode's own.

The **desktop app** and the **iOS app** share one client data layer, `@thinkite/client`, built on opencode's official client.

### Under the hood

- **An account for finding, not for relaying** — the [account service](packages/account) keeps your list of Macs by Ed25519 public key, and that key *is* a Mac's QUIC endpoint identity, so the TLS handshake itself proves the phone reached the right one. To get in, the phone presents a credential the service signed for that phone and that Mac, good for ten minutes; the Mac checks it offline. Your sessions never pass through the service.
- **opencode over iroh** — the daemon carries opencode's HTTP API on its own ALPN (`thinkite/http/1`), and the phone reaches it through [`react-native-iroh-ffi`](https://www.npmjs.com/package/react-native-iroh-ffi), our React Native binding for iroh, using opencode's API as if it were local.
- **One store for two apps** — `@thinkite/client` mirrors opencode's own client data layer in TanStack Store atoms: streaming deltas are folded into the transcript and committed once per frame, prompts show instantly and roll back if the send fails, and every reconnect re-reads the sessions and their newest messages.
- **Native transcript on the phone** — prose renders as native, selectable attributed text with native syntax highlighting ([`react-native-enriched-markdown`](https://github.com/software-mansion/enriched-markdown)), virtualized with [Legend List](https://legendapp.com/open-source/list/).
- **Pre-warmed diff view** — a resident WebView hosting [`@pierre/diffs`](https://diffs.com) stays warm behind a native bottom sheet, so tool diffs open in well under a second.

---

## Security & privacy

- **End-to-end encryption.** Phone traffic rides an iroh QUIC connection (TLS 1.3) between your two devices; each side's Ed25519 key is verified in the handshake.
- **The relay can't read your data.** When NAT blocks a direct path, iroh's public relays forward already-encrypted QUIC packets, and the connection moves to a direct path as soon as one appears.
- **Only your account gets in.** The Mac accepts connections only while **Allow remote control** is on, and only from devices signed in to the same account. Without an account everything else on the Mac works as before. You can see and revoke your devices in **Settings › Account** on the Mac.
- **The browser extension talks only to your Mac.** It connects to the Thinkite app on `127.0.0.1` and to nothing else, and it holds only the tabs in the Thinkite tab group. What the agent reads from a page goes to your model provider like any other tool result, so keep a tab you would not show the agent out of that group.
- **Your keys stay on your Mac.** opencode stores provider API keys on your Mac; the phone never needs them.

---

## Getting started

**Prerequisites**

- macOS on Apple Silicon
- [opencode](https://opencode.ai) 2.1 or later, installed where your login shell can find it (or OpenCode Desktop running)
- An iPhone

**Install**

1. **[Download Thinkite for macOS](https://thinkite.dev/mac)** and drag it to Applications.
2. Launch Thinkite. It stays in your menu bar and opens its main window.
3. If opencode has no provider set up yet, add one in **Settings › Providers** with an API key.
4. **[Get the iOS app](https://thinkite.dev/ios)** (TestFlight).
5. On the Mac, open **Settings › Account**, sign in with your email, and switch on **Allow remote control**.
6. Sign in to the iOS app with the same email. It opens your Mac by itself.
7. Pick a project folder on either device and start prompting.

### Browser extension (optional)

The browser panel needs the Thinkite extension in Chrome or Edge (125 or later). It is not in the Chrome Web Store yet, so for now you load it by hand:

1. Download **[thinkite-browser-extension.zip](https://github.com/thinkite/thinkite/releases/latest/download/thinkite-browser-extension.zip)** from the latest release and unzip it. (From a clone of this repository, the folder is `packages/browser-extension`.)
2. Open `chrome://extensions` (`edge://extensions` in Edge) and turn on **Developer mode**.
3. Click **Load unpacked** and choose the unzipped folder.
4. Open the browser panel in Thinkite and enter an address. The extension connects by itself.

To hand over a page you already have open, a half-filled form for example, click the Thinkite button in the browser's toolbar (pin it there first). Click again to take it back.

While a tab is in the panel, the browser shows a bar saying that "Thinkite Browser" started debugging it. That is how the extension reads the page; cancelling the bar takes the tab out of the panel.

An extension loaded this way does not update itself. After updating Thinkite, download the zip again, replace the folder's contents, and press the reload arrow on the extension's card.

---

## Project structure

This is a bun monorepo:

| Package | What it is |
|---|---|
| `packages/app` | iOS app — Expo / React Native |
| `packages/desktop` | Mac app — Electron + Vite + React; window, menu bar, terminals, sign-in, updates |
| `packages/browser-extension` | Chrome / Edge extension (Manifest V3) — streams the tabs of the Thinkite tab group to the Mac app and carries input and the agent's commands back |
| `packages/server` | The agent server of the next version, in Rust — replaces opencode; the Mac app brings it along |
| `packages/client` | Client of the server, transcript reducers, and the TanStack Store data layer shared by both apps |
| `packages/account` | Account service — email sign-in, the list of Macs, connect credentials (Hono, Better Auth, Postgres) |
| `packages/protocol` | Wire protocol between a Mac and the devices that connect to it — zod schemas, version negotiation, framing |
| `packages/web` | Pages of app.thinkite.dev (Vite, React) |
| `packages/website` | Landing page (Astro) |

---

## Development

```bash
# prerequisites: bun >= 1.3, Node >= 24 (vitest/tsc/eas run on node), opencode >= 2.1
bun install
bun run --cwd packages/desktop server   # the server, with Rust (rustup)

bun run typecheck
bun run test         # vitest (on node)

# run the desktop app in dev (Vite HMR)
bun run --cwd packages/desktop dev

# run the iOS app
cd packages/app && bun run ios
```

---

## Tech stack

TypeScript · opencode 2 (`@opencode/client`) · iroh (QUIC P2P) · Electron · React · React Native (Expo) · TanStack Store / Query / Router · Legend List · `@pierre/diffs` · xterm.js · Chrome DevTools Protocol · Playwright · zod

---

## Status

Thinkite is early and under active development (0.6.0). Signing in, starting and steering sessions from the phone, question and permission cards, diffs, terminals, the browser panel, and live sync with opencode's own clients work today on macOS (Apple Silicon) and iOS. Expect rough edges; interfaces may change.

---

## FAQ

**Which models can I use?**
Any provider opencode supports. Usage is billed by that provider, the same as using opencode directly.

**Do I need OpenCode Desktop?**
No. Thinkite only needs the opencode CLI (2.1 or later). If OpenCode Desktop or the TUI is already running a service, Thinkite uses that one, and all of them see the same sessions.

**Is it macOS-only?**
The Mac app currently targets macOS on Apple Silicon. The mobile app is iOS.

---

## License

[Apache-2.0](LICENSE)

---

## Acknowledgments

Built on [opencode](https://opencode.ai). Diff and code rendering is powered by [`@pierre/diffs`](https://diffs.com).

> **Disclaimer:** Thinkite is an independent, open-source project. It is not affiliated with, endorsed by, or sponsored by the opencode project or any model provider.
