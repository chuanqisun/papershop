import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";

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

/** Copies standalone interactive docs/*.html and presentation/ (excluding raw .mp4 sources) into dist/ for GitHub Pages. */
function staticPagesPlugin(): Plugin {
  const root = import.meta.dirname;
  return {
    name: "static-pages",
    apply: "build",
    closeBundle() {
      const distDir = resolve(root, "dist");

      // 1. Standalone interactive HTML experiments from docs/
      const docsSrc = resolve(root, "docs");
      const docsDst = resolve(distDir, "docs");
      mkdirSync(docsDst, { recursive: true });
      for (const file of readdirSync(docsSrc)) {
        if (file.endsWith(".html")) {
          cpSync(resolve(docsSrc, file), resolve(docsDst, file));
        }
      }

      // 2. Presentation deck + optimized WebP/GIF assets (exclude raw .mp4 sources)
      const presSrc = resolve(root, "presentation");
      const presDst = resolve(distDir, "presentation");
      mkdirSync(presDst, { recursive: true });
      cpSync(resolve(presSrc, "index.html"), resolve(presDst, "index.html"));
      cpSync(resolve(presSrc, "assets"), resolve(presDst, "assets"), {
        recursive: true,
        filter: (src) => !src.endsWith(".mp4"),
      });
    },
  };
}

export default defineConfig({
  base: "/papershop/",
  plugins: [wasmPlugin(), staticPagesPlugin()],
  build: {
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        template: resolve(import.meta.dirname, "template.html"),
        printer: resolve(import.meta.dirname, "printer.html"),
        cv: resolve(import.meta.dirname, "cv.html"),
        lucida: resolve(import.meta.dirname, "lucida.html"),
      },
    },
  },
});
