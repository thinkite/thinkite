import { fileURLToPath } from "node:url";
import { lingui } from "@lingui/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import { tanstackRouter } from "@tanstack/router-plugin/vite";
import react from "@vitejs/plugin-react";
import electron from "vite-plugin-electron/simple";
import { defineConfig, type Plugin } from "vite-plus";
import pkg from "./package.json" with { type: "json" };

// Anything resolved through `dependencies` is left as a runtime require()
// instead of being inlined into dist-electron/index.js (menubar's recipe).
// Native modules must NOT be bundled — the bundler rewrites the .node require
// path and the binary can't be found. Bun's hoisted linker puts every name
// where Node can resolve it.
const externalDeps = Object.keys(pkg.dependencies ?? {});

// Pierre diffs ships two highlighter backends and picks one at runtime with
// dynamic imports. Every Pierre surface here runs `preferredHighlighter:
// "highlights"`, so the shiki backend never loads — but the bundler still
// emits it with every shiki grammar and theme as lazy chunks, twice (page
// and worker): dist/ was 19.0 MB in 534 files, 3.9 MB in 111 without them.
// Build-only: this swaps the shiki backend, its TextMate theme catalog and
// any shiki import from inside diffs for a module that fails on import, so
// a stray `preferredHighlighter: "shiki"` errors loudly instead of
// rendering plain.
const SHIKI_STUB = "\0pierre-shiki-stub";
function stripPierreShiki(): Plugin {
  return {
    name: "thinkite:strip-pierre-shiki",
    apply: "build",
    enforce: "pre",
    resolveId(source, importer) {
      if (!importer?.includes("/@pierre/diffs/dist/")) return null;
      const backend =
        source === "./backends/shiki.js" ||
        /^\.\/shiki-[\w-]+\.js$/.test(source);
      // The TextMate theme catalog, which only the shiki path reads; it
      // imports shiki itself.
      const textmate = source === "@pierre/theming/themes";
      return backend || textmate || /^(shiki|@shikijs\/)/.test(source)
        ? SHIKI_STUB
        : null;
    },
    load(id) {
      if (id !== SHIKI_STUB) return null;
      return 'throw new Error("Thinkite strips Pierre\'s shiki backend; use preferredHighlighter: \\"highlights\\"");';
    },
  };
}

/** Lingui's macros and catalogs. A text without its translation fails the
 *  build, and shows in English while developing. */
const texts = (isBuild: boolean) =>
  lingui({
    macroTransform: true,
    failOnMissing: isBuild,
    cwd: import.meta.dirname,
  });

export default defineConfig(({ command }) => ({
  plugins: [
    tanstackRouter({ target: "react", autoCodeSplitting: true }),
    react(),
    texts(command === "build"),
    tailwindcss(),
    stripPierreShiki(),
    // Orchestration is INVERTED vs the electrobun era: `vite` is the one
    // dev command — this plugin bundles server/index.ts, spawns Electron
    // with VITE_DEV_SERVER_URL in its env once the dev server is up, and
    // rebuild+restarts Electron on main-process changes (renderer changes
    // stay plain HMR). The old in-main probe/spawn dance is gone; main
    // just reads the env var. No preload: the renderer talks to main over
    // the loopback server, not IPC.
    electron({
      main: {
        entry: "server/index.ts",
        vite: {
          plugins: [texts(command === "build")],
          build: {
            rolldownOptions: { external: ["electron", ...externalDeps] },
          },
        },
      },
    }),
  ],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
    // The workspace hoists one react (pinned by the Expo app) while a
    // dependency's peer range can pull a nested copy — two React instances
    // break hooks. Always bundle exactly one.
    dedupe: ["react", "react-dom"],
  },
  // Pierre's worker.js is an ES module — the official docs call out that
  // Vite's `?worker` build needs format "es" (the iife default can't wrap
  // module workers). Chromium-only target now, es stays safe.
  worker: { format: "es", plugins: () => [stripPierreShiki()] },
  // Prebundle Pierre's entries (incl. the ?worker subpath) — t3code's setup;
  // avoids dev-time optimizer misses on the multi-entry exports map.
  optimizeDeps: {
    include: ["@pierre/diffs", "@pierre/diffs/react"],
  },
  server: {
    port: 5183,
    strictPort: true,
    // Backend routes live on server/index.ts's fixed port; the renderer
    // uses relative URLs, so the dev server forwards them.
    proxy: {
      "/rpc": { target: "http://127.0.0.1:5199", ws: true },
      // Only the panel's socket comes this way; the extension and the
      // agent's client connect to the server's port itself.
      "/browser": { target: "http://127.0.0.1:5199", ws: true },
      "/api": { target: "http://127.0.0.1:5199" },
    },
  },
}));
