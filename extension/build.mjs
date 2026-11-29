// Builds dist/firefox and dist/chrome from one source. Only the manifests differ.
// Usage: node build.mjs [--watch]
import * as esbuild from "esbuild";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const watch = process.argv.includes("--watch");
const browsers = ["firefox", "chrome"];

const entries = {
  background: "src/background/index.ts",
  content: "src/content/index.ts",
  options: "src/options/options.ts",
  popup: "src/popup/popup.ts",
  "theme-boot": "src/ui/theme-boot.ts", // loaded in <head> of the popup and settings pages
};
const staticFiles = ["src/options/options.html", "src/popup/popup.html", "src/ui/common.css"];

function readJson(path) {
  return JSON.parse(readFileSync(join(root, path), "utf8"));
}

// Base manifest plus the browser's own: objects merge, arrays (permissions) concatenate.
function merge(base, extra) {
  const out = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    if (Array.isArray(value) && Array.isArray(base[key])) out[key] = [...base[key], ...value];
    else if (value && typeof value === "object" && base[key] && typeof base[key] === "object") out[key] = merge(base[key], value);
    else out[key] = value;
  }
  return out;
}

function writeStatic(browser) {
  const out = join(root, "dist", browser);
  const manifest = merge(readJson("manifests/base.json"), readJson(`manifests/${browser}.json`));
  writeFileSync(join(out, "manifest.json"), JSON.stringify(manifest, null, 2));
  for (const file of staticFiles) cpSync(join(root, file), join(out, file.split("/").pop()));
  cpSync(join(root, "icons"), join(out, "icons"), { recursive: true });
}

const contexts = [];
for (const browser of browsers) {
  const out = join(root, "dist", browser);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  writeStatic(browser);
  contexts.push(
    await esbuild.context({
      entryPoints: Object.entries(entries).map(([name, path]) => ({ out: name, in: join(root, path) })),
      outdir: out,
      bundle: true,
      format: "iife",
      target: ["firefox128", "chrome121"],
      sourcemap: "linked",
      define: { __BROWSER__: JSON.stringify(browser) },
      logLevel: "info",
      plugins: watch ? [{ name: "static", setup: (b) => b.onEnd(() => writeStatic(browser)) }] : [],
    }),
  );
}

if (watch) {
  await Promise.all(contexts.map((c) => c.watch()));
  console.log("Watching for changes (Ctrl+C to stop)");
} else {
  await Promise.all(contexts.map((c) => c.rebuild()));
  await Promise.all(contexts.map((c) => c.dispose()));
  console.log(`Built ${browsers.map((b) => `dist/${b}`).join(" and ")}`);
}
