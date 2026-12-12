import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

// Vite settings shared by every widget. scripts/build-widgets.ts runs one
// build per widget folder (widgets/<name>/index.html is the entry), because a
// single-file build has exactly one entry page.
//
// Why one self-contained HTML file per widget: the host (Claude, ChatGPT)
// renders a widget in a sandboxed iframe whose Content Security Policy blocks
// every outside origin by default. A <script src="https://cdn...">, a web
// font or a second .js chunk would simply not load, and the widget would show
// up blank. viteSingleFile inlines all JavaScript and CSS into index.html, so
// the server can hand the whole widget over as the text of one ui:// resource.
export default defineConfig({
  plugins: [react(), viteSingleFile()],
  // Widgets live inside the Worker project, so stop Vite from loading the
  // Worker's .env (it holds database owner passwords) into the browser bundle.
  envDir: false,
  build: {
    // Everything inline, however large: no separate asset files.
    assetsInlineLimit: Number.MAX_SAFE_INTEGER,
    cssCodeSplit: false,
    // Hosts run current browsers; no need to transpile for old ones.
    target: "es2022",
    // Source maps would be inlined too and double the size; off.
    sourcemap: false,
    reportCompressedSize: false,
  },
});
