import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { defineConfig, loadEnv, type Plugin } from "vite";

/** Rebuilds src/cv/wasm/tracker.wasm from the hand-written .wat sources on startup and whenever they change. */
function wasmPlugin(): Plugin {
  const dir = resolve(import.meta.dirname, "src/cv/wasm");
  const build = () => {
    try {
      execFileSync(process.execPath, [resolve(dir, "build.mjs")], { stdio: "inherit" });
    } catch {
      console.error("[wasm] build failed");
    }
  };
  return {
    name: "cv-wasm",
    apply: "serve",
    buildStart: build,
    configureServer(server) {
      server.watcher.add(dir);
      server.watcher.on("change", (f) => {
        if (/\/wasm\/(0.*\.wat|layout\.mjs|spec\.mjs)$/.test(f)) {
          build();
          server.ws.send({ type: "full-reload" });
        }
      });
    },
  };
}

export default defineConfig(({ command, mode }) => {
  // Expose .env keys ONLY during local dev (`vite`), never in production builds.
  const devEnv = command === "serve" ? loadEnv(mode, process.cwd(), "") : {};
  return {
    base: "/schema/",
    plugins: [wasmPlugin()],
    define: {
      __DEV_GEMINI_API_KEY__: JSON.stringify(command === "serve" ? (devEnv.GEMINI_API_KEY ?? "") : ""),
      __DEV_ELEVENLABS_API_KEY__: JSON.stringify(command === "serve" ? (devEnv.ELEVENLABS_API_KEY ?? "") : ""),
      __DEV_FAL_API_KEY__: JSON.stringify(command === "serve" ? (devEnv.FAL_AI_API_KEY ?? "") : ""),
    },
    build: {
      rollupOptions: {
        input: {
          main: resolve(import.meta.dirname, "index.html"),
          printer: resolve(import.meta.dirname, "printer.html"),
          cv: resolve(import.meta.dirname, "cv.html"),
          card: resolve(import.meta.dirname, "card.html"),
          lucida: resolve(import.meta.dirname, "lucida.html"),
        },
      },
    },
  };
});
