// Builds the Projects page (app/) into one self-contained HTML file, src/generated/app.txt, which
// the Worker serves as the page's iframe: the frame has no network, so everything is inlined.
// Follows upstream's gatekeeper-scheduler/vite.app.config.ts, without its error reporting.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig, type Plugin } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const packageDirectory = dirname(fileURLToPath(import.meta.url));

const emitAppText: Plugin = {
  name: "emit-app-text",
  closeBundle() {
    // A Worker bundle must stay within Latin-1, as upstream's release build requires. Terser keeps
    // the script ASCII; the stylesheet gets CSS escapes, which mean the same in a selector or a
    // string (Tailwind writes `after:content-['…']` both ways).
    const html = readFileSync(resolve(packageDirectory, "dist-app", "app", "index.html"), "utf8")
      .replace(/<style[^>]*>[\s\S]*?<\/style>/g, (style) =>
        // oxlint-disable-next-line no-control-regex -- the class is every character above Latin-1.
        style.replace(/[^\u0000-\u00ff]/gu, (char) => `\\${char.codePointAt(0)!.toString(16)} `));
    // oxlint-disable-next-line no-control-regex -- the class is every character above Latin-1.
    const outside = html.match(/[^\u0000-\u00ff]/u);
    if (outside) throw new Error(`The Projects page holds ${outside[0]}, outside its stylesheet, above U+00FF.`);
    const output = resolve(packageDirectory, "src", "generated", "app.txt");
    const contents = "<!-- Generated from packages/gatekeeper-projects/app. Do not edit. -->\n" + html;
    if (existsSync(output) && readFileSync(output, "utf8") === contents) return;
    mkdirSync(dirname(output), { recursive: true });
    writeFileSync(output, contents);
  },
};

export default defineConfig({
  plugins: [react(), tailwindcss(), viteSingleFile(), emitAppText],
  build: {
    outDir: "dist-app",
    emptyOutDir: true,
    minify: process.env.GATEKEEPER_APP_UNMINIFIED === "true" ? false : "terser",
    // ASCII only: a Worker bundle holding a character above U+00FF is refused by upstream's
    // release build, and would be stored two bytes per character.
    terserOptions: { compress: { passes: 2 }, format: { comments: false, ascii_only: true } },
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    rollupOptions: { input: "app/index.html" },
  },
});
