# Runtime Environments & Deployment

WaSHI runs across JavaScript and TypeScript runtimes and deployment targets without native solver compilation. Supported targets include Node.js, Bun, Deno, modern bundlers, static hosting, classic `<script>` tags, and offline WebView apps.

| Target Environment | Entry Point | Worker & Header Notes |
| --- | --- | --- |
| **Node.js, Bun, Deno** | `@ohtaman/washi` (`npm:@ohtaman/washi` in Deno) | Loads bundled `.wasm` from disk; no HTTP headers required. |
| **Vite, Next.js, Webpack, Rollup** | `@ohtaman/washi` | Runs HiGHS and Pumpkin on the calling thread by default (`useWorker: false`); pass `{ useWorker: true }` to offload solves to a Web Worker. |
| **Tauri, Capacitor, PWA** | `@ohtaman/washi` (standard Vite build) | Runs offline; allow `'wasm-unsafe-eval'` in `script-src` (and `worker-src 'self' blob:` if opting into `{ useWorker: true }`) in your Content Security Policy (`CSP`). |
| **Browser ESM (`<script type="module">`)** | `dist/washi.js` | Keep `dist/` files together when self-hosting; use default `useWorker: false` on cross-origin CDNs. |
| **Standalone HTML / CDN (`<script>`)** | `dist/washi.min.js` | Exposes `window.Washi`; supports cross-origin `{ useWorker: true }` and runs directly on `file://`. |

---

## 🟢 Node.js, Bun & Deno

### Node.js

WaSHI supports Node.js with standard ECMAScript Modules (`ESM`). Both bundled WebAssembly engines—HiGHS (default) and Pumpkin (`{ solver: "pumpkin" }`)—load directly from `solvers/` inside the installed package with zero extra imports:

```typescript
import { Model, expr, maximize } from "@ohtaman/washi";

const m = new Model("NodeExample");
const x = m.continuous("x", { lb: 0, ub: 10 });
const y = m.continuous("y", { lb: 0, ub: 20 });

m.objective(maximize(expr`2 * ${x} + 3 * ${y}`));
m.constraint(expr`${x} + ${y} <= 15`, "capacity");

await m.solve();
if (m.hasPrimalSolution) {
  console.log(`Status: ${m.status}, Objective: ${m.objectiveValue}`);
  console.log(`x = ${x.value}, y = ${y.value}`);
}
```

Run TypeScript files directly with `tsx` (or compiled `.js` with `node`):

```bash
npx tsx app.ts
```

### Bun & Deno

```bash
# Bun
bun add @ohtaman/washi
bun run app.ts
```

In Deno (v1.30+ with `npm:` specifiers):

```typescript
import { Model, maximize } from "npm:@ohtaman/washi";

const m = new Model();
const x = m.continuous("x", { lb: 0, ub: 10 });
m.objective(maximize(x));
await m.solve();
if (m.hasPrimalSolution) {
  console.log("x =", x.value);
}
```

---

## 🌐 Bundlers & Static Hosting (Vite, Next.js, Webpack, Rollup)

### Modern Bundlers & Static Deployment

The package root export (`@ohtaman/washi`) resolves `node` to `./dist/washi.node.js`, `default` (browsers and bundlers) to `./dist/washi.js`, and `types` to `./dist/types/index.d.ts`, sharing one deduped core chunk (`dist/core-*.js`) and one set of `.wasm` binaries:

```typescript
import { Model, maximize } from "@ohtaman/washi";

export async function runOptimization() {
  const m = new Model({ solver: "highs" });
  const x = m.continuous("x", { lb: 0, ub: 100 });
  m.objective(maximize(x));
  await m.solve();
  return m.hasPrimalSolution ? x.value : null;
}
```

Because the modeler (JS/TS) and bundled solvers (WebAssembly) execute entirely on the client, static builds from `vite build` deploy directly to **GitHub Pages, Cloudflare Pages, Vercel, or Netlify** without a backend server. HiGHS, Pumpkin, and GLPK need no special HTTP headers; for Z3's browser headers, see **Offline, Intranet & Strict CSP Environments** below.

#### Calling-Thread Default & Optional Web Worker Execution

In both browsers and Node.js, **HiGHS** and **Pumpkin** default to `useWorker: false` (executing on the calling thread). This lets `LP`, `MIP`, `QP`, and `CP` solves run out of the box under strict CSP (`worker-src 'none'`), `file://`, and sandboxed iframes without Worker setup.

Pass `{ useWorker: true }` in interactive browser UIs when you want background Web Worker execution so long solves do not block rendering, UI callbacks repaint live on `onProgress`, and `AbortSignal` can terminate an active solve immediately (throws in Node.js or when browser Web Workers are unavailable). On cross-origin CDN builds, `{ useWorker: true }` automatically bridges Workers with a small ES module `Blob` bootstrap:

```typescript
await m.solve({ useWorker: true });
```

#### Customizing WASM Asset URLs

By default, WaSHI resolves `solvers/highs.wasm` and `solvers/pumpkin.wasm` relative to the bundle via `import.meta.url`. It **never** falls back to external CDNs (`jsDelivr`, `unpkg`, etc.).

If your browser host serves `.wasm` files from a custom path, override the URL globally or per call. For HiGHS, `setHighsWasmUrl()` (from `@ohtaman/washi/solvers/highs`) and `{ wasmUrl }` are browser-only (ignored in Node.js); Pumpkin (`setPumpkinWasmUrl()` from `@ohtaman/washi/solvers/pumpkin`) also accepts `file://` URLs in Node.js. For optional **Z3** (`z3-solver`, unbundled peer), configure `registerZ3Solver({ z3JsUrl, z3WasmUrl })` or pass `{ z3JsUrl, z3WasmUrl }` per call:

```typescript
import { Model } from "@ohtaman/washi";
import { setHighsWasmUrl } from "@ohtaman/washi/solvers/highs";
import { setPumpkinWasmUrl } from "@ohtaman/washi/solvers/pumpkin";
import { registerZ3Solver } from "@ohtaman/washi/solvers/z3"; // Optional Z3 plugin

// Option A: Configure globally before solving
setHighsWasmUrl("/assets/wasm/highs.wasm");
setPumpkinWasmUrl("/assets/wasm/pumpkin.wasm");
registerZ3Solver({
  z3JsUrl: new URL("z3-solver/build/z3-built.js", import.meta.url).href,
  z3WasmUrl: new URL("z3-solver/build/z3-built.wasm", import.meta.url).href,
});

// Option B: Configure per solve / check call
const m = new Model();
await m.solve({ wasmUrl: "/assets/wasm/highs.wasm" });
// For Z3: await m.check({ solver: "z3", z3JsUrl: "...", z3WasmUrl: "..." });
```

### Next.js & Server-Side Rendering (SSR)

In Next.js App Router or Pages Router, models run either on the server (Server Actions / API Routes) or in the browser inside `"use client"` components. Below is a client component example:

```tsx
"use client";

import { useState } from "react";
import { Model, maximize } from "@ohtaman/washi";

export default function OptimizerComponent() {
  const [val, setVal] = useState<number | null>(null);

  const handleSolve = async () => {
    const m = new Model();
    const x = m.continuous("x", { lb: 0, ub: 50 });
    m.objective(maximize(x));
    await m.solve();
    if (m.hasPrimalSolution) {
      setVal(x.value);
    }
  };

  return (
    <div>
      <button onClick={handleSolve}>Run Optimization</button>
      {val !== null && <p>Result: {val}</p>}
    </div>
  );
}
```

### Desktop & Mobile WebView Apps (Tauri / Capacitor / PWA)

Standard Vite frontends bundle **HiGHS** and **Pumpkin** as static assets for offline execution. They run in Tauri (`tauri://localhost` or `http://tauri.localhost`), Capacitor mobile WebViews, and offline PWAs with no native solver build step.

In `tauri.conf.json`, default calling-thread execution only needs `'wasm-unsafe-eval'` in `script-src` (`worker-src` is unnecessary). Include `worker-src 'self' blob:` if your app opts into `{ useWorker: true }` (see the full CSP table below):

```json
{
  "app": {
    "security": {
      "csp": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'"
    }
  }
}
```

Prefer bundled HiGHS and Pumpkin in WebViews to avoid Z3's [Cross-Origin Isolation](./cross-origin.md) requirements.

---

## 📦 Browser ESM (`<script type="module">`)

Without a bundler, import the pre-built browser ESM module from your own static server or an npm CDN:

```html
<script type="module">
  // From an npm CDN (or "./dist/washi.js" when self-hosted; includes HiGHS and Pumpkin):
  import { Model, expr, maximize } from "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.js";
  // Optional solver plugins:
  // import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/glpk.js";
  // import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/z3.js";

  const m = new Model("BrowserESM");
  const x = m.integer("x", { lb: 0, ub: 100 });
  const y = m.integer("y", { lb: 0, ub: 100 });

  m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
  m.constraint(expr`${x} + 2 * ${y} <= 40`, "wood");
  m.constraint(expr`2 * ${x} + ${y} <= 50`, "labor");

  await m.solve();
  if (m.hasPrimalSolution) {
    console.log("Optimal Objective:", m.objectiveValue);
  }
</script>
```

---

## 🟨 Classic `<script>` Tags (IIFE / Standalone HTML / CDN)

For single-file HTML pages, CodePen, or JSFiddle, load `washi.min.js` via a classic `<script>` tag. This immediately invoked function expression (`IIFE`) bundle exposes the core API on the global `window.Washi` object:

```html
<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>WaSHI Browser Demo</title>
  </head>
  <body>
    <h1>WaSHI Browser Optimization</h1>
    <pre id="output">Solving...</pre>

    <!-- Core WaSHI + bundled HiGHS & Pumpkin (MIT) via CDN (or "./dist/washi.min.js" when self-hosted) -->
    <script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.min.js"></script>

    <script>
      (async () => {
        const { Model, expr, maximize } = Washi;

        const m = new Model("BrowserDemo");
        const x = m.continuous("x", { lb: 0, ub: 10 });
        const y = m.continuous("y", { lb: 0, ub: 20 });

        m.objective(maximize(expr`2 * ${x} + 3 * ${y}`));
        m.constraint(expr`${x} + ${y} <= 15`);

        await m.solve();

        if (m.hasPrimalSolution) {
          document.getElementById("output").textContent =
            `Status: ${m.status}\n` +
            `Objective: ${m.objectiveValue}\n` +
            `x = ${x.value}, y = ${y.value}`;
        }
      })();
    </script>
  </body>
</html>
```

### Opening Local `.html` Files Directly (`file://`)

| Scenario | Behavior & Requirement |
| --- | --- |
| **CDN scripts** | Loading `washi.min.js` from an HTTPS CDN includes both HiGHS and Pumpkin and works by double-clicking a local `.html` file (`file://`) with no local server. |
| **Self-hosted `.wasm` & Z3** | Local `.wasm` files require `http://` or `https://` because browsers block `fetch()` on `file://`. Z3 also requires Cross-Origin Isolation (see below). |
| **Offline single-file HTML + npm libs** | To bundle `@ohtaman/washi` (HiGHS & Pumpkin) alongside third-party npm packages into one zero-network `index.html` for `file://`, follow [`skills/washi/references/single-html.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/references/single-html.md) inside the `washi` Agent Skill. |

---

## 🔒 Offline, Intranet & Strict CSP Environments

WaSHI never phones home or falls back to public CDNs. To self-host in an air-gapped intranet or under a strict `CSP`, configure three areas:

### 1. Deploy `dist/` Intact

Copy `node_modules/@ohtaman/washi/dist/` to your static origin (keeping `.js` chunks and `solvers/` together). When you opt into `{ useWorker: true }` on same-origin hosting (or cross-origin via classic `washi.min.js`), both ESM bundles and `washi.min.js` spawn `solvers/highs-worker.js` and `solvers/pumpkin-worker.js` as Web Workers, referencing shared chunks under `dist/` and `dist/solvers/` via relative paths. Note that browsers forbid cross-origin module Workers on `dist/washi.js`; keep the default `useWorker: false` for cross-origin CDN ESM or use `dist/washi.min.js` when `{ useWorker: true }` is needed.

| Bundle | Required Files under `dist/` |
| --- | --- |
| **Core** | `washi.js`, `core-*.js` / `washi.min.js` |
| **Bundled HiGHS** | `solvers/highs.js`, `solvers/highs.wasm`, `solvers/highs-worker.js`, `solvers/highs-*.js`, `core-*.js` |
| **Bundled Pumpkin** | `solvers/pumpkin.js`, `solvers/pumpkin.wasm`, `solvers/pumpkin-worker.js`, `solvers/pumpkin-*.js`, `core-*.js` |
| **Optional GLPK** *(unbundled peer)* | `solvers/glpk.js` (requires `glpk.js` resolved via bundler or `<script type="importmap">`) |
| **Optional Z3** *(unbundled peer)* | `solvers/z3.js` (requires `z3-solver` plus `z3-built.js` & `z3-built.wasm` configured via `registerZ3Solver()`) |

### 2. Configure CSP Directives

| Directive | Required Value | Purpose |
| --- | --- | --- |
| `script-src` | `'wasm-unsafe-eval'` | Allows WebAssembly module compilation. |
| `worker-src` *(only if `{ useWorker: true }`)* | `'self' blob:` | Optional: only needed when opting into Web Workers (`'self'` only is sufficient for same-origin hosting; omitted/`'none'` works with default `useWorker: false`). |

### 3. CSP-Restricted Pages Without `fetch()` (`connect-src 'none'`) {#csp-fetch-free}

Hosted AI sandboxes—such as **Claude.ai Artifacts** (both edit views and published share links), **ChatGPT inline visualizations**, and **Codex inline visualizations**—allow scripts from CDNs (`script-src`) while blocking `.wasm` `fetch()` (`connect-src 'none'`). In these environments, default HiGHS and Pumpkin initialization fails because standard bundles fetch `.wasm` files.

Load the self-registering inline WASM packs (`solvers/highs-inline.js` / `@ohtaman/washi/solvers/highs-inline` and `solvers/pumpkin-inline.js` / `@ohtaman/washi/solvers/pumpkin-inline`) **before** your first `solve()`, `check()`, or `warmup*()` call—no manual base64 decoding or binary setter calls are required. Each inline pack contains no `import` or `export` statements, so the exact same file works in both ESM and classic `<script>` mode, and default loaders never reference it:

```html
<!-- Option A (Recommended): ESM (<script type="module">) -->
<script type="module">
  import { Model, expr, maximize } from "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.js";
  import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/highs-inline.js";
  import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/pumpkin-inline.js";

  const m = new Model("CspFreeExample");
  const x = m.integer("x", { lb: 0 });
  const y = m.integer("y", { lb: 0 });
  m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
  m.constraint(expr`${x} + 2 * ${y} <= 40`);
  m.constraint(expr`2 * ${x} + ${y} <= 50`);
  await m.solve({ timeLimit: 5 }); // Works across all supported AI sandboxes
</script>

<!-- Option B: Classic <script> (prefer Option A in dynamically injected sandboxes) -->
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/highs-inline.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/pumpkin-inline.js"></script>
<script>
  (async () => {
    const { Model, expr, maximize } = Washi;
    const m = new Model("CspFreeClassic");
    const x = m.integer("x", { lb: 0 });
    const y = m.integer("y", { lb: 0 });
    m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
    m.constraint(expr`${x} + 2 * ${y} <= 40`);
    m.constraint(expr`2 * ${x} + ${y} <= 50`);
    await m.solve({ timeLimit: 5 }); // Zero fetch(), zero Blob URLs, zero Workers
  })();
</script>
```

#### Hosted AI Sandbox Compatibility (Empirically Verified)

| Environment | `fetch(.wasm)` | `*-inline.js` | `{ useWorker: true }` | Recommended Setup |
| --- | :---: | :---: | :---: | --- |
| **Claude.ai Artifacts** *(edit & published links)* | Blocked | Works *(ESM & Classic)* | Blocked | Option A (ESM + `*-inline.js`) |
| **ChatGPT Inline Visualization** *(`codex-inline-visualization-*`)* | Blocked | Works *(ESM reliable; Classic can race on cold load)* | Blocked | Option A (ESM + `*-inline.js`) |
| **Codex Inline Visualization** *(`codex-sandbox://...`)* | Blocked | Works *(ESM & Classic)* | Blocked | Option A (ESM + `*-inline.js`) |
| **Gemini Canvas & Google Sites** *(1-click publish)* | Works | Works *(ESM & Classic)* | Works *(Classic `washi.min.js`)* | Option A works everywhere (default `useWorker: false`); use Option B (`washi.min.js`) for `{ useWorker: true }` |
| **Antigravity HTML Artifact Preview** | Blocked *(CDN blocked)* | Blocked *(CSP omits `'wasm-unsafe-eval'`)* | Blocked | Preview via local server + built-in browser or open `.html` in Chrome/Safari |
| **Local Browser `file://`** *(Chrome / Safari)* | Works via HTTPS CDN | Works *(CDN or Vite offline bundle)* | Blocked | CDN Option A or offline [`skills/washi/references/single-html.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/references/single-html.md) |

- **Why prefer Option A (ESM) over Option B (Classic `<script>`)**: Sandboxes that dynamically inject HTML into the DOM (such as ChatGPT inline visualizations) may evaluate inline classic `<script>` blocks before external `<script src>` downloads complete or after `window` `load` has already fired. ESM `<script type="module">` `import` statements strictly wait for all dependencies before executing.
- **Initialization semantics**: Load `*-inline.js` before the first solver initialization (`solve()`, `check()`, or `warmup*()`). Load order between core (`washi.js` / `washi.min.js`) and `*-inline.js` does not matter before first initialization. Once a solver's default WASM source is selected on first initialization, WaSHI latches it and ignores late pack registration so main-thread and Worker behavior stay consistent.
- **Web Worker mode**: If you opt into `{ useWorker: true }`, WaSHI transfers the embedded bytes once per Worker instance via `postMessage` so Worker startup does not call `fetch()` (requires `worker-src blob:` or same-origin Workers).
- **GLPK & Z3**: **GLPK** (`solvers/glpk.js`) already embeds its WASM inline without `fetch()`. **Z3** requires `SharedArrayBuffer` and Cross-Origin Isolation headers (below).
- **Main-thread responsiveness**: Set a sensible `timeLimit` (for example, `timeLimit: 5`) and yield a frame before showing a loading spinner for non-trivial main-thread solves; pass `{ useWorker: true }` for slow interactive `http(s):` apps.

### 4. Enable Cross-Origin Isolation (Z3 Only)

HiGHS, Pumpkin, and GLPK run in standard browser contexts without isolation headers. Z3 uses `SharedArrayBuffer` multithreading, so browsers require a **Secure Context** (`https://` or `http://localhost`). You must also serve `Cross-Origin-Opener-Policy` and `Cross-Origin-Embedder-Policy` headers (`COOP`/`COEP`); see the [Cross-Origin Isolation Guide](./cross-origin.md).
