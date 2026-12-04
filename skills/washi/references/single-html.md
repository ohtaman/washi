# WaSHI Single-File Offline HTML App Guide

Build self-contained, single-file `index.html` applications that bundle `@ohtaman/washi` (HiGHS and Pumpkin WASM solvers) together with any third-party npm UI, charting, or math libraries so end users can double-click the file (`file://`) offline with zero local servers, zero external CDN requests, and zero extra asset files.

## Architecture Overview

> **When to use this offline Vite guide vs. `*-inline.js`**: Use **`references/single-html.md`** when Vite-bundling a zero-network, double-clickable offline `file://` HTML app with gzipped WASM and third-party npm UI libraries (`react`, `katex`, `chart.js`, `tailwindcss`). For zero-build HTML snippets hosted inside CSP-restricted AI sandboxes (`connect-src 'none'`, such as Claude.ai Artifacts, ChatGPT/Codex inline visualizations, or Gemini Canvas / Google Sites), use WaSHI's CDN `solvers/highs-inline.js` / `solvers/pumpkin-inline.js` packs with ESM `<script type="module">` instead (see [`../SKILL.md`](../SKILL.md)). Note that embedded previews whose CSP omits `'wasm-unsafe-eval'` (such as Antigravity's HTML artifact preview) cannot compile WebAssembly; open the exported `dist/index.html` directly in Chrome/Safari or via a local server.

A standard `vite-plugin-singlefile` build already inlines JS modules, CSS, web fonts, and images from any npm dependency (`react`, `katex`, `chart.js`, `tailwindcss`, etc.) into one HTML file. WaSHI adds three extra single-file constraints that standard plugins do not handle alone:

1. **Blocked `fetch()` on `file://`**: Browsers block relative `fetch("./highs.wasm")` requests on opaque `file://` origins. Embed compressed WASM inside inert `<script type="text/plain">` tags and hydrate via `FileReader.readAsDataURL()` (`data:application/wasm;base64,...`) passed to `setHighsWasmUrl()` / `setPumpkinWasmUrl()`. Avoid `URL.createObjectURL()` because opaque `file://` origins produce restricted `blob:null/...` URLs.
2. **No external Worker scripts**: WaSHI defaults to calling-thread execution (`useWorker: false`); also intercept WaSHI's internal solver asset and worker-factory modules during bundling so Vite emits zero sidecar `.wasm` or `*-worker.js` files, and `{ useWorker: true }` throws cleanly rather than expecting missing sidecar workers.
3. **Small file size via gzip**: Raw Base64-encoded `.wasm` in JS swells the HTML past 8.5 MiB and slows script parsing. Gzipping (`level: 9`) into inert `<script type="text/plain" id="washi-wasm-*-gz">` tags shrinks the combined HiGHS + Pumpkin payload to roughly **1.8–2.4 MiB Base64** and decompresses in milliseconds via standard `DecompressionStream("gzip")`.

## Supported Solvers & Hard Exclusions

- **Supported**:
  - **HiGHS** (`LP` / `MIP`) via `@ohtaman/washi` and `@ohtaman/washi/solvers/highs` (`highs.wasm`, ~1.36 MiB gzipped)
  - **Pumpkin** (`CP` / `SAT` / `unsatCore`) via `@ohtaman/washi` and `@ohtaman/washi/solvers/pumpkin` (`pumpkin.wasm`, ~398 KiB gzipped)
  - WaSHI decomposition (`benders`, `dantzigWolfe`), `m.verify()`, and arbitrary third-party npm packages
- **Unsupported in single-file offline HTML**:
  - **Z3** (`@ohtaman/washi/solvers/z3`): Requires `SharedArrayBuffer` pthreads, which demand a secure context (`https://` or `localhost`) and `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp` (`COOP`/`COEP`) response headers. Z3 cannot run over `file://` or in a single headerless HTML file.
  - **GLPK** (`glpk.js`): Optional peer dependency not bundled by default; exclude it in offline single-file builds unless you intentionally install and inline `glpk.js` (`{ useWorker: false }`).

## Project Setup

Create a standard Vite app and install `@ohtaman/washi` plus `vite` and `vite-plugin-singlefile`:

```bash
npm install @ohtaman/washi
npm install -D vite vite-plugin-singlefile
# Install any third-party libraries your app needs, e.g.:
# npm install katex chart.js react react-dom
```

Include only the WaSHI solvers your app actually uses (`["highs"]`, `["pumpkin"]`, or `["highs", "pumpkin"]`) to keep the output HTML as small as possible.

## Step 1: Add the Vite WaSHI Offline WASM Plugin

Save this plugin as `vite-washi-offline.mjs` next to `vite.config.ts`. It prevents Vite from emitting external `.wasm`, `*-worker.js`, `node:*`, or optional Z3/GLPK artifacts, and injects gzipped Base64 WASM payloads into `index.html`.

<!-- washi-single-html:vite-plugin -->
```js
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { gzipSync } from "node:zlib";

const VIRTUAL_PREFIX = "\0washi-single-html:";

function resolveDefaultWasmDir() {
  const require = createRequire(import.meta.url);
  return path.dirname(require.resolve("@ohtaman/washi/solvers/highs"));
}

/**
 * Vite plugin that strips external WaSHI WASM/worker/Node/optional-solver
 * emissions and injects gzipped Base64 WASM payloads into index.html.
 *
 * @param {{ wasmDir?: string; solvers?: Array<"highs" | "pumpkin"> }} [options]
 * @returns {import("vite").Plugin}
 */
export function washiSingleHtmlWasmPlugin(options = {}) {
  const solvers = options.solvers ?? ["highs", "pumpkin"];
  const resolveWasmDir = () => options.wasmDir ?? resolveDefaultWasmDir();

  return {
    name: "washi-single-html-wasm",
    enforce: "pre",
    resolveId(source, importer) {
      const normalizedImporter = importer?.replaceAll("\\", "/") ?? "";
      const fromSolverDir = (dirName, relBase) =>
        normalizedImporter.includes(`/solvers/${dirName}/`) &&
        new RegExp(`^\\.\\.?\\/${relBase}(?:\\.[jt]s)?$`).test(source);

      if (source === "./highs-assets.js" || source.endsWith("/highs-assets.js") || fromSolverDir("highs", "assets")) {
        return `${VIRTUAL_PREFIX}highs-assets`;
      }
      if (source === "./pumpkin-assets.js" || source.endsWith("/pumpkin-assets.js") || fromSolverDir("pumpkin", "assets")) {
        return `${VIRTUAL_PREFIX}pumpkin-assets`;
      }
      if (
        source === "./highs-worker-factory.js" ||
        source.endsWith("/highs-worker-factory.js") ||
        fromSolverDir("highs", "worker-factory")
      ) {
        return `${VIRTUAL_PREFIX}highs-worker-factory`;
      }
      if (
        source === "./pumpkin-worker-factory.js" ||
        source.endsWith("/pumpkin-worker-factory.js") ||
        fromSolverDir("pumpkin", "worker-factory")
      ) {
        return `${VIRTUAL_PREFIX}pumpkin-worker-factory`;
      }
      if (
        source === "./highs-node-runtime.js" ||
        source.endsWith("/highs-node-runtime.js") ||
        fromSolverDir("highs", "node-runtime")
      ) {
        return `${VIRTUAL_PREFIX}highs-node-runtime`;
      }
      if (
        source === "./pumpkin-node-runtime.js" ||
        source.endsWith("/pumpkin-node-runtime.js") ||
        fromSolverDir("pumpkin", "node-runtime")
      ) {
        return `${VIRTUAL_PREFIX}pumpkin-node-runtime`;
      }
      if (source === "./z3-assets.js" || source.endsWith("/z3-assets.js") || fromSolverDir("z3", "assets")) {
        return `${VIRTUAL_PREFIX}z3-assets`;
      }
      if (source === "z3-solver") {
        return `${VIRTUAL_PREFIX}z3-solver`;
      }
      if (source === "glpk.js" || source === "glpk.js/node") {
        return `${VIRTUAL_PREFIX}glpk`;
      }
      if (source.startsWith("node:") || source === "module") {
        return `${VIRTUAL_PREFIX}node-stub`;
      }
      return null;
    },
    load(id) {
      if (!id.startsWith(VIRTUAL_PREFIX)) {
        return null;
      }
      const key = id.slice(VIRTUAL_PREFIX.length);
      switch (key) {
        case "highs-assets":
          return "export function getBundledWasmUrl() { return ''; }\n";
        case "pumpkin-assets":
          return "export function getBundledPumpkinWasmUrl() { return ''; }\n";
        case "highs-worker-factory":
          return "export function createHighsWorker() { throw new Error('Workers are disabled in single-file offline builds; pass { useWorker: false }.'); }\n";
        case "pumpkin-worker-factory":
          return "export function createPumpkinWorker() { throw new Error('Workers are disabled in single-file offline builds; pass { useWorker: false }.'); }\n";
        case "highs-node-runtime":
          return "export async function loadNodeHighs() { throw new Error('Node runtime is unavailable in browser builds.'); }\n";
        case "pumpkin-node-runtime":
          return [
            "export async function readPumpkinWasmFileUrl() { throw new Error('Node runtime is unavailable in browser builds.'); }",
            "export async function readBundledPumpkinWasmBytes() { throw new Error('Node runtime is unavailable in browser builds.'); }",
          ].join("\n");
        case "z3-assets":
          return "export function getBundledZ3AssetUrls() { throw new Error('Z3 is unsupported in offline single-file HTML builds (SharedArrayBuffer requires COOP/COEP headers).'); }\n";
        case "z3-solver":
          return "export function init() { throw new Error('Z3 is unsupported in offline single-file HTML builds (SharedArrayBuffer requires COOP/COEP headers).'); }\nexport default { init };\n";
        case "glpk":
          return "export default function glpkStub() { throw new Error('GLPK is not bundled in this single-file build.'); }\n";
        case "node-stub":
          return [
            "export default {};",
            "export const existsSync = () => false;",
            "export const fileURLToPath = () => '';",
            "export const createRequire = () => () => { throw new Error('Node runtime is unavailable in browser builds.'); };",
            "export const readFile = async () => { throw new Error('Node runtime is unavailable in browser builds.'); };",
            "export const dirname = () => '';",
            "export const resolve = () => '';",
            "export const join = (...parts) => parts.join('/');",
          ].join("\n");
        default:
          return null;
      }
    },
    transformIndexHtml: {
      order: "post",
      handler(html) {
        const wasmDir = resolveWasmDir();
        const tags = solvers.map((solver) => {
          const wasmPath = path.join(wasmDir, `${solver}.wasm`);
          if (!existsSync(wasmPath)) {
            throw new Error(`WaSHI offline plugin could not find ${wasmPath}`);
          }
          const b64Gz = gzipSync(readFileSync(wasmPath), { level: 9 }).toString("base64");
          return {
            tag: "script",
            attrs: { type: "text/plain", id: `washi-wasm-${solver}-gz` },
            children: b64Gz,
            injectTo: "head-prepend",
          };
        });
        return { html, tags };
      },
    },
  };
}
```

## Step 2: Configure `vite.config.ts`

Pair `viteSingleFile()` with `washiSingleHtmlWasmPlugin(...)` and inline all assets (`assetsInlineLimit: 100_000_000`, `cssCodeSplit: false`, `minify: true`):

> **Vite 8 Note**: Use `minify: true` (or omit `minify` to keep Vite's default minifier). Do **not** set `minify: "esbuild"` unless `esbuild` is explicitly installed, because Vite 8 uses Oxc/Rolldown by default.

```ts
import { defineConfig } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import { washiSingleHtmlWasmPlugin } from "./vite-washi-offline.mjs";

export default defineConfig({
  plugins: [
    washiSingleHtmlWasmPlugin({ solvers: ["highs", "pumpkin"] }),
    viteSingleFile(),
  ],
  build: {
    outDir: "dist",
    assetsInlineLimit: 100_000_000,
    cssCodeSplit: false,
    minify: true,
  },
});
```

## Step 3: Add Browser Gzip-WASM Hydration (`src/washi-offline.ts`)

Add `src/washi-offline.ts` to decompress the embedded `<script type="text/plain">` blocks at startup, encode them as `data:application/wasm;base64,...` data URLs via `FileReader.readAsDataURL`, and register them with WaSHI before solving:

<!-- washi-single-html:runtime-helper -->
```ts
import { setHighsWasmUrl } from "@ohtaman/washi/solvers/highs";
import { setPumpkinWasmUrl } from "@ohtaman/washi/solvers/pumpkin";

export type OfflineSolverName = "highs" | "pumpkin";

let hydrationPromise: Promise<void> | null = null;

export async function inflateGzipBase64ToBytes(base64Gz: string): Promise<Uint8Array<ArrayBuffer>> {
  const binary = atob(base64Gz.trim());
  const compressed = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    compressed[i] = binary.charCodeAt(i);
  }
  const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"));
  const buffer = await new Response(stream).arrayBuffer();
  return new Uint8Array(buffer);
}

export function bytesToWasmDataUrl(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Expected FileReader.readAsDataURL() to produce a string."));
      }
    };
    reader.onerror = () => reject(reader.error ?? new Error("Failed to encode WASM bytes as data URL."));
    reader.readAsDataURL(new Blob([bytes], { type: "application/wasm" }));
  });
}

async function loadSolverDataUrl(solver: OfflineSolverName): Promise<string> {
  const el = document.getElementById(`washi-wasm-${solver}-gz`);
  const payload = el?.textContent?.trim();
  if (!payload) {
    throw new Error(`Missing embedded gzipped WASM element #washi-wasm-${solver}-gz.`);
  }
  const wasmBytes = await inflateGzipBase64ToBytes(payload);
  return bytesToWasmDataUrl(wasmBytes);
}

/**
 * Hydrates embedded gzipped WASM payloads once before calling Model.solve() or Model.check().
 */
export function hydrateOfflineWashiSolvers(
  solvers: ReadonlyArray<OfflineSolverName> = ["highs", "pumpkin"],
): Promise<void> {
  if (!hydrationPromise) {
    hydrationPromise = (async () => {
      const unique = Array.from(new Set(solvers));
      await Promise.all(
        unique.map(async (solver) => {
          const dataUrl = await loadSolverDataUrl(solver);
          if (solver === "highs") {
            setHighsWasmUrl(dataUrl);
          } else {
            setPumpkinWasmUrl(dataUrl);
          }
        }),
      );
    })();
  }
  return hydrationPromise;
}
```

## Step 4: Model, Solve on Calling Thread (`useWorker: false` default), and Verify

Always call `await hydrateOfflineWashiSolvers(...)` once before solving, use calling-thread execution (the default `useWorker: false`; passing `{ useWorker: true }` is blocked in single-file offline builds), and assert `m.verify().valid` (never hardcode solver answers in UI state). Because calling-thread execution runs on the browser main thread, set a sensible `timeLimit` (e.g. `{ timeLimit: 5 }`) for non-trivial MIP/CP models so the UI does not appear frozen and always yields a frame before displaying loading indicators:

```ts
import katex from "katex";
import "katex/dist/katex.min.css";
import { Model, expr, maximize } from "@ohtaman/washi";
import { hydrateOfflineWashiSolvers } from "./washi-offline";

async function runOptimization() {
  await hydrateOfflineWashiSolvers(["highs", "pumpkin"]);

  const m = new Model({ name: "production-mix" });
  const x = m.continuous("x", { lb: 0, ub: 4 });
  const y = m.continuous("y", { lb: 0, ub: 6 });
  m.constraint(expr`${x} + ${y} <= 7`, "capacity");
  m.objective(maximize(expr`3 * ${x} + 2 * ${y}`));

  const status = await m.solve();
  const report = m.verify();
  if (!report.valid) {
    throw new Error(`Solution verification failed: ${JSON.stringify(report.violations)}`);
  }

  document.getElementById("formula")!.innerHTML = katex.renderToString(
    String.raw`\max\; 3x + 2y = ${m.objectiveValue}\quad (\text{${status}})`,
  );
}

void runOptimization();
```

## Verification Checklist (Mandatory Before Delivering)

1. **Build output check**: Verify `npm run build` outputs **only** `dist/index.html` (no emitted `.wasm`, `.js`, `.css`, or font files) and keeps WASM compressed (`~2.4 MiB` for HiGHS + Pumpkin Base64 gzip before JS/CSS/fonts, compared to `> 8.6 MiB` uncompressed Base64).
2. **No external URLs in HTML**: Check `dist/index.html` for `<script src="http...`, `<link href="http...`, or CDN fallback URLs.
3. **Headless Chrome `file://` E2E check**:
   - Open `file:///absolute/path/to/dist/index.html` in Chromium/Playwright.
   - Intercept `page.on("request", ...)` and assert **zero** `http://` or `https://` requests occur (`data:` only).
   - Assert **zero** `console` errors and **zero** `pageerror` exceptions.
   - Interact with inputs and confirm real solver output (`Optimal` / `Sat` / `Unsat` / `unsatCore`) plus third-party UI rendering updates cleanly.
