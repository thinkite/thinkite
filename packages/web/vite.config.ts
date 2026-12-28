import { join } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite-plus";

export default defineConfig({
  plugins: [react(), tailwindcss()],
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
