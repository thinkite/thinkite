const { existsSync } = require("node:fs");
const { dirname, join } = require("node:path");

// electron-builder config, harvested from the menubar app's electron-builder.cjs
// with four desktop-specific inversions (marked DESKTOP below). CJS (.cjs) on
// purpose: this package is type:module, so a plain .js would load as ESM.
//
// Signing is auto-discovered from the keychain (the Developer ID Application
// cert) — no `identity` pin, so a machine without the cert just builds unsigned
// (warns) instead of failing. Notarization is GATED on the App Store Connect
// API-key env so quick local `package` builds stay fast (sign-only) and only
// the release path (env set: APPLE_API_KEY / _KEY_ID / _ISSUER) uploads to
// Apple's notary. Same script, env decides.
const notarize = Boolean(process.env.APPLE_API_KEY);

// The server that comes with the app (packages/server; server/index.ts
// starts it). THINKITE_SERVER names another build of it.
const server =
  process.env.THINKITE_SERVER ??
  join(__dirname, "../server/target/release/thinkite");
if (!existsSync(server)) {
  throw new Error(`${server} is not there: cargo build --release --locked`);
}

// The agent's browser lies next to the server.
const browser = join(dirname(server), "blood-browser");
if (!existsSync(browser)) {
  throw new Error(
    `${browser} is not there: packages/server/get-browser.sh darwin-arm64 ${dirname(server)}`,
  );
}

/** @type {import("electron-builder").Configuration} */
module.exports = {
  appId: "dev.thinkite.desktop",
  productName: "Thinkite",
  // devDep range is ^x — electron-builder needs the exact release to fetch
  // matching platform binaries; read it off the installed package so it can
  // never drift from node_modules.
  electronVersion: require("electron/package.json").version,
  directories: {
    // CRITICAL: vite emits the renderer to dist/. electron-builder's default
    // output is also `dist` and it WIPES the output dir first — send artifacts
    // to release/ instead. buildResources = build/ (icon.icns +
    // entitlements.mac.plist live there, tracked in git).
    output: "release",
    buildResources: "build",
  },
  // Production node_modules are collected automatically; this filter scopes
  // app source (dist = renderer, dist-electron = main bundle, assets = tray
  // icon; the main resolves all three via app.getAppPath(), and Electron's
  // asar-patched fs makes the http server's readFile work from inside the
  // archive). v27 (alpha.11) nests the copy lists under `fileOptions`.
  fileOptions: {
    files: [
      "dist/**/*",
      "dist-electron/**/*",
      "assets/**/*",
      "package.json",
      // TypeScript sources, declarations and source maps in dependencies
      // never load at runtime (effect alone ships 20 MB of src/*.ts).
      "!**/node_modules/**/*.{ts,mts,cts,map}",
    ],
    extraResources: [
      { from: server, to: "thinkite" },
      { from: browser, to: "blood-browser" },
      {
        from: join(dirname(server), "LICENSE-blood-browser"),
        to: "LICENSE-blood-browser",
      },
      { from: "../server/LICENSE-opencode", to: "LICENSE-opencode" },
    ],
  },
  // Prebuilt N-API modules; don't rebuild native modules against Electron
  // (v27: `npmRebuild` moved into `nativeModules`).
  nativeModules: {
    npmRebuild: false,
  },
  // Chromium UI locale packs: en only (−47MB installed). Engine-generated
  // strings (form-validation bubbles etc.) become English; text RENDERING is
  // unaffected (icudtl.dat + system fonts stay). Renderer content is ours.
  electronLanguages: ["en"],
  // Written into the packaged Electron: no other program can use Thinkite,
  // its name and its permissions, to run code of its own.
  electronFuses: {
    runAsNode: false,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    onlyLoadAppFromAsar: true,
  },
  // How the browser opens the app once a sign-in there is done (server/index.ts).
  protocols: { name: "Thinkite", schemes: ["thinkite-desktop"] },
  mac: {
    category: "public.app-category.developer-tools",
    target: [
      { target: "dmg", arch: ["arm64"] },
      { target: "zip", arch: ["arm64"] }, // required by electron-updater
    ],
    // electron-builder's own placeholder syntax, not a JS template
    artifactName: "${productName}-${version}-${arch}.${ext}",
    // v27 consolidates all signing options under `sign` (mirrors win.sign);
    // gatekeeperAssess is removed entirely in v27 (notarytool era).
    sign: {
      hardenedRuntime: true,
      entitlements: "build/entitlements.mac.plist",
      entitlementsInherit: "build/entitlements.mac.plist",
    },
    // The languages of locales/: macOS then puts its own items in our menus,
    // and its file dialogs, in the user's language too. (Chromium's packs
    // above have no say in that.)
    extendInfo: { CFBundleLocalizations: ["en", "zh_CN"] },
    // DESKTOP inversion #3: no LSUIElement — this is a real windowed app
    // with a Dock icon; tray residency comes from window-all-closed no-op,
    // not from agent-app status.
    notarize,
  },
  // DESKTOP addition #4: lzma DMG (our upstream PR electron-builder#10018,
  // landed in 27.0.0-alpha.6) — smallest hdiutil format, macOS 10.15+ only
  // (Electron 44+ needs macOS 13+ anyway). Prior ladder: UDZO 124MB/5.3s →
  // ULFO 113MB/4.3s. v27 also flips the volume filesystem default HFS+ →
  // APFS (mount on 10.13+, again subsumed by Electron's floor).
  dmg: {
    format: "ULMO",
  },
  // electron-updater feed. The packaged app's embedded app-update.yml bakes in
  // whatever is set at BUILD time:
  //  - default: GitHub Releases (latest-mac.yml + .blockmap published as release
  //    assets; electron-updater polls the latest PUBLISHED release anonymously —
  //    this is why drafts are the release pipeline's safety gate).
  //  - SIDECODE_UPDATE_URL: generic-provider override for pointing a local test
  //    build at a static server (e.g. `npx serve release/`).
  // `releaseType: "draft"` means CI's `--publish always` creates a DRAFT release;
  // installed apps only see it once it's manually published.
  //
  // v27 (alpha.10) fails a publishing build unless latest-mac.yml is signed
  // (Ed25519, key from ELECTRON_BUILDER_UPDATE_SIGN_KEY). The app's
  // electron-updater 6 doesn't check that signature, and once a release
  // embeds the public key its installs refuse unsigned manifests for good,
  // so adopting it is a release-line decision: unsigned until then.
  updateManifest: false,
  publish: process.env.SIDECODE_UPDATE_URL
    ? {
        provider: "generic",
        url: process.env.SIDECODE_UPDATE_URL,
        channel: "latest",
      }
    : {
        provider: "github",
        owner: "thinkite",
        repo: "thinkite",
        releaseType: "draft",
      },
};
