import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { randomBytes } from "node:crypto";
import { resolve } from "node:path";

const developmentNonce = randomBytes(18).toString("base64");
export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin({ exclude: ["@simflow/daemon", "@simflow/adapters", "@simflow/db", "@simflow/worktree", "@simflow/protocol"] })],
    build: {
      rollupOptions: {
        input: {
          index: resolve(__dirname, "src/main/index.ts"),
          daemon: resolve(__dirname, "src/main/daemon.ts"),
        },
        external: ["better-sqlite3", "ws"],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    root: resolve(__dirname, "src/renderer"),
    build: {
      rollupOptions: {
        input: resolve(__dirname, "src/renderer/index.html"),
      },
    },
    plugins: [react(), tailwindcss(), {
      name: "renderer-dev-csp",
      apply: "serve",
      config: () => ({ html: { cspNonce: developmentNonce } }),
      transformIndexHtml: (html) => html.replace("script-src 'self'", `script-src 'self' 'nonce-${developmentNonce}'`)
        .replace("connect-src 'self'", "connect-src 'self' ws://localhost:* ws://127.0.0.1:* ws://[::1]:*"),
    }],
  },
});
