import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import {
  HIGHS_EMBEDDED_WASM_COMPAT_ID,
  PUMPKIN_EMBEDDED_WASM_COMPAT_ID,
  type EmbeddedWasmSolver,
} from "../src/modeler/solvers/embedded-wasm.js";

const repoRoot = resolve(import.meta.dirname, "..");

const wasm = () => readFileSync(new URL("../public/solvers/highs.wasm", import.meta.url));
const license = () => readFileSync(new URL("../public/solvers/highs.wasm.LICENSE", import.meta.url));
const runtimeJs = () => readFileSync(new URL("../src/modeler/solvers/highs/runtime.js", import.meta.url));
const pumpkinWasm = () => readFileSync(new URL("../public/solvers/pumpkin.wasm", import.meta.url));
const pumpkinLicense = () => readFileSync(new URL("../public/solvers/pumpkin.wasm.LICENSE", import.meta.url));
const pumpkinRuntimeJs = () => readFileSync(new URL("../src/modeler/solvers/pumpkin/runtime.js", import.meta.url));

function sha256Hex(data: Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function verifyAndResolveSolverCompatId(solver: EmbeddedWasmSolver, wasmBytes: Buffer): string {
  const configFile = solver === "highs" ? "../highs.config.json" : "../pumpkin.config.json";
  const config = JSON.parse(readFileSync(new URL(configFile, import.meta.url), "utf8")) as {
    version: string;
    wasm: { sha256: string };
    runtime: { sha256: string };
  };
  const runtimeBytes = solver === "highs" ? runtimeJs() : pumpkinRuntimeJs();
  const actualWasmSha = sha256Hex(wasmBytes);
  const actualRuntimeSha = sha256Hex(runtimeBytes);

  if (actualWasmSha !== config.wasm.sha256) {
    throw new Error(
      `[WaSHI] ${solver}.wasm SHA-256 (${actualWasmSha}) does not match ${configFile} (${config.wasm.sha256}).`
    );
  }
  if (actualRuntimeSha !== config.runtime.sha256) {
    throw new Error(
      `[WaSHI] ${solver}/runtime.js SHA-256 (${actualRuntimeSha}) does not match ${configFile} (${config.runtime.sha256}).`
    );
  }

  const computedCompatId = `${config.version}:${actualWasmSha.slice(0, 16)}:${actualRuntimeSha.slice(0, 16)}`;
  const expectedCompatId =
    solver === "highs" ? HIGHS_EMBEDDED_WASM_COMPAT_ID : PUMPKIN_EMBEDDED_WASM_COMPAT_ID;
  if (computedCompatId !== expectedCompatId) {
    throw new Error(
      `[WaSHI] ${solver} embedded WASM compatId (${computedCompatId}) does not match src/modeler/solvers/embedded-wasm.ts (${expectedCompatId}).`
    );
  }
  return expectedCompatId;
}

/**
 * Builds a strict-safe, zero-import/export IIFE script that registers a solver's
 * embedded WASM binary on its compatibility-scoped `Symbol.for(...)` slot.
 * Valid both as a classic `<script>` tag and as an ES module side-effect import.
 */
export function buildInlineWasmPackSource(
  solver: EmbeddedWasmSolver,
  compatId: string,
  wasmBytes: Uint8Array | Buffer
): string {
  if (
    wasmBytes.byteLength < 8 ||
    wasmBytes[0] !== 0x00 ||
    wasmBytes[1] !== 0x61 ||
    wasmBytes[2] !== 0x73 ||
    wasmBytes[3] !== 0x6d
  ) {
    throw new Error(`[WaSHI] Invalid ${solver} WASM bytes passed to buildInlineWasmPackSource.`);
  }
  const b64 = Buffer.from(wasmBytes.buffer, wasmBytes.byteOffset, wasmBytes.byteLength).toString(
    "base64"
  );
  return (
    `(() => {\n` +
    `  "use strict";\n` +
    `  const solver = ${JSON.stringify(solver)};\n` +
    `  const compatId = ${JSON.stringify(compatId)};\n` +
    `  const key = Symbol.for(\`washi.embeddedWasm.\${solver}.\${compatId}\`);\n` +
    `  const existing = globalThis[key];\n` +
    `  if (existing !== undefined) {\n` +
    `    if (\n` +
    `      typeof existing === "object" &&\n` +
    `      existing !== null &&\n` +
    `      existing.solver === solver &&\n` +
    `      existing.compatId === compatId &&\n` +
    `      typeof existing.getBytes === "function"\n` +
    `    ) {\n` +
    `      return;\n` +
    `    }\n` +
    `    throw new Error(\n` +
    `      \`[WaSHI] Cannot register inline WASM pack for "\${solver}" (\${compatId}): global slot is already occupied by an incompatible value.\`\n` +
    `    );\n` +
    `  }\n` +
    `  let b64 = ${JSON.stringify(b64)};\n` +
    `  let cached = null;\n` +
    `  const decode = (encoded) => {\n` +
    `    if (typeof Uint8Array.fromBase64 === "function") {\n` +
    `      return Uint8Array.fromBase64(encoded);\n` +
    `    }\n` +
    `    const bin = atob(encoded);\n` +
    `    const out = new Uint8Array(bin.length);\n` +
    `    for (let i = 0; i < bin.length; i++) {\n` +
    `      out[i] = bin.charCodeAt(i);\n` +
    `    }\n` +
    `    return out;\n` +
    `  };\n` +
    `  const provider = Object.freeze({\n` +
    `    solver,\n` +
    `    compatId,\n` +
    `    getBytes() {\n` +
    `      if (cached === null) {\n` +
    `        cached = decode(b64);\n` +
    `        b64 = "";\n` +
    `      }\n` +
    `      return cached.slice();\n` +
    `    },\n` +
    `  });\n` +
    `  Object.defineProperty(globalThis, key, {\n` +
    `    value: provider,\n` +
    `    writable: false,\n` +
    `    enumerable: false,\n` +
    `    configurable: false,\n` +
    `  });\n` +
    `})();\n`
  );
}

function normalizeImporter(importer?: string): string {
  return importer ? importer.replaceAll("\\", "/") : "";
}

function isSolversAutoRegisterImporter(importer?: string): boolean {
  const normalized = normalizeImporter(importer);
  return (
    normalized.endsWith("/src/index.ts") ||
    normalized.endsWith("/src/index.js") ||
    normalized.endsWith("/src/modeler/solvers/index.ts") ||
    normalized.endsWith("/src/modeler/solvers/index.js")
  );
}

function isImporterInSolver(importer: string | undefined, name: string): boolean {
  const normalized = normalizeImporter(importer);
  return (
    normalized.includes(`/${name}/`) ||
    normalized.endsWith(`/solvers/${name}.ts`) ||
    normalized.endsWith(`/solvers/${name}.js`)
  );
}

function isNodeBuiltinId(id: string): boolean {
  return id.startsWith("node:") || ["fs", "path", "url", "module"].includes(id);
}

/**
 * Externalizes bundled solver registrations in Pass 1 (`dist/washi.js` and `dist/washi.node.js`)
 * so browser/default and Node.js entries share a single `dist/core-*.js` chunk.
 */
export function unifiedCoreAssets(): Plugin {
  const nodeEntryId = "\0washi-node-entry";
  const corePath = resolve(repoRoot, "src/core.ts").replaceAll("\\", "/");
  return {
    name: "washi-unified-core-assets",
    enforce: "pre",
    resolveId(id, importer) {
      if (id === nodeEntryId || id === "virtual:washi-node-entry" || id.endsWith("/virtual:washi-node-entry")) {
        return nodeEntryId;
      }
      if (id === "./solvers/highs.node.js" || id === "./solvers/pumpkin.node.js") {
        return { id, external: true };
      }
      if (isSolversAutoRegisterImporter(importer)) {
        if (
          id === "./modeler/solvers/highs.js" ||
          id === "./highs.js" ||
          id === "./highs/index.js"
        ) {
          return { id: "./solvers/highs.js", external: true };
        }
        if (
          id === "./modeler/solvers/pumpkin.js" ||
          id === "./pumpkin.js" ||
          id === "./pumpkin/index.js"
        ) {
          return { id: "./solvers/pumpkin.js", external: true };
        }
      }
    },
    load(id) {
      if (id === nodeEntryId) {
        return [
          'import "./solvers/highs.node.js";',
          'import "./solvers/pumpkin.node.js";',
          `export * from ${JSON.stringify(corePath)};`,
          "",
        ].join("\n");
      }
    },
  };
}

/**
 * Pass 2 (`dist/solvers/`): builds browser/default solver entrypoints (`highs`, `highs-worker`,
 * `pumpkin`, `pumpkin-worker`, `glpk`, and universal `z3`), strips Node-only imports from browser
 * bundles, and emits the single shared copy of `highs.wasm`, `pumpkin.wasm`, and `*-inline.js`.
 */
export function browserSolverPackageAssets(): Plugin {
  const browserNodeStubId = "\0washi-browser-node-runtime";
  const nodeOnlyId = "\0washi-node-only";
  return {
    name: "washi-browser-solver-package-assets",
    enforce: "pre",
    resolveId(id, importer) {
      if (id === browserNodeStubId || id === nodeOnlyId) {
        return id;
      }
      if (
        [
          "./highs-assets.js",
          "./highs-worker-factory.js",
          "./highs-browser-runtime.js",
          "./pumpkin-assets.js",
          "./pumpkin-worker-factory.js",
        ].includes(id)
      ) {
        return { id, external: true };
      }
      if (isImporterInSolver(importer, "pumpkin")) {
        if (id === "./assets.js" || id === "./pumpkin-assets.js") {
          return { id: "./pumpkin-assets.js", external: true };
        }
        if (id === "./worker-factory.js" || id === "./pumpkin-worker-factory.js") {
          return { id: "./pumpkin-worker-factory.js", external: true };
        }
        if (id === "./node-runtime.js" || id === "./pumpkin-node-runtime.js") {
          return browserNodeStubId;
        }
      }
      if (isImporterInSolver(importer, "highs")) {
        if (id === "./assets.js" || id === "./highs-assets.js") {
          return { id: "./highs-assets.js", external: true };
        }
        if (id === "./worker-factory.js" || id === "./highs-worker-factory.js") {
          return { id: "./highs-worker-factory.js", external: true };
        }
        if (id === "./browser-runtime.js" || id === "./highs-browser-runtime.js") {
          return { id: "./highs-browser-runtime.js", external: true };
        }
        if (id === "./node-runtime.js" || id === "./highs-node-runtime.js") {
          return browserNodeStubId;
        }
      }
      if (isImporterInSolver(importer, "glpk")) {
        if (id === "./node-runtime.js" || id === "./glpk-node-runtime.js") {
          return browserNodeStubId;
        }
      }
      if (id === "glpk.js/node" || isNodeBuiltinId(id)) {
        return nodeOnlyId;
      }
    },
    load(id) {
      if (id === browserNodeStubId) {
        return [
          'export async function loadNodeHighs() { throw new Error("This browser entrypoint cannot load Node.js filesystems; resolve @ohtaman/washi/solvers/highs via the node export condition."); }',
          'export async function loadNodeGlpk() { throw new Error("This browser entrypoint cannot load Node.js modules; resolve @ohtaman/washi/solvers/glpk via the node export condition."); }',
          'export async function readPumpkinWasmFileUrl() { throw new Error("This browser entrypoint cannot load Node.js filesystems; resolve @ohtaman/washi/solvers/pumpkin via the node export condition."); }',
          'export async function readBundledPumpkinWasmBytes() { throw new Error("This browser entrypoint cannot load Node.js filesystems; resolve @ohtaman/washi/solvers/pumpkin via the node export condition."); }',
        ].join("\n");
      }
      if (id === nodeOnlyId) {
        return "export default {};";
      }
    },
    generateBundle() {
      const highsWasmBytes = wasm();
      const highsCompatId = verifyAndResolveSolverCompatId("highs", highsWasmBytes);
      this.emitFile({
        type: "asset",
        fileName: "highs-assets.js",
        source: 'export function getBundledWasmUrl() { return new URL("./highs.wasm", import.meta.url).href; }\n',
      });
      this.emitFile({
        type: "asset",
        fileName: "highs-worker-factory.js",
        source:
          'export function createHighsWorker() { return new Worker(new URL("./highs-worker.js", import.meta.url), { type: "module" }); }\n',
      });
      this.emitFile({ type: "asset", fileName: "highs.wasm", source: highsWasmBytes });
      this.emitFile({ type: "asset", fileName: "highs.wasm.LICENSE", source: license() });
      this.emitFile({
        type: "asset",
        fileName: "highs-inline.js",
        source: buildInlineWasmPackSource("highs", highsCompatId, highsWasmBytes),
      });

      const pumpkinWasmBytes = pumpkinWasm();
      const pumpkinCompatId = verifyAndResolveSolverCompatId("pumpkin", pumpkinWasmBytes);
      this.emitFile({
        type: "asset",
        fileName: "pumpkin-assets.js",
        source:
          'export function getBundledPumpkinWasmUrl() { return new URL("./pumpkin.wasm", import.meta.url).href; }\n',
      });
      this.emitFile({
        type: "asset",
        fileName: "pumpkin-worker-factory.js",
        source:
          'export function createPumpkinWorker() { return new Worker(new URL("./pumpkin-worker.js", import.meta.url), { type: "module" }); }\n',
      });
      this.emitFile({ type: "asset", fileName: "pumpkin.wasm", source: pumpkinWasmBytes });
      this.emitFile({ type: "asset", fileName: "pumpkin.wasm.LICENSE", source: pumpkinLicense() });
      this.emitFile({
        type: "asset",
        fileName: "pumpkin-inline.js",
        source: buildInlineWasmPackSource("pumpkin", pumpkinCompatId, pumpkinWasmBytes),
      });
    },
  };
}

/**
 * Pass 4 (`dist/solvers/*.node.js`): keeps Node-only filesystem WASM loading and optional
 * `glpk.js/node` external behind the `package.json` `"node"` condition without leaking into browser bundles.
 */
export function nodeSolverPackageAssets(): Plugin {
  return {
    name: "washi-node-solver-package-assets",
    enforce: "pre",
    resolveId(id, importer) {
      if (
        [
          "./highs-assets.js",
          "./highs-worker-factory.js",
          "./highs-browser-runtime.js",
          "./highs-node-runtime.js",
          "./pumpkin-assets.js",
          "./pumpkin-worker-factory.js",
          "./pumpkin-node-runtime.js",
        ].includes(id)
      ) {
        return { id, external: true };
      }
      if (isImporterInSolver(importer, "pumpkin")) {
        if (id === "./assets.js") return { id: "./pumpkin-assets.js", external: true };
        if (id === "./worker-factory.js") return { id: "./pumpkin-worker-factory.js", external: true };
        if (id === "./node-runtime.js") return { id: "./pumpkin-node-runtime.js", external: true };
      }
      if (isImporterInSolver(importer, "highs")) {
        if (id === "./assets.js") return { id: "./highs-assets.js", external: true };
        if (id === "./worker-factory.js") return { id: "./highs-worker-factory.js", external: true };
        if (id === "./node-runtime.js") return { id: "./highs-node-runtime.js", external: true };
        if (id === "./browser-runtime.js") return { id: "./highs-browser-runtime.js", external: true };
      }
    },
    generateBundle() {
      this.emitFile({ type: "asset", fileName: "highs-runtime.js", source: runtimeJs() });
      this.emitFile({
        type: "asset",
        fileName: "highs-node-runtime.js",
        source:
          'export async function loadNodeHighs() {\n' +
          '  const [{ default: createHiGHS }, { Highs }, { existsSync }, { fileURLToPath }] = await Promise.all([\n' +
          '    import(/* webpackIgnore: true */ /* @vite-ignore */ "./highs-runtime.js"),\n' +
          '    import(/* webpackIgnore: true */ /* @vite-ignore */ "./highs.node.js"),\n' +
          '    import(/* webpackIgnore: true */ /* @vite-ignore */ "node:fs"),\n' +
          '    import(/* webpackIgnore: true */ /* @vite-ignore */ "node:url"),\n' +
          '  ]);\n' +
          '  return async (options = {}) => {\n' +
          '    let wasmPath;\n' +
          '    try {\n' +
          '      const candidate = fileURLToPath(new URL("./highs.wasm", import.meta.url));\n' +
          '      if (existsSync(candidate)) wasmPath = candidate;\n' +
          '    } catch {}\n' +
          '    const locateFile = (file, dir) => options.locateFile ? options.locateFile(file, dir) : (file.endsWith(".wasm") && wasmPath ? wasmPath : (dir || "") + file);\n' +
          '    const module = await createHiGHS({ ...options, locateFile });\n' +
          '    return new Highs(module);\n' +
          '  };\n' +
          '}\n',
      });
      this.emitFile({
        type: "asset",
        fileName: "pumpkin-node-runtime.js",
        source:
          'export async function readPumpkinWasmFileUrl(fileUrl) {\n' +
          '  const [{ readFile }] = await Promise.all([import(/* webpackIgnore: true */ /* @vite-ignore */ "node:fs/promises")]);\n' +
          '  const buf = await readFile(fileUrl);\n' +
          '  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);\n' +
          '}\n' +
          'export async function readBundledPumpkinWasmBytes() {\n' +
          '  const [{ fileURLToPath }] = await Promise.all([import(/* webpackIgnore: true */ /* @vite-ignore */ "node:url")]);\n' +
          '  const tried = [];\n' +
          '  for (const rel of ["./pumpkin.wasm", "../../public/solvers/pumpkin.wasm"]) {\n' +
          '    const fileUrl = new URL(rel, import.meta.url);\n' +
          '    tried.push(fileURLToPath(fileUrl));\n' +
          '    try { return await readPumpkinWasmFileUrl(fileUrl); } catch {}\n' +
          '  }\n' +
          '  throw new Error(`[WaSHI] Bundled pumpkin.wasm could not be found in Node.js (tried: ${tried.join(", ")}); no CDN fallback is attempted.`);\n' +
          '}\n',
      });
    },
  };
}

function buildIifeWorkerFactoryModule(assetsId: string, fnName: string, workerRelPath: string): string {
  return `import { getAssetUrl } from ${JSON.stringify(assetsId)};
export function ${fnName}() {
  const url = getAssetUrl(${JSON.stringify(workerRelPath)});
  const effectiveOrigin = typeof window.origin === "string" ? window.origin : window.location?.origin;
  if (new URL(url).origin === effectiveOrigin) return new Worker(url, { type: "module" });
  const bootstrap = URL.createObjectURL(new Blob(["import " + JSON.stringify(url) + ";"], { type: "text/javascript" }));
  try {
    const worker = new Worker(bootstrap, { type: "module" });
    const release = () => URL.revokeObjectURL(bootstrap);
    worker.addEventListener("message", release, { once: true });
    worker.addEventListener("error", release, { once: true });
    return worker;
  } catch (error) { URL.revokeObjectURL(bootstrap); throw error; }
}`;
}

/**
 * Pass 5 (`dist/washi.min.js`): Classic `<script>` IIFE bundle sharing `dist/solvers/*.wasm`
 * and `dist/solvers/*-inline.js`, with `document.currentScript.src` base resolution and
 * cross-origin `Blob` Worker bootstrap for explicit `{ useWorker: true }`.
 */
export function iifeBrowserAssets(): Plugin {
  const assetsId = "\0washi-iife-assets";
  const factoryId = "\0washi-iife-worker-factory";
  const pumpkinAssetsId = "\0washi-iife-pumpkin-assets";
  const pumpkinFactoryId = "\0washi-iife-pumpkin-worker-factory";
  const pumpkinNodeId = "\0washi-iife-pumpkin-node-runtime";
  const highsNodeId = "\0washi-iife-highs-node-runtime";
  const optionalId = "\0washi-iife-optional-engine";
  const nodeOnlyId = "\0washi-iife-node-only";

  const base =
    'const scriptUrl = typeof document !== "undefined" ? document.currentScript?.src : null;\n' +
    'const assetBase = scriptUrl ? new URL(".", scriptUrl).href : null;';

  return {
    name: "washi-iife-browser-assets",
    enforce: "pre",
    resolveId(id, importer) {
      if (
        [
          assetsId,
          factoryId,
          pumpkinAssetsId,
          pumpkinFactoryId,
          pumpkinNodeId,
          highsNodeId,
          optionalId,
          nodeOnlyId,
        ].includes(id)
      ) {
        return id;
      }
      if (isImporterInSolver(importer, "pumpkin")) {
        if (id === "./pumpkin-assets.js" || id === "./assets.js" || id.endsWith("/pumpkin/assets.js")) {
          return pumpkinAssetsId;
        }
        if (id === "./pumpkin-worker-factory.js" || id === "./worker-factory.js" || id.endsWith("/pumpkin/worker-factory.js")) {
          return pumpkinFactoryId;
        }
        if (id === "./pumpkin-node-runtime.js" || id === "./node-runtime.js" || id.endsWith("/pumpkin/node-runtime.js")) {
          return pumpkinNodeId;
        }
      }
      if (id === "./highs-assets.js" || id === "./assets.js" || id.endsWith("/highs/assets.js")) {
        return assetsId;
      }
      if (id === "./highs-worker-factory.js" || id === "./worker-factory.js" || id.endsWith("/highs/worker-factory.js")) {
        return factoryId;
      }
      if (id === "./highs-node-runtime.js" || id === "./node-runtime.js" || id.endsWith("/highs/node-runtime.js")) {
        return highsNodeId;
      }
      if (["glpk.js", "glpk.js/node", "z3-solver"].includes(id)) {
        return optionalId;
      }
      if (isNodeBuiltinId(id)) {
        return nodeOnlyId;
      }
    },
    load(id) {
      if (id === assetsId) {
        return `${base}
export function getAssetUrl(name) {
  if (!assetBase) throw new Error("[WaSHI] Load the browser IIFE using an external script src, or use the browser ESM build.");
  return new URL(name, assetBase).href;
}
export function getBundledWasmUrl() { return getAssetUrl("solvers/highs.wasm"); }`;
      }
      if (id === factoryId) {
        return buildIifeWorkerFactoryModule(assetsId, "createHighsWorker", "solvers/highs-worker.js");
      }
      if (id === pumpkinAssetsId) {
        return `${base}
export function getAssetUrl(name) {
  if (!assetBase) throw new Error("[WaSHI] Load the browser IIFE using an external script src, or use the browser ESM build.");
  return new URL(name, assetBase).href;
}
export function getBundledPumpkinWasmUrl() { return getAssetUrl("solvers/pumpkin.wasm"); }`;
      }
      if (id === pumpkinFactoryId) {
        return buildIifeWorkerFactoryModule(pumpkinAssetsId, "createPumpkinWorker", "solvers/pumpkin-worker.js");
      }
      if (id === pumpkinNodeId) {
        return `export async function readPumpkinWasmFileUrl() { throw new Error("This distribution is for browsers. Use @ohtaman/washi in Node.js."); }
export async function readBundledPumpkinWasmBytes() { throw new Error("This distribution is for browsers. Use @ohtaman/washi in Node.js."); }`;
      }
      if (id === highsNodeId) {
        return 'export function loadNodeHighs() { throw new Error("This distribution is for browsers. Use @ohtaman/washi in Node.js."); }';
      }
      if (id === optionalId) {
        return `export default function unavailable() { throw new Error("[WaSHI] Optional GLPK/Z3 engines are not included in washi.min.js. Import @ohtaman/washi/solvers/glpk or @ohtaman/washi/solvers/z3 via ESM."); }
export const init = unavailable;`;
      }
      if (id === nodeOnlyId) {
        return "export default {};";
      }
    },
  };
}
