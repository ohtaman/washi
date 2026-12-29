# Contributing & Maintainer Guide

Thank you for your interest in contributing to **WaSHI** (`@ohtaman/washi`). This guide covers local development, testing, reproducible benchmarks, WebAssembly asset builds, and the release workflow.

For pull request and code review standards, see [`AGENTS.md`](./AGENTS.md).

---

## 1. Local Development & Running Examples

Clone the repository and install dependencies:

```bash
git clone https://github.com/ohtaman/washi.git
cd washi
npm ci
```

Run Node.js examples or start the local browser playground:

```bash
# Run a Node.js example against src/
npx tsx examples/node/01-production-planning.ts

# Start the local browser demo playground (http://localhost:5173/demo/)
npm run dev
```

---

## 2. Testing & Building

```bash
# Run unit and integration tests
npm test

# Build production distributions (Node.js, browser bundles, and TypeScript declarations)
npm run build

# Regenerate llms.txt and llms-full.txt from docs/
npm run build:llms
```

---

## 3. Reproducible Benchmarks

To measure modeling and solver phases on deterministic `small-lp` (24 variables, 18 constraints) and `scheduling-mip` (315 variables, 231 constraints, including rebuilt `initialValue` warm starts) scenarios without mixing performance timings into correctness test thresholds:

```bash
# Run Node.js in-process WASM benchmarks (HiGHS and GLPK, 5 warm iterations by default)
npm run bench

# Customize iteration count or emit structured JSON
node scripts/run-benchmarks.mjs --iterations=10 --json

# Also measure headless Chromium Web Worker execution (requires Playwright Chromium)
node scripts/run-benchmarks.mjs --browser
```

- **Explicit phase boundaries**: Reports cold runtime initialization (`coldRuntimeInitMs`, `coldFirstSolveMs`) separately from repeated warm-runtime measurements (`modelBuildMs`, `validationMs`, `lpSerializationMs` for LP-string adapters or `symbolMapMs` for structured adapters, `resultMappingMs` via `MockSolver`, `adapterSolveMs`, and `endToEndSolveMs`). Timings are measured directly per phase and are never subtracted to estimate "native solver time".
- **Distinct execution environments**: Node.js in-process WASM (`usesBrowserWorker: false`) and Browser Web Worker execution (`usesBrowserWorker: true`, which includes Worker lifecycle and `postMessage` structured-clone transfer) are reported as separate environments, not interchangeable baselines.

---

## 4. Rebuilding WebAssembly Assets & Release Workflow

### Rebuilding / Updating HiGHS WebAssembly Assets (`highs.config.json`)

```bash
# Compile ERGO-Code/HiGHS to public/solvers/highs.wasm + runtime.js and update SHA-256 hashes in highs.config.json
npm run build:highs-wasm

# After merging to main, create or update the highs-<version> GitHub Release tag
# so on-demand downloads (scripts/ensure-highs-wasm.mjs) match highs.config.json SHA-256 hashes:
gh release upload highs-v1.15.1 public/solvers/highs.wasm src/modeler/solvers/highs/runtime.js --clobber
```

Alternatively, trigger the **Build HiGHS WebAssembly** workflow (`.github/workflows/build-wasm.yml`) via `workflow_dispatch` with `create_release: true`, then download the `highs-wasm-assets` workflow artifact (`public/solvers/highs.wasm`, `src/modeler/solvers/highs/runtime.js`, and `highs.config.json`) and commit those updated files to `main` so repository checksums stay synchronized with the published Release assets.

### Rebuilding / Updating Pumpkin WebAssembly Assets (`pumpkin.config.json`)

```bash
# Optional: bump the Pumpkin crate version in pumpkin.config.json and wasm/pumpkin/Cargo.toml
node scripts/ensure-pumpkin-wasm.mjs --set-version 0.5.0

# Compile wasm/pumpkin (Rust wasm32-unknown-unknown) to public/solvers/pumpkin.wasm + runtime.{js,d.ts}
# and update SHA-256 hashes in pumpkin.config.json
npm run build:pumpkin-wasm

# After merging to main, create (or upload --clobber to) the pumpkin-v<version> GitHub Release tag
# so on-demand downloads (scripts/ensure-pumpkin-wasm.mjs) match pumpkin.config.json SHA-256 hashes:
gh release upload pumpkin-v0.5.0 public/solvers/pumpkin.wasm src/modeler/solvers/pumpkin/runtime.js src/modeler/solvers/pumpkin/runtime.d.ts --clobber
```

If `pumpkin-v<version>` does not exist yet on GitHub Releases, create it first with `gh release create pumpkin-v0.5.0 public/solvers/pumpkin.wasm src/modeler/solvers/pumpkin/runtime.js src/modeler/solvers/pumpkin/runtime.d.ts --title "Pumpkin WebAssembly v0.5.0" --generate-notes` (or trigger the **Build Pumpkin WebAssembly** workflow `.github/workflows/build-pumpkin-wasm.yml` via `workflow_dispatch` with `create_release: true` and commit the updated files from the `pumpkin-wasm-assets` artifact to `main`).

### Publishing `@ohtaman/washi` to npm

- Merging to `main` automatically deploys the updated documentation and web demo to GitHub Pages (`.github/workflows/deploy-demo.yml`), but does **not** publish to npm automatically.
- To publish a new version to npm, bump `"version"` in `package.json` on `main` and publish a `v*` GitHub Release (e.g., `gh release create v0.10.0 --generate-notes`). Pre-release versions (e.g., `v0.10.0-rc.1` or GitHub pre-releases) publish under `--tag next`, while stable releases publish under `--tag latest`.
- `.github/workflows/publish-npm.yml` only publishes for GitHub Releases whose tag starts with `v` (such as `v0.10.0`), running unit and Playwright distribution checks before publishing to npm via OIDC Trusted Publishing; solver asset releases (`highs-*` and `pumpkin-*`) are ignored by the npm publish workflow.
- **Automatic `next` dist-tag cleanup**: After publishing a stable `latest` release, `.github/workflows/publish-npm.yml` runs `scripts/cleanup-next-dist-tag.mjs` to inspect `npm view @ohtaman/washi dist-tags --json`. If a `next` dist-tag exists and `next <= <published version>` by SemVer precedence (e.g., `0.10.0-rc.1 < 0.10.0`), the workflow runs `npm dist-tag rm @ohtaman/washi next`. If `next > <published version>` (e.g., publishing patch `0.10.1` while `0.11.0-rc.1` is active on `next`), `next` is left untouched. During `workflow_dispatch` with `dry_run: true`, the workflow prints the planned cleanup decision without mutating npm.
- **Required npmjs.com Trusted Publishers setting**: Under `@ohtaman/washi` **Settings → Trusted Publishers** for `.github/workflows/publish-npm.yml`, maintainers must enable **`Allow npm dist-tag`**. npm OIDC Trusted Publishing disables `dist-tag` mutations by default and otherwise returns `401 Unauthorized` when removing a stale `next` dist-tag.

### Automatic Context7 Documentation Refresh

- `.github/workflows/context7-refresh.yml` calls `POST https://context7.com/api/v1/refresh` for `/<owner>/<repo>` on `v*` GitHub Releases, pushes to `main` touching documentation/skill files (`README.md`, `docs/**`, `skills/**`, `llms*.txt`, `context7.json`), and manual `workflow_dispatch` runs.
- **Required repository secret**: Generate an API key in the Context7 dashboard and add it under GitHub **Settings → Secrets and variables → Actions** as `CONTEXT7_API_KEY`. When `CONTEXT7_API_KEY` is unset (e.g., on forks), the workflow skips cleanly with exit code `0`.
- `context7.json` at the repository root scopes Context7 indexing to canonical English documentation (`README.md`, `docs/`, `skills/`) while excluding localized duplicates (`docs/ja`, `docs/zh`), web demos, tests, and build artifacts.

