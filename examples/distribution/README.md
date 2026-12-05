# Browser distribution examples

These complete HTML files demonstrate WaSHI and its solver plugins in browser environments with no external bundlers required.

From the repository root:

```sh
npm run build:browser
cp -R dist/browser examples/distribution/washi
python3 -m http.server 8000 --directory examples/distribution
```

### Available Examples:
- **`esm.html`**: Bundled HiGHS (default) and Pumpkin engines using modern browser ESM (`import { Model } from "./washi/washi.js"`).
- **`script.html`**: Bundled HiGHS (default) and Pumpkin engines using classic `<script src="./washi/washi.min.js">` (exposes `window.Washi`).
- **`glpk-esm.html`**: Optional GLPK MIP solver plugin via ESM (`import "./washi/solvers/glpk.js"` + Import Map for `glpk.js`).
- **`z3-esm.html`**: Optional Z3 SMT solver plugin via ESM (`import { registerZ3Solver } from "./washi/solvers/z3.js"` + Import Map for `z3-solver` and explicit `z3JsUrl` / `z3WasmUrl`).

Bundled solver runtimes, workers, and WebAssembly binaries (`highs.*`, `pumpkin.*`) live under `dist/browser/solvers/`, and `washi.min.js` bundles both HiGHS and Pumpkin out of the box. Optional `glpk.js` and `z3-solver` (`z3-built.js` / `z3-built.wasm`) are not bundled inside `@ohtaman/washi` and are resolved via npm / bundlers, Import Maps, or explicit URLs.

Keep the entire `washi/` directory (including `solvers/` subdirectory, JS, Workers, and WASM) together.

---

## CodePen & Third-Party Embeds

### 1. HiGHS Core, Pumpkin & GLPK
HiGHS, Pumpkin (including CP solving and `unsatCore` extraction on bounded integer/boolean models without `COOP`/`COEP` headers), and GLPK run smoothly in standard CodePen pens or iframes using CDN URLs.

> [!NOTE]
> `washi.min.js` includes both HiGHS and Pumpkin out of the box with no external CDN fallback; deploy `dist/browser/` together when self-hosting. For local testing with files in this directory, serve `./washi/...` from a local HTTP server. Optional `glpk.js` and `z3-solver` are unbundled peer dependencies.

In **Settings → JavaScript → External Scripts** (pin to `@latest` or a matching release tag):
```text
https://cdn.jsdelivr.net/npm/@ohtaman/washi@latest/dist/browser/washi.min.js
```

In the JS panel:
```javascript
const { Model } = window.Washi;
const cpModel = new Model({ solver: "pumpkin" });
```

### 2. Z3 Browser Engine Requirement
The Z3 theorem prover runs as a multithreaded WebAssembly engine utilizing `SharedArrayBuffer`. Browsers mandate **Cross-Origin Isolation** for SharedArrayBuffer security.

Therefore, your hosting server or local development server must return the following HTTP response headers on the HTML document:
```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
```

> **Note on CodePen / JSFiddle**: Standard third-party iframe embeds without custom response headers do not enable `crossOriginIsolated`, so Z3 cannot run inside standard CodePen preview iframes. For Z3, run locally or host on a server with COOP/COEP headers configured.

