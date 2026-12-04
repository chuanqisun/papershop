import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  base: "/schema/",
  build: {
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, "index.html"),
        printer: resolve(import.meta.dirname, "printer.html"),
      },
    },
  },
});
