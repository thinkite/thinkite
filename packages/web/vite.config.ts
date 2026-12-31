import { join } from "node:path";
import { lingui } from "@lingui/vite-plugin";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [
    react(),
    // The pages are in English alone: the desktop app's components keep
    // their texts, so that nothing loads its catalogs.
    lingui({
      cwd: join(import.meta.dirname, "../desktop"),
      macroTransform: { macro: { descriptorFields: "message" } },
    }),
    tailwindcss(),
  ],
  resolve: {
    // The desktop app's components.
    alias: { "@": join(import.meta.dirname, "../desktop/src") },
  },
  build: {
    rolldownOptions: {
      // One file for each page that has to open fast by itself. Cloudflare
      // serves device.html as `/device`.
      input: { device: join(import.meta.dirname, "device.html") },
    },
  },
});
