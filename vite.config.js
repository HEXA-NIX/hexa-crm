import { defineConfig } from "vitest/config";
import { sveltekit } from "@sveltejs/kit/vite";
import adapter from "@sveltejs/adapter-node";
import adapterStatic from "@sveltejs/adapter-static";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";
import tailwindcss from "@tailwindcss/vite";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [
    tailwindcss(),
    sveltekit({
      alias: {
        $lib: "src/lib",
      },
      preprocess: vitePreprocess(),
      adapter:
        process.env.CLOUDFLARE_BUILD === "1"
          ? adapterStatic({ fallback: "index.html", strict: false })
          : adapter(),
      prerender: {
        handleUnseenRoutes: "ignore",
      },
      // Route-aware CSRF/Origin enforcement lives in src/hooks.server.ts:
      // cookie-authenticated endpoints (/api/storage/google-drive/*) and
      // non-API mutations require strict same-origin across all content types,
      // while Bearer/HMAC/token APIs (/api/rpc, /api/v1/*, /api/whatsapp/*, /api/ai/*)
      // accept headless and Tauri cross-origin requests.
      csrf: {
        trustedOrigins: ["*"],
      },
    }),
  ],
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
  test: {
    include: ["src/**/*.{test,spec}.{js,ts}"],
  },
});
