import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, readFile, writeFile, mkdir, rm, readdir, cp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createServer } from "node:http";
import { build, createServer as createViteDevServer } from "vite";
import webpack from "webpack";
import { checkBrowserRegressions } from "./check-browser-regressions.mjs";

const fixture = await mkdtemp(path.join(tmpdir(), "washi-distribution-"));
const source = `
  window.runPlan = async (integer = true, useWorker = false) => {
    const m = new Model("Distribution", { sense: "Maximize" });
    const x = integer ? m.integer("x", { lb: 0 }) : m.continuous("x", { lb: 0 });
    const y = integer ? m.integer("y", { lb: 0 }) : m.continuous("y", { lb: 0 });
    m.objective(maximize(x.mul(30).add(y.mul(50))));
    m.constraint(x.add(y.mul(2)).le(40));
    m.constraint(x.mul(2).add(y).le(50));
    const status = await m.solve({ useWorker });
    return { status, objective: m.objectiveValue, x: x.value, y: y.value };
  };
`;
const expected = { status: "Optimal", objective: 1100, x: 20, y: 10 };
const check = (value) => assert.deepEqual(JSON.parse(JSON.stringify(value)), expected);
const npm = (args, cwd = fixture) => execFileSync("npm", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const timeout = (promise, milliseconds = 15_000) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Solver did not settle within ${milliseconds}ms`)), milliseconds);
  })]).finally(() => clearTimeout(timer));
};

/** Executes emitted JS + real WASM. This is a VM test, not browser/CORS validation. */
async function runtime(root, entry, esm, base = "/factory/") {
  const requests = [];
  const origin = "http://distribution.test";
  const entryUrl = `${origin}${base}${entry}`;
  const resolveFile = (url) => {
    const parsed = new URL(url, entryUrl);
    assert.equal(parsed.origin, origin, `unexpected external request: ${url}`);
    assert(parsed.pathname.startsWith(base));
    return path.join(root, parsed.pathname.slice(base.length));
  };
  async function makeContext(url, isWorker = false, deliver) {
    const context = vm.createContext({
      console, WebAssembly, performance, URL, Blob, TextDecoder, TextEncoder,
      setTimeout, clearTimeout, atob, btoa,
      fetch: async (resource) => {
        const target = new URL(String(resource), url).href;
        requests.push(target);
        if (target.endsWith("/html-instead-of.wasm")) {
          return new Response("<!doctype html><title>SPA fallback</title>", { headers: { "content-type": "text/html" } });
        }
        try {
          const bytes = await readFile(resolveFile(target));
          return new Response(bytes, { headers: { "content-type": target.endsWith(".wasm") ? "application/wasm" : "text/javascript" } });
        } catch (error) {
          if (/unexpected external request/.test(error.message)) throw error;
          return new Response("missing asset", { status: 404 });
        }
      },
    });
    context.self = context;
    context.location = new URL(url);
    if (isWorker) {
      context.WorkerGlobalScope = class {};
      context.importScripts = (...urls) => {
        for (const resource of urls) vm.runInContext(readFileSync(resolveFile(new URL(resource, url).href), "utf8"), context);
      };
      context.postMessage = (data) => deliver({ data });
    } else {
      context.window = context;
      const scripts = [];
      context.document = {
        baseURI: `${origin}${base}index.html`,
        currentScript: { src: url, tagName: "SCRIPT" },
        getElementsByTagName: () => scripts,
        createElement: (tag) => ({
          tagName: tag.toUpperCase(), relList: { supports: () => true },
          setAttribute(name, value) { this[name] = value; },
          getAttribute(name) { return this[name]; },
        }),
        head: { appendChild(element) {
          scripts.push(element);
          readFile(resolveFile(element.src), "utf8").then((code) => {
            vm.runInContext(code, context);
            element.onload?.({ type: "load", target: element });
          }).catch((error) => element.onerror?.({ type: "error", target: element, error }));
        } },
      };
      context.Worker = class {
        constructor(workerUrl) {
          this.ready = makeContext(String(workerUrl), true, (event) => this.onmessage?.(event))
            .then(async (workerContext) => {
              const code = await readFile(resolveFile(workerUrl), "utf8");
              if (/^import\s/m.test(code)) await workerContext.loadModule(String(workerUrl));
              else vm.runInContext(code, workerContext);
              return workerContext;
            });
          this.ready.catch((error) => this.onerror?.({ message: error.message }));
        }
        postMessage(data) {
          this.ready.then((workerContext) => workerContext.onmessage({ data })).catch(() => {});
        }
        terminate() {}
      };
    }
    const modules = new Map();
    async function getModule(moduleUrl) {
      if (!modules.has(moduleUrl)) modules.set(moduleUrl, (async () => {
        const mod = new vm.SourceTextModule(await readFile(resolveFile(moduleUrl), "utf8"), {
          context, identifier: moduleUrl,
          initializeImportMeta(meta) { meta.url = moduleUrl; },
          importModuleDynamically: async (specifier, referrer) => {
            assert(/^(\.|https?:)/.test(specifier), `unresolved import: ${specifier}`);
            const child = await getModule(new URL(specifier, referrer.identifier).href);
            await child.evaluate();
            return child;
          },
        });
        await mod.link((specifier, referrer) => {
          assert(/^(\.|https?:)/.test(specifier), `unresolved import: ${specifier}`);
          return getModule(new URL(specifier, referrer.identifier).href);
        });
        return mod;
      })());
      return modules.get(moduleUrl);
    }
    context.loadModule = async (moduleUrl) => { const mod = await getModule(moduleUrl); await mod.evaluate(); return mod.namespace; };
    return context;
  }
  const context = await makeContext(entryUrl);
  let api;
  if (esm) {
    const namespace = await context.loadModule(entryUrl);
    api = namespace;
    if (namespace.Model) context.Model = namespace.Model;
    if (namespace.maximize) context.maximize = namespace.maximize;
  } else {
    vm.runInContext(await readFile(resolveFile(entryUrl), "utf8"), context);
    api = context.Washi;
    if (context.Washi) {
      context.Model = context.Washi.Model;
      context.maximize = context.Washi.maximize;
    }
  }
  if (!context.runPlan) vm.runInContext(source, context);
  check(await timeout(context.runPlan(true, false)));
  check(await timeout(context.runPlan(false, false)));
  check(await timeout(context.runPlan(true, true)));
  assert(requests.some((url) => url.endsWith(".wasm")));
  if (api?.expr && api?.Model) {
    assert.equal(api.c, undefined);
    assert.equal(api.OFFICIAL_HIGHS_CDN_WASM_URL, undefined);
    assert.equal(api.isValidWasmHeader, undefined);
    assert.equal(api.probeWasmUrl, undefined);
    assert.equal(api.resolveBrowserWasmUrl, undefined);
    assert.equal(api.validateModelSolution, undefined);
    assert.equal(api.validateModelIntegrity, undefined);
    const expModel = new api.Model("ExpCheck");
    const expVar = expModel.continuous("x");
    const expTerm = api.expr`${1e-7} * ${expVar} + 2.5e-6`;
    assert.equal(expTerm.terms.get(expVar), 1e-7);
    assert.equal(expTerm.constant, 2.5e-6);
    const expConstr = api.expr`${expVar} <= 10`;
    assert.equal(expConstr.sense, "<=");
    assert.equal(expConstr.rhs, 10);
    const grid2d = expModel.continuous(2, 2, { prefix: "g" });
    assert(Array.isArray(grid2d) && Array.isArray(grid2d[0]));
  }
  console.log(`PASS emitted runtime: ${base}${entry} (LP / MIP / Worker, local assets only)`);
  if (api?.Model && api?.maximize) {
    for (const name of ["missing.wasm", "html-instead-of.wasm"]) {
      const failedUrl = `${origin}${base}${name}`;
      const badModel = new api.Model("InvalidWasmCheck");
      const bx = badModel.continuous("x", { lb: 0, ub: 10 });
      badModel.objective(api.maximize(bx));
      await assert.rejects(timeout(badModel.solve({ wasmUrl: failedUrl, useWorker: false })), (error) => {
        assert(error.message.includes(failedUrl), error.message);
        assert(error.message.includes("no CDN fallback"), error.message);
        return true;
      });
    }
    // The failed initialization must not poison the default solver cache.
    check(await timeout(context.runPlan(true, false)));
    assert(requests.every((url) => new URL(url).origin === origin));
    console.log(`PASS invalid / missing WASM: ${entry} (URL reported, no CDN, retry succeeds)`);
  }
  if (api?.Model && api?.maximize && api?.minimize) {
    const mStale = new api.Model("StaleRuntimeCheck");
    const xStale = mStale.continuous("x", { lb: 0, ub: 10 });
    mStale.objective(api.maximize(xStale));
    const pendingStale = mStale.solve({ useWorker: true });
    mStale.objective(api.minimize(xStale));
    await assert.rejects(timeout(pendingStale), /modified while solve\(\) was in progress/);
    assert.equal(mStale.status, "NotSolved");
    assert.equal(xStale.value, null);
  }
}

async function preparePeerBrowserAssets(fixtureDir) {
  const peerRoot = path.join(fixtureDir, "peer-esm");
  await mkdir(peerRoot, { recursive: true });
  await cp(
    path.join(fixtureDir, "node_modules/glpk.js/dist/index.js"),
    path.join(peerRoot, "glpk.js")
  );
  await cp(
    path.join(fixtureDir, "node_modules/z3-solver/build/z3-built.js"),
    path.join(peerRoot, "z3-built.js")
  );
  await cp(
    path.join(fixtureDir, "node_modules/z3-solver/build/z3-built.wasm"),
    path.join(peerRoot, "z3-built.wasm")
  );
  const z3Entry = path.join(peerRoot, "_z3-entry.mjs");
  await writeFile(
    z3Entry,
    [
      'import * as z3Browser from "../node_modules/z3-solver/build/browser.js";',
      "const init = z3Browser.init ?? z3Browser.default?.init;",
      "export { init };",
      "export default { ...(z3Browser.default ?? z3Browser), init };",
    ].join("\n")
  );
  await build({
    root: peerRoot,
    configFile: false,
    logLevel: "silent",
    build: {
      outDir: peerRoot,
      emptyOutDir: false,
      lib: {
        entry: z3Entry,
        formats: ["es"],
        fileName: () => "z3-solver.js",
      },
      rollupOptions: {
        output: { codeSplitting: false },
      },
    },
  });
  return peerRoot;
}

async function testZ3WorkerErrorAndRecovery(browserRoot, peerRoot) {
  const origin = "http://distribution.test";
  const base = "/factory/";
  const peerBase = "/peer/";
  const entryUrl = `${origin}${base}washi.js`;
  const z3Url = `${origin}${base}solvers/z3.js`;
  const peerZ3ModuleUrl = `${origin}${peerBase}z3-solver.js`;
  const peerZ3JsUrl = `${origin}${peerBase}z3-built.js`;
  const peerZ3WasmUrl = `${origin}${peerBase}z3-built.wasm`;
  const resolveFile = (url) => {
    const parsed = new URL(url, entryUrl);
    assert.equal(parsed.origin, origin, `unexpected external request: ${url}`);
    if (parsed.pathname.startsWith(peerBase)) {
      return path.join(peerRoot, parsed.pathname.slice(peerBase.length));
    }
    assert(parsed.pathname.startsWith(base));
    return path.join(browserRoot, parsed.pathname.slice(base.length));
  };
  const makeContext = async (url, isWorker = false, deliver) => {
    const context = vm.createContext({
      console, WebAssembly, performance, URL, Blob, TextDecoder, TextEncoder,
      setTimeout, clearTimeout, atob, btoa, SharedArrayBuffer,
      fetch: async (resource) => {
        const target = new URL(String(resource), url).href;
        try {
          const bytes = await readFile(resolveFile(target));
          return new Response(bytes, { headers: { "content-type": target.endsWith(".wasm") ? "application/wasm" : "text/javascript" } });
        } catch {
          return new Response("missing asset", { status: 404 });
        }
      },
    });
    context.self = context;
    context.location = new URL(url);
    context.crossOriginIsolated = true;
    context.isSecureContext = true;
    if (isWorker) {
      context.WorkerGlobalScope = class {};
      context.importScripts = (...urls) => {
        for (const resource of urls) vm.runInContext(readFileSync(resolveFile(new URL(resource, url).href), "utf8"), context);
      };
      context.postMessage = (data) => deliver({ data });
    } else {
      context.window = context;
      const scripts = [];
      context.document = {
        baseURI: `${origin}${base}index.html`,
        currentScript: { src: url, tagName: "SCRIPT" },
        getElementsByTagName: () => scripts,
        createElement: (tag) => ({
          tagName: tag.toUpperCase(), relList: { supports: () => true },
          setAttribute(name, value) { this[name] = value; },
          getAttribute(name) { return this[name]; },
        }),
        head: { appendChild(element) {
          scripts.push(element);
          readFile(resolveFile(element.src), "utf8").then((code) => {
            vm.runInContext(code, context);
            element.onload?.({ type: "load", target: element });
          }).catch((error) => element.onerror?.({ type: "error", target: element, error }));
        } },
      };
      let failMode = "async";
      let failMessage = "Worker blocked by CSP (simulated error)";
      let workerCount = 0;
      context.setFailWorker = (mode, msg = "Worker blocked by CSP (simulated error)") => {
        failMode = mode === true ? "async" : mode === false ? "none" : mode;
        failMessage = msg;
      };
      context.getWorkerCount = () => workerCount;
      context.Worker = class {
        constructor(workerUrl) {
          workerCount++;
          if (failMode === "sync") {
            throw new Error(failMessage);
          }
          if (failMode === "async") {
            setTimeout(() => {
              this.onerror?.({ message: failMessage });
            }, 10);
            return;
          }
          this.ready = makeContext(String(workerUrl), true, (event) => this.onmessage?.(event))
            .then(async (workerContext) => {
              const code = await readFile(resolveFile(workerUrl), "utf8");
              if (/^import\s/m.test(code)) await workerContext.loadModule(String(workerUrl));
              else vm.runInContext(code, workerContext);
              return workerContext;
            });
          this.ready.catch((error) => this.onerror?.({ message: error.message }));
        }
        postMessage(data) {
          this.ready?.then((workerContext) => workerContext.onmessage({ data })).catch(() => {});
        }
        terminate() {}
      };
    }
    const modules = new Map();
    const resolveSpecToUrl = (specifier, referrerUrl) => {
      if (specifier === "z3-solver") {
        return peerZ3ModuleUrl;
      }
      return new URL(specifier, referrerUrl).href;
    };
    async function getModule(moduleUrl) {
      if (!modules.has(moduleUrl)) modules.set(moduleUrl, (async () => {
        const mod = new vm.SourceTextModule(await readFile(resolveFile(moduleUrl), "utf8"), {
          context, identifier: moduleUrl,
          initializeImportMeta(meta) { meta.url = moduleUrl; },
          importModuleDynamically: async (specifier, referrer) => {
            const child = await getModule(resolveSpecToUrl(specifier, referrer.identifier));
            await child.evaluate();
            return child;
          },
        });
        await mod.link((specifier, referrer) => {
          return getModule(resolveSpecToUrl(specifier, referrer.identifier));
        });
        return mod;
      })());
      return modules.get(moduleUrl);
    }
    context.loadModule = async (moduleUrl) => { const mod = await getModule(moduleUrl); await mod.evaluate(); return mod.namespace; };
    return context;
  };

  const context = await makeContext(entryUrl);
  const washiMod = await context.loadModule(entryUrl);
  context.Model = washiMod.Model;
  const z3Mod = await context.loadModule(z3Url);

  const runCheck = () => vm.runInContext(`
    (async () => {
      const m = new Model({ solver: 'z3' });
      const a = m.bool('a');
      m.constraint(a);
      return await m.check();
    })()
  `, context);

  // Without registerZ3Solver({ z3JsUrl, z3WasmUrl }), browser Z3 must fail fast with actionable instructions
  await assert.rejects(timeout(runCheck()), (err) => {
    assert(
      err.message.includes("z3JsUrl") &&
        err.message.includes("z3WasmUrl") &&
        err.message.includes("registerZ3Solver"),
      `Expected missing Z3 URL error, got: ${err.message}`
    );
    return true;
  });
  console.log("PASS Z3 browser unconfigured: throws actionable error naming z3JsUrl, z3WasmUrl, and registerZ3Solver");

  z3Mod.registerZ3Solver({ z3JsUrl: peerZ3JsUrl, z3WasmUrl: peerZ3WasmUrl });

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  try {
    // 1. Asynchronous Worker error (e.g. CSP / CORS load failure)
    context.setFailWorker("async", "Worker blocked by CSP");
    await assert.rejects(timeout(runCheck()), (err) => {
      assert(err.message.includes("Worker blocked by CSP"), `Expected worker error but got: ${err.message}`);
      return true;
    });
    console.log("PASS Z3 worker error: internal Worker load error rejects check() promise promptly");

    // 2. Synchronous Worker constructor exception (e.g. SecurityError in browser)
    context.setFailWorker("sync", "Worker constructor synchronous failure");
    await assert.rejects(timeout(runCheck(), 5000), (err) => {
      assert(err.message.includes("Worker constructor synchronous failure"), `Expected synchronous error but got: ${err.message}`);
      return true;
    });
    console.log("PASS Z3 worker error: synchronous Worker constructor exception rejects check() promptly and invalidates runtime");

    // 3. Verify retry execution: internal asyncMutex must not remain locked.
    // A subsequent attempt must execute and reach worker creation rather than hanging indefinitely.
    context.setFailWorker("async", "Worker blocked by CSP on retry");
    await assert.rejects(timeout(runCheck(), 5000), (err) => {
      assert(err.message.includes("Worker blocked by CSP on retry"), `Expected retry worker error but got: ${err.message}`);
      return true;
    });
    console.log("PASS Z3 worker error: subsequent check() retry executes without asyncMutex deadlock");

    // 4. Verify killZ3Threads cleanup does not trigger unhandled promise rejections
    if (typeof z3Mod.killZ3Threads === "function") {
      await z3Mod.killZ3Threads();
    }
    assert.equal(unhandled.length, 0, `Detected unhandled promise rejections: ${unhandled.map((u) => u?.message || String(u)).join(", ")}`);
    console.log("PASS Z3 worker error: killZ3Threads cleanup completes cleanly without unhandledRejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
}

async function testInlineWasmAndFetchFreeVm(packageRoot) {
  const distRoot = path.join(packageRoot, "dist");
  const solversRoot = path.join(distRoot, "solvers");

  // 1. Verify inline pack entry points and type declaration exist in tarball (and obsolete #518 files are absent)
  const highsInlinePath = path.join(solversRoot, "highs-inline.js");
  const pumpkinInlinePath = path.join(solversRoot, "pumpkin-inline.js");
  const inlineDtsPath = path.join(packageRoot, "dist/types/modeler/solvers/inline-pack.d.ts");
  assert(existsSync(highsInlinePath), "npm tarball missing dist/solvers/highs-inline.js");
  assert(existsSync(pumpkinInlinePath), "npm tarball missing dist/solvers/pumpkin-inline.js");
  assert(existsSync(inlineDtsPath), "npm tarball missing dist/types/modeler/solvers/inline-pack.d.ts");
  assert(!existsSync(path.join(solversRoot, "highs-wasm-inline.js")), "obsolete highs-wasm-inline.js still shipped");
  assert(!existsSync(path.join(solversRoot, "pumpkin-wasm-inline.js")), "obsolete pumpkin-wasm-inline.js still shipped");
  assert(!existsSync(path.join(packageRoot, "dist/types/modeler/solvers/wasm-inline.d.ts")), "obsolete wasm-inline.d.ts still shipped");

  // 2. Verify default browser & Node loaders do NOT reference inline packs, browser bundles have zero Node refs, and removed binary setters are absent
  const filesToInspect = [
    path.join(distRoot, "washi.js"),
    path.join(distRoot, "washi.node.js"),
    path.join(distRoot, "washi.min.js"),
  ];
  for (const entry of await readdir(distRoot, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".js") && !filesToInspect.includes(path.join(distRoot, entry.name))) {
      filesToInspect.push(path.join(distRoot, entry.name));
    }
  }
  for (const entry of await readdir(solversRoot, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith(".js") && !entry.name.endsWith("-inline.js")) {
      filesToInspect.push(path.join(solversRoot, entry.name));
    }
  }
  for (const filePath of filesToInspect) {
    const code = await readFile(filePath, "utf8");
    assert(
      !code.includes("highs-inline") &&
        !code.includes("pumpkin-inline") &&
        !code.includes("highs-wasm-inline") &&
        !code.includes("pumpkin-wasm-inline"),
      `Default bundle ${filePath} must not reference *-inline packs`
    );
    const rel = path.relative(distRoot, filePath).replaceAll("\\", "/");
    const isNodeOnly =
      rel === "washi.node.js" ||
      rel.includes(".node.js") ||
      rel.startsWith("solvers/node-") ||
      rel === "solvers/highs-runtime.js" ||
      rel === "solvers/highs-node-runtime.js" ||
      rel === "solvers/pumpkin-node-runtime.js";
    if (rel.startsWith("solvers/") && rel.includes("lp-writer")) {
      assert(
        !/instanceof\s+QuadExpr\b/.test(code) && !/\bclass\s+QuadExpr\b/.test(code),
        `Solver chunk ${rel} must not duplicate QuadExpr or rely on instanceof QuadExpr`
      );
    }
    if (!isNodeOnly) {
      assert(
        !/["'`](?:node:(?:fs|fs\/promises|path|url)|glpk\.js\/node)["'`]/.test(code),
        `Browser-reachable bundle ${rel} must not contain node:* or glpk.js/node references`
      );
    }
  }

  for (const modUrl of [
    `file://${distRoot}/washi.node.js`,
    `file://${solversRoot}/highs.node.js`,
    `file://${solversRoot}/pumpkin.node.js`,
  ]) {
    const mod = await import(modUrl);
    for (const removedApi of [
      "setHighsWasmBinary",
      "getHighsWasmBinary",
      "setPumpkinWasmBinary",
      "getPumpkinWasmBinary",
      "latchDefaultWasmSource",
      "peekLatchedDefaultWasmSource",
      "bindWorkerEmbeddedWasm",
    ]) {
      assert.equal(mod[removedApi], undefined, `${modUrl} must not export ${removedApi}`);
    }
  }
  console.log("PASS npm tarball: unified dist inline packs isolated, zero node:* leaks in browser bundles, zero binary setters");

  // 3. Execute browser ESM and Classic <script> IIFE bundles in VM with fetch() unconditionally blocked (connect-src 'none')
  const origin = "http://distribution.test";
  const base = "/factory/";
  const resolveFile = (url, baseUrl) => {
    const parsed = new URL(url, baseUrl);
    assert.equal(parsed.origin, origin, `unexpected external request: ${url}`);
    assert(parsed.pathname.startsWith(base));
    return path.join(distRoot, parsed.pathname.slice(base.length));
  };
  let fetchCalls = 0;
  const makeContext = async (url, isWorker = false, deliver) => {
    const context = vm.createContext({
      console, WebAssembly, performance, URL, Blob, TextDecoder, TextEncoder,
      setTimeout, clearTimeout, atob, btoa,
      fetch: async (resource) => {
        fetchCalls++;
        throw new Error(`fetch() blocked by connect-src 'none': ${String(resource)}`);
      },
    });
    context.self = context;
    context.location = new URL(url);
    if (isWorker) {
      context.WorkerGlobalScope = class {};
      context.postMessage = (data) => deliver({ data });
    } else {
      context.window = context;
      context.document = {
        baseURI: `${origin}${base}index.html`,
        currentScript: { src: `${origin}${base}washi.min.js`, tagName: "SCRIPT" },
      };
      context.Worker = class {
        constructor(workerUrl) {
          this.ready = makeContext(String(workerUrl), true, (event) => this.onmessage?.(event))
            .then(async (workerContext) => {
              const code = await readFile(resolveFile(workerUrl, url), "utf8");
              if (/^import\s/m.test(code)) await workerContext.loadModule(String(workerUrl));
              else vm.runInContext(code, workerContext);
              return workerContext;
            });
          this.ready.catch((error) => this.onerror?.({ message: error.message }));
        }
        postMessage(data) {
          this.ready.then((workerContext) => workerContext.onmessage({ data })).catch(() => {});
        }
        terminate() {}
      };
    }
    const modules = new Map();
    async function getModule(moduleUrl) {
      if (!modules.has(moduleUrl)) modules.set(moduleUrl, (async () => {
        const mod = new vm.SourceTextModule(await readFile(resolveFile(moduleUrl, url), "utf8"), {
          context, identifier: moduleUrl,
          initializeImportMeta(meta) { meta.url = moduleUrl; },
          importModuleDynamically: async (specifier, referrer) => {
            assert(/^(\.|https?:)/.test(specifier), `unresolved import: ${specifier}`);
            const child = await getModule(new URL(specifier, referrer.identifier).href);
            await child.evaluate();
            return child;
          },
        });
        await mod.link((specifier, referrer) => {
          assert(/^(\.|https?:)/.test(specifier), `unresolved import: ${specifier}`);
          return getModule(new URL(specifier, referrer.identifier).href);
        });
        return mod;
      })());
      return modules.get(moduleUrl);
    }
    context.loadModule = async (moduleUrl) => { const mod = await getModule(moduleUrl); await mod.evaluate(); return mod.namespace; };
    return context;
  };

  async function runFetchFreeSuite(washiApi, label) {
    for (const useWorker of [false, true]) {
      const m = new washiApi.Model(`VmInlineHighs_${label}_${useWorker}`, { sense: "Maximize" });
      const x = m.integer("x", { lb: 0 });
      const y = m.integer("y", { lb: 0 });
      m.objective(washiApi.maximize(washiApi.expr`30 * ${x} + 50 * ${y}`));
      m.constraint(washiApi.expr`${x} + 2 * ${y} <= 40`);
      m.constraint(washiApi.expr`2 * ${x} + ${y} <= 50`);
      const status = await timeout(m.solve({ useWorker }));
      assert.equal(status, "Optimal");
      assert.equal(m.objectiveValue, 1100);
      assert.equal(x.value, 20);
      assert.equal(y.value, 10);

      const qp = new washiApi.Model(`VmInlineHighsQP_${label}_${useWorker}`);
      const tech = qp.continuous("tech", { lb: 0, ub: 1 });
      const bonds = qp.continuous("bonds", { lb: 0, ub: 1 });
      qp.objective(washiApi.minimize(washiApi.expr`0.04 * ${tech} ^ 2 + 0.005 * ${bonds} ^ 2`));
      qp.constraint(washiApi.expr`${tech} + ${bonds} == 1`, "budget");
      qp.constraint(washiApi.expr`0.14 * ${tech} + 0.04 * ${bonds} >= 0.08`, "min_return");
      assert.equal(await timeout(qp.solve({ useWorker })), "Optimal");
      assert(Math.abs(tech.value - 0.4) < 1e-4, `Expected tech ≈ 0.4, got ${tech.value}`);
      assert(Math.abs(bonds.value - 0.6) < 1e-4, `Expected bonds ≈ 0.6, got ${bonds.value}`);
      assert(Math.abs(qp.objectiveValue - 0.0082) < 1e-5, `Expected obj ≈ 0.0082, got ${qp.objectiveValue}`);
      assert.equal(qp.verify().valid, true);

      const pOpt = new washiApi.Model(`VmInlinePumpkin_${label}_${useWorker}`, { solver: "pumpkin" });
      const px = pOpt.integer("px", { lb: 0, ub: 10 });
      pOpt.constraint(washiApi.expr`${px} <= 6`);
      pOpt.objective(washiApi.maximize(washiApi.expr`10 * ${px}`));
      assert.equal(await timeout(pOpt.solve({ useWorker })), "Optimal");
      assert.equal(pOpt.objectiveValue, 60);
      assert.equal(px.value, 6);

      const pChk = new washiApi.Model(`VmInlinePumpkinCheck_${label}_${useWorker}`, { solver: "pumpkin" });
      const pa = pChk.bool("pa");
      pChk.constraint(pa, "must_pa");
      pChk.constraint(pa.not(), "forbid_pa");
      const chkRes = await timeout(pChk.check({ useWorker }));
      assert.equal(chkRes.status, "Unsat");
      assert(chkRes.unsatCore?.includes("must_pa") && chkRes.unsatCore?.includes("forbid_pa"));
    }
  }

  const highsInlineCode = await readFile(highsInlinePath, "utf8");
  const pumpkinInlineCode = await readFile(pumpkinInlinePath, "utf8");
  const washiMinCode = await readFile(path.join(distRoot, "washi.min.js"), "utf8");

  // 3a. ESM core-then-pack and pack-then-core
  for (const order of ["core-first", "pack-first"]) {
    const context = await makeContext(`${origin}${base}washi.js`);
    let washiMod;
    if (order === "core-first") {
      washiMod = await context.loadModule(`${origin}${base}washi.js`);
      await context.loadModule(`${origin}${base}solvers/highs-inline.js`);
      await context.loadModule(`${origin}${base}solvers/pumpkin-inline.js`);
    } else {
      await context.loadModule(`${origin}${base}solvers/highs-inline.js`);
      await context.loadModule(`${origin}${base}solvers/pumpkin-inline.js`);
      washiMod = await context.loadModule(`${origin}${base}washi.js`);
    }
    assert.equal(washiMod.setHighsWasmBinary, undefined);
    assert.equal(washiMod.setPumpkinWasmBinary, undefined);
    await runFetchFreeSuite(washiMod, `esm_${order}`);
  }

  // 3b. Classic IIFE core-then-pack, pack-then-core, and duplicate pack idempotency
  for (const order of ["core-first", "pack-first"]) {
    const context = await makeContext(`${origin}${base}washi.min.js`);
    if (order === "core-first") {
      vm.runInContext(washiMinCode, context);
      vm.runInContext(highsInlineCode, context);
      vm.runInContext(pumpkinInlineCode, context);
      // Duplicate registration must be idempotent
      vm.runInContext(highsInlineCode, context);
      vm.runInContext(pumpkinInlineCode, context);
    } else {
      vm.runInContext(highsInlineCode, context);
      vm.runInContext(pumpkinInlineCode, context);
      vm.runInContext(washiMinCode, context);
    }
    assert.equal(context.Washi.setHighsWasmBinary, undefined);
    assert.equal(context.Washi.setPumpkinWasmBinary, undefined);
    await runFetchFreeSuite(context.Washi, `iife_${order}`);
  }
  assert.equal(fetchCalls, 0, `Expected zero fetch() calls in inline pack mode, got ${fetchCalls}`);

  // 3c. Late registration after first initialization must stay latched to URL on both main thread and Worker
  {
    const lateCtx = await makeContext(`${origin}${base}washi.js`);
    const washiMod = await lateCtx.loadModule(`${origin}${base}washi.js`);
    const mh1 = new washiMod.Model("LateHighs1");
    const hx1 = mh1.continuous("x", { lb: 0, ub: 5 });
    mh1.objective(washiMod.maximize(hx1));
    await assert.rejects(timeout(mh1.solve({ useWorker: false })), /fetch\(\) blocked/);

    const mp1 = new washiMod.Model("LatePumpkin1", { solver: "pumpkin" });
    mp1.constraint(mp1.bool("a"));
    await assert.rejects(timeout(mp1.check({ useWorker: false })), /fetch\(\) blocked/);

    await lateCtx.loadModule(`${origin}${base}solvers/highs-inline.js`);
    await lateCtx.loadModule(`${origin}${base}solvers/pumpkin-inline.js`);

    for (const useWorker of [false, true]) {
      const mh2 = new washiMod.Model(`LateHighs2_${useWorker}`);
      const hx2 = mh2.continuous("x", { lb: 0, ub: 5 });
      mh2.objective(washiMod.maximize(hx2));
      await assert.rejects(timeout(mh2.solve({ useWorker })), /fetch\(\) blocked/);

      const mp2 = new washiMod.Model(`LatePumpkin2_${useWorker}`, { solver: "pumpkin" });
      mp2.constraint(mp2.bool("a"));
      await assert.rejects(timeout(mp2.check({ useWorker })), /fetch\(\) blocked/);
    }
  }
  console.log("PASS fetch-free VM: HiGHS & Pumpkin inline packs solve & check in ESM and Classic IIFE (both load orders, main-thread & worker, zero fetch, and late-load latching)");
}

let failed = false;
try {
  const pack = JSON.parse(npm(["pack", "--ignore-scripts", "--json", "--pack-destination", fixture], process.cwd()))[0];
  await writeFile(path.join(fixture, "package.json"), JSON.stringify({ private: true, type: "module" }));
  npm(["install", "--ignore-scripts", "--omit=optional", "--no-audit", "--no-fund", path.join(fixture, pack.filename)]);
  const packageRoot = path.join(fixture, "node_modules/@ohtaman/washi");
  const packedPaths = pack.files.map((f) => f.path);
  const packedRootReadmes = packedPaths.filter((p) => !p.includes("/") && /^readme(?:[.-].*)?$/i.test(p));
  assert.deepEqual(
    packedRootReadmes,
    ["README.md"],
    `npm tarball must ship only README.md at package root, got: ${JSON.stringify(packedRootReadmes)}`
  );
  for (const excludedReadme of ["README.ja.md", "README.zh-CN.md", "README-ja.md", "README-zh-CN.md"]) {
    assert(!existsSync(path.join(packageRoot, excludedReadme)), `npm tarball must not contain ${excludedReadme}`);
  }
  const shippedReadme = await readFile(path.join(packageRoot, "README.md"), "utf8");
  assert(shippedReadme.includes("Mathematical Optimization Modeler in TypeScript"), "npm tarball README.md missing English header");
  assert(shippedReadme.includes("https://washi.ohtaman.dev/"), "npm tarball README.md missing canonical docs URL");
  assert(!shippedReadme.includes("https://washi.ohtaman.dev/ja/"), "npm tarball README.md must not point to /ja/ docs");
  assert(!shippedReadme.includes("https://washi.ohtaman.dev/zh/"), "npm tarball README.md must not point to /zh/ docs");
  const shippedReadmeProse = shippedReadme.replace(/```[\s\S]*?```/g, "");
  assert(shippedReadmeProse.includes("https://washi.ohtaman.dev/washi-header-dark.png"), "npm tarball README.md missing dark header URL");
  assert(shippedReadmeProse.includes("https://washi.ohtaman.dev/washi-header-light.png"), "npm tarball README.md missing light header URL");
  assert(!shippedReadmeProse.includes("./assets/"), "npm tarball README.md must not use relative ./assets/ URLs");
  for (const target of [
    ...[...shippedReadmeProse.matchAll(/\]\(([^)\s]+)\)/g)].map((m) => m[1]),
    ...[...shippedReadmeProse.matchAll(/\b(?:href|src|srcset)=["']([^"']+)["']/g)].map((m) => m[1]),
  ]) {
    assert(/^https:\/\//.test(target), `npm tarball README.md contains non-HTTPS link/attribute: ${target}`);
  }
  console.log("PASS npm tarball: ships only English README.md with absolute URLs");
  const shippedAgentGuide = await readFile(path.join(packageRoot, "docs/getting-started/ai-agents.md"), "utf8");
  assert(shippedAgentGuide.includes("# AI Coding Agent Quick-Reference Guide"), "npm tarball missing AI agent guide");
  assert(!existsSync(path.join(packageRoot, "docs/getting-started/ecosystem.md")), "npm tarball should not contain removed ecosystem.md");
  assert(!existsSync(path.join(packageRoot, "docs/ja/getting-started/ai-agents.md")), "npm tarball should not contain removed docs/ja/getting-started/ai-agents.md");
  assert(!existsSync(path.join(packageRoot, "docs/zh/getting-started/ai-agents.md")), "npm tarball should not contain removed docs/zh/getting-started/ai-agents.md");
  const shippedAgentSkill = await readFile(path.join(packageRoot, "skills/washi/SKILL.md"), "utf8");
  assert(shippedAgentSkill.includes("name: washi"), "npm tarball missing Agent Skill frontmatter");
  assert(shippedAgentSkill.includes("# WaSHI Modeling & Verification Skill"), "npm tarball missing Agent Skill heading");
  const shippedSingleHtmlRef = await readFile(path.join(packageRoot, "skills/washi/references/single-html.md"), "utf8");
  assert(
    shippedSingleHtmlRef.includes("# WaSHI Single-File Offline HTML App Guide"),
    "npm tarball missing single-html reference heading",
  );
  assert(
    shippedSingleHtmlRef.includes("washiSingleHtmlWasmPlugin"),
    "npm tarball single-html reference missing Vite plugin recipe",
  );
  assert(
    !existsSync(path.join(packageRoot, "skills/washi-single-html/SKILL.md")),
    "npm tarball should not ship removed standalone skills/washi-single-html/SKILL.md",
  );
  const shippedLlmsTxt = await readFile(path.join(packageRoot, "llms.txt"), "utf8");
  assert(shippedLlmsTxt.includes("# WaSHI (@ohtaman/washi)"), "npm tarball missing llms.txt");
  assert(shippedLlmsTxt.includes("docs/getting-started/ai-agents.md"), "npm tarball llms.txt missing docs/getting-started/ai-agents.md link");
  const shippedLlmsFullTxt = await readFile(path.join(packageRoot, "llms-full.txt"), "utf8");
  assert(shippedLlmsFullTxt.includes("# AI Coding Agent Quick-Reference Guide"), "npm tarball missing llms-full.txt");
  for (const [artifactName, artifactText, minCount] of [
    ["llms.txt", shippedLlmsTxt, 25],
    ["llms-full.txt", shippedLlmsFullTxt, 15],
  ]) {
    const relTargets = [...artifactText.matchAll(/\]\(([^)\s]+)\)/g)]
      .map((m) => m[1])
      .filter((target) => !/^(?:https?:\/\/|mailto:|#)/i.test(target));
    assert(
      relTargets.length >= minCount,
      `Expected at least ${minCount} relative links in shipped ${artifactName}, got ${relTargets.length}`
    );
    for (const target of relTargets) {
      const cleanTarget = target.split("#")[0];
      const shippedTarget = await readFile(path.join(packageRoot, cleanTarget), "utf8");
      assert(shippedTarget.trim().length > 0, `npm tarball ${artifactName} has broken relative link: ${target}`);
    }
  }
  const { Model, maximize, minimize, expr } = await import(new URL(`file://${packageRoot}/dist/washi.node.js`));
  const model = new Model("PackedNode");
  const x = model.continuous("x", { lb: 0, ub: 10 });
  model.objective(maximize(x.mul(3)));
  assert.equal(await model.solve(), "Optimal");
  assert.equal(model.objectiveValue, 30);

  // Verify QP objective is preserved across bundled core/solver chunks (Issue #546)
  const portfolioQp = new Model("PortfolioQP");
  const tech = portfolioQp.continuous("tech", { lb: 0, ub: 1 });
  const bonds = portfolioQp.continuous("bonds", { lb: 0, ub: 1 });
  portfolioQp.objective(minimize(expr`0.04 * ${tech} ^ 2 + 0.005 * ${bonds} ^ 2`));
  portfolioQp.constraint(expr`${tech} + ${bonds} == 1`, "budget");
  portfolioQp.constraint(expr`0.14 * ${tech} + 0.04 * ${bonds} >= 0.08`, "min_return");
  assert.equal(await portfolioQp.solve(), "Optimal");
  assert(Math.abs(tech.value - 0.4) < 1e-4, `Expected tech ≈ 0.4, got ${tech.value}`);
  assert(Math.abs(bonds.value - 0.6) < 1e-4, `Expected bonds ≈ 0.6, got ${bonds.value}`);
  assert(Math.abs(portfolioQp.objectiveValue - 0.0082) < 1e-5, `Expected obj ≈ 0.0082, got ${portfolioQp.objectiveValue}`);
  assert.equal(portfolioQp.verify().valid, true);

  const mixedQp = new Model("MixedQP");
  const qx = mixedQp.continuous("x", { lb: 0, ub: 10 });
  const qy = mixedQp.continuous("y", { lb: 0, ub: 10 });
  mixedQp.objective(minimize(expr`0.5 * ${qx} ^ 2 + 0.5 * ${qy} ^ 2 - 5 * ${qx} - 5 * ${qy} + 30`));
  mixedQp.constraint(expr`${qx} + ${qy} <= 10`, "cap");
  assert.equal(await mixedQp.solve(), "Optimal");
  assert(Math.abs(qx.value - 5) < 1e-4, `Expected x ≈ 5, got ${qx.value}`);
  assert(Math.abs(qy.value - 5) < 1e-4, `Expected y ≈ 5, got ${qy.value}`);
  assert(Math.abs(mixedQp.objectiveValue - 5) < 1e-4, `Expected obj ≈ 5, got ${mixedQp.objectiveValue}`);
  assert.equal(mixedQp.verify().valid, true);
  console.log("PASS npm tarball: Node.js solve without optional peers + shipped AI agent guide, skill, llms.txt, llms-full.txt & docs");

  // Verify unimported optional peer solver errors
  await assert.rejects(async () => model.solve({ solver: "glpk" }), (err) => {
    assert(err.message.includes("Please import '@ohtaman/washi/solvers/glpk'"));
    return true;
  });
  await assert.rejects(async () => model.solve({ solver: "z3" }), (err) => {
    assert(err.message.includes("Please import '@ohtaman/washi/solvers/z3'"));
    return true;
  });
  console.log("PASS npm tarball: unimported optional GLPK and Z3 solvers throw helpful import errors in Node.js");

  // Verify bundled Pumpkin works out of the box in Node.js WITHOUT importing @ohtaman/washi/solvers/pumpkin or installing optional peers
  const pumpkinOptModel = new Model("PumpkinNodeOpt", { solver: "pumpkin" });
  const px = pumpkinOptModel.integer("px", { lb: 0, ub: 10 });
  pumpkinOptModel.constraint(px.le(6));
  pumpkinOptModel.objective(maximize(px.mul(4)));
  assert.equal(await pumpkinOptModel.solve(), "Optimal");
  assert.equal(pumpkinOptModel.objectiveValue, 24);
  assert.equal(px.value, 6);

  const pumpkinWarmModel = new Model("PumpkinNodeWarm", { solver: "pumpkin" });
  const pw4 = pumpkinWarmModel.binary("pw4", { initialValue: 1 });
  const pw3 = pumpkinWarmModel.binary("pw3");
  const pw2 = pumpkinWarmModel.binary("pw2");
  const pw1 = pumpkinWarmModel.binary("pw1", { initialValue: 1 });
  pumpkinWarmModel.constraint(pw1.add(pw2).add(pw3).add(pw4).le(2));
  pumpkinWarmModel.constraint(pw1.add(pw2).ge(1));
  pumpkinWarmModel.constraint(pw3.add(pw4).ge(1));
  pumpkinWarmModel.objective(maximize(pw1.mul(10).add(pw2.mul(10)).add(pw3.mul(10)).add(pw4.mul(10))));
  assert.equal(await pumpkinWarmModel.solve(), "Optimal");
  assert.deepEqual([pw1.value, pw2.value, pw3.value, pw4.value], [1, 0, 0, 1]);
  assert.equal((await pumpkinWarmModel.check()).status, "Sat");
  assert.deepEqual([pw1.value, pw2.value, pw3.value, pw4.value], [1, 0, 0, 1]);

  const pumpkinCheckModel = new Model("PumpkinNodeCheck", { solver: "pumpkin" });
  const pa = pumpkinCheckModel.bool("pa");
  const pb = pumpkinCheckModel.integer("pb", { lb: 0, ub: 5 });
  pumpkinCheckModel.constraint(pa, "require_pa");
  pumpkinCheckModel.constraint(pa.not(), "forbid_pa");
  pumpkinCheckModel.constraint(pb.ge(1), "unrelated");
  const pumpkinCheckRes = await pumpkinCheckModel.check();
  assert.equal(pumpkinCheckRes.status, "Unsat");
  assert(pumpkinCheckRes.unsatCore?.includes("require_pa"));
  assert(!pumpkinCheckRes.unsatCore?.includes("unrelated"));
  // Verify subpath solver APIs work symmetrically with root exports in Node.js
  const highsSubpath = await import(new URL(`file://${packageRoot}/dist/solvers/highs.node.js`));
  const pumpkinSubpath = await import(new URL(`file://${packageRoot}/dist/solvers/pumpkin.node.js`));
  assert.equal(typeof highsSubpath.HighsSolver, "function");
  assert.equal(typeof highsSubpath.setHighsWasmUrl, "function");
  assert.equal(typeof pumpkinSubpath.PumpkinSolver, "function");
  assert.equal(typeof pumpkinSubpath.setPumpkinWasmUrl, "function");
  console.log("PASS npm tarball: Pumpkin solves and extracts unsatCore out of the box in Node.js without extra imports or peer dependencies");

  // Verify unified dist/ layout: single copy of HiGHS/Pumpkin WASM & inline packs, zero dist/lib/ or dist/browser/ or unbundled GLPK/Z3 binaries
  assert.deepEqual(
    packedPaths.filter((p) => /^(?:dist\/(?:lib|browser|demo|site)\/|.*(?:z3-assets\.js|z3-built\.|glpk\.min\.js|z3\.min\.js))/.test(p)),
    [],
    `Unexpected split/site/unbundled paths in tarball: ${JSON.stringify(packedPaths)}`
  );
  for (const singleRel of [
    "dist/solvers/highs.wasm",
    "dist/solvers/pumpkin.wasm",
    "dist/solvers/highs-inline.js",
    "dist/solvers/pumpkin-inline.js",
    "dist/washi.js",
    "dist/washi.node.js",
    "dist/washi.min.js",
  ]) {
    assert.equal(
      packedPaths.filter((p) => p === singleRel).length,
      1,
      `Expected exactly one tarball entry for ${singleRel}`
    );
  }
  const packedBrowserGlpk = await readFile(path.join(packageRoot, "dist/solvers/glpk.js"), "utf8");
  assert(packedBrowserGlpk.length < 50_000, `Expected thin unbundled dist/solvers/glpk.js wrapper, got ${packedBrowserGlpk.length} bytes`);
  assert(packedBrowserGlpk.includes("glpk.js") && !packedBrowserGlpk.includes("glpk.js/node"), "dist/solvers/glpk.js must keep glpk.js external and exclude glpk.js/node");
  const packedBrowserZ3 = await readFile(path.join(packageRoot, "dist/solvers/z3.js"), "utf8");
  assert(packedBrowserZ3.length < 80_000, `Expected thin unbundled dist/solvers/z3.js wrapper, got ${packedBrowserZ3.length} bytes`);
  assert(packedBrowserZ3.includes("z3-solver") && !packedBrowserZ3.includes("setZ3Assets"), "dist/solvers/z3.js must keep z3-solver external and drop setZ3Assets");
  const z3Subpath = await import(new URL(`file://${packageRoot}/dist/solvers/z3.js`));
  assert.equal(typeof z3Subpath.registerZ3Solver, "function");
  assert.equal(z3Subpath.setZ3Assets, undefined);
  console.log("PASS npm tarball: unified dist/ layout verified (single WASM copy, zero dist/lib or dist/browser, unbundled GLPK/Z3)");

  // Install optional peers in fixture to test remaining solver plugins and Node.js "exports" ("node" condition)
  npm(["install", "--ignore-scripts", "glpk.js", "z3-solver"], fixture);
  const peerRoot = await preparePeerBrowserAssets(fixture);

  await writeFile(
    path.join(fixture, "node-exports-check.mjs"),
    [
      `import assert from "node:assert/strict";`,
      `import { Model, maximize } from "@ohtaman/washi";`,
      `import { setHighsWasmUrl } from "@ohtaman/washi/solvers/highs";`,
      `import { setPumpkinWasmUrl } from "@ohtaman/washi/solvers/pumpkin";`,
      `import "@ohtaman/washi/solvers/glpk";`,
      `import { killZ3Threads } from "@ohtaman/washi/solvers/z3";`,
      `assert(import.meta.resolve("@ohtaman/washi").endsWith("/dist/washi.node.js"));`,
      `assert(import.meta.resolve("@ohtaman/washi/solvers/highs").endsWith("/dist/solvers/highs.node.js"));`,
      `assert(import.meta.resolve("@ohtaman/washi/solvers/pumpkin").endsWith("/dist/solvers/pumpkin.node.js"));`,
      `assert(import.meta.resolve("@ohtaman/washi/solvers/glpk").endsWith("/dist/solvers/glpk.node.js"));`,
      `assert(import.meta.resolve("@ohtaman/washi/solvers/z3").endsWith("/dist/solvers/z3.js"));`,
      `assert.equal(typeof setHighsWasmUrl, "function");`,
      `assert.equal(typeof setPumpkinWasmUrl, "function");`,
      `const m = new Model("ExportsNode", { solver: "highs" });`,
      `const x = m.continuous("x", { lb: 0, ub: 6 }); m.objective(maximize(x.mul(3)));`,
      `assert.equal(await m.solve(), "Optimal"); assert.equal(m.objectiveValue, 18);`,
      `const mp = new Model("ExportsPumpkin", { solver: "pumpkin" });`,
      `const xp = mp.integer("xp", { lb: 0, ub: 4 }); mp.objective(maximize(xp.mul(5)));`,
      `assert.equal(await mp.solve(), "Optimal"); assert.equal(mp.objectiveValue, 20);`,
      `const mg = new Model("ExportsGlpk", { solver: "glpk" });`,
      `const xg = mg.continuous("xg", { lb: 0, ub: 10 }); mg.objective(maximize(xg.mul(5)));`,
      `assert.equal(await mg.solve(), "Optimal"); assert.equal(mg.objectiveValue, 50);`,
      `const mz = new Model("ExportsZ3", { solver: "z3" });`,
      `const za = mz.bool("za"); mz.constraint(za);`,
      `const zr = await mz.check(); assert.equal(zr.status, "Sat"); assert.equal(zr.values.za, true);`,
      `await killZ3Threads();`,
    ].join("\n")
  );
  execFileSync("node", [path.join(fixture, "node-exports-check.mjs")], {
    cwd: fixture,
    stdio: "pipe",
  });
  console.log("PASS npm tarball: Node.js resolves exports 'node' condition cleanly across all 4 solvers");

  await writeFile(path.join(fixture, "index.html"), '<script type="module" src="./main.js"></script>');
  await writeFile(
    path.join(fixture, "main.js"),
    [
      `import { Model, maximize } from '@ohtaman/washi';`,
      `import '@ohtaman/washi/solvers/glpk';`,
      `import { registerZ3Solver } from '@ohtaman/washi/solvers/z3';`,
      `registerZ3Solver({`,
      `  z3JsUrl: new URL('z3-solver/build/z3-built.js', import.meta.url).href,`,
      `  z3WasmUrl: new URL('z3-solver/build/z3-built.wasm', import.meta.url).href,`,
      `});`,
      source,
      `window.runPumpkinCheck = async (useWorker = false) => {`,
      `  const pm = new Model('PumpkinBundler', { solver: 'pumpkin' });`,
      `  const px = pm.integer('px', { lb: 0, ub: 6 });`,
      `  pm.objective(maximize(px.mul(10)));`,
      `  const status = await pm.solve({ useWorker });`,
      `  return { status, objective: pm.objectiveValue, px: px.value };`,
      `};`,
      `window.runGlpkCheck = async () => {`,
      `  const gm = new Model('GlpkBundler', { solver: 'glpk' });`,
      `  const gx = gm.integer('gx', { lb: 0, ub: 7 });`,
      `  gm.objective(maximize(gx.mul(4)));`,
      `  const status = await gm.solve();`,
      `  return { status, objective: gm.objectiveValue, gx: gx.value };`,
      `};`,
      `window.runZ3Check = async () => {`,
      `  const zm = new Model('Z3Bundler', { solver: 'z3' });`,
      `  const za = zm.bool('za');`,
      `  zm.constraint(za);`,
      `  const res = await zm.check();`,
      `  return { status: res.status, za: res.values.za };`,
      `};`,
    ].join("\n")
  );
  const viteRoot = path.join(fixture, "vite-output");
  await build({ root: fixture, configFile: false, base: "./", logLevel: "warn", build: { outDir: viteRoot } });
  const html = await readFile(path.join(viteRoot, "index.html"), "utf8");
  const viteEntry = html.match(/src="\.\/([^"]+)"/)[1];
  await runtime(viteRoot, viteEntry, true);

  const viteFiles = (await readdir(viteRoot, { recursive: true })).map(String);
  assert(viteFiles.some(f => f.includes("z3-built") && f.endsWith(".js")), "Vite output missing z3-built.js");
  assert(viteFiles.some(f => f.includes("z3-built") && f.endsWith(".wasm")), "Vite output missing z3-built.wasm");
  assert(viteFiles.some(f => f.includes("highs") && f.endsWith(".wasm")), "Vite output missing highs.wasm");
  assert(viteFiles.some(f => f.includes("highs-worker") && f.endsWith(".js")), "Vite output missing highs-worker.js");
  assert(viteFiles.some(f => f.includes("pumpkin") && f.endsWith(".wasm")), "Vite output missing pumpkin.wasm");
  assert(viteFiles.some(f => f.includes("pumpkin-worker") && f.endsWith(".js")), "Vite output missing pumpkin-worker.js");
  console.log("PASS consumer Vite build: discovers and emits Z3, HiGHS, and Pumpkin assets");

  const webpackRoot = path.join(fixture, "webpack-output");
  await new Promise((resolve, reject) => webpack({
    mode: "production", target: "web", context: fixture,
    entry: path.join(fixture, "main.js"),
    output: { path: webpackRoot, filename: "app.js", assetModuleFilename: "[name]-[contenthash][ext]" }, performance: { hints: false },
  }, (error, stats) => {
    if (error || stats.hasErrors()) reject(error ?? new Error(stats.toString({ all: false, errors: true })));
    else resolve();
  }));
  await runtime(webpackRoot, "app.js", false);

  const webpackFiles = (await readdir(webpackRoot, { recursive: true })).map(String);
  assert(webpackFiles.some(f => f.includes("z3-built") && f.endsWith(".js")), "Webpack output missing z3-built.js");
  assert(webpackFiles.some(f => f.includes("z3-built") && f.endsWith(".wasm")), "Webpack output missing z3-built.wasm");
  assert(webpackFiles.some(f => f.includes("highs") && f.endsWith(".wasm")), "Webpack output missing highs.wasm");
  assert(webpackFiles.some(f => f.includes("pumpkin") && f.endsWith(".wasm")), "Webpack output missing pumpkin.wasm");
  const webpackJsFiles = webpackFiles.filter(f => f !== "app.js" && f.endsWith(".js"));
  const hasPumpkinWorkerChunk = (
    await Promise.all(webpackJsFiles.map(async (f) => (await readFile(path.join(webpackRoot, f), "utf8")).includes("check_with_callback")))
  ).some(Boolean);
  assert(hasPumpkinWorkerChunk, "Webpack output missing Pumpkin worker chunk");
  for (const wf of webpackFiles.filter((f) => f.endsWith(".js"))) {
    const wCode = await readFile(path.join(webpackRoot, wf), "utf8");
    assert(!/file:\/\/\//.test(wCode), `Webpack bundle ${wf} leaked local file:/// path`);
  }
  console.log("PASS consumer Webpack build: discovers and emits Z3, HiGHS, and Pumpkin assets with zero file:/// leaks");

  await runtime(path.join(packageRoot, "dist"), "washi.js", true);
  await runtime(path.join(packageRoot, "dist"), "washi.min.js", false);
  await runtime(viteRoot, viteEntry, true, "/");
  await runtime(webpackRoot, "app.js", false, "/");
  await runtime(path.join(packageRoot, "dist"), "washi.js", true, "/");
  await runtime(path.join(packageRoot, "dist"), "washi.min.js", false, "/");

  await testZ3WorkerErrorAndRecovery(path.join(packageRoot, "dist"), peerRoot);
  await testInlineWasmAndFetchFreeVm(packageRoot);

  if (process.env.RUN_DISTRIBUTION_BROWSER === "1") {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ headless: true, args: ["--no-sandbox"] });
    const servers = [];
    async function serve(root, coopCoep = false) {
      const server = createServer(async (req, res) => {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        if (coopCoep) {
          res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
          res.setHeader("Cross-Origin-Embedder-Policy", "require-corp");
        }
        const pathname = new URL(req.url, "http://localhost").pathname;
        try {
          const relative = pathname.startsWith("/factory/") ? pathname.slice("/factory/".length) : pathname.slice(1);
          const bytes = await readFile(path.join(root, relative));
          res.setHeader("Content-Type", pathname.endsWith(".wasm") ? "application/wasm" : pathname.endsWith(".html") ? "text/html" : "text/javascript");
          res.end(bytes);
        } catch { res.writeHead(404); res.end("missing asset"); }
      });
      await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
      servers.push(server);
      return `http://127.0.0.1:${server.address().port}`;
    }
    let viteDevServer = null;
    try {
      const cdn = await serve(path.join(packageRoot, "dist"));
      const cdnIsolated = await serve(path.join(packageRoot, "dist"), true);
      const peerCdn = await serve(peerRoot, true);
      await mkdir(path.join(fixture, "pages"));

      // Verify consumer Vite dev (without optimizeDeps.exclude), Vite build, and Webpack 5 build solve HiGHS (both worker modes), Pumpkin (both worker modes), GLPK, and Z3 in Chromium
      viteDevServer = await createViteDevServer({
        root: fixture,
        configFile: false,
        logLevel: "silent",
        server: {
          host: "127.0.0.1",
          port: 0,
          strictPort: false,
          headers: {
            "Cross-Origin-Opener-Policy": "same-origin",
            "Cross-Origin-Embedder-Policy": "require-corp",
          },
        },
      });
      await viteDevServer.listen();
      const viteDevOrigin = `http://127.0.0.1:${viteDevServer.httpServer.address().port}`;
      await writeFile(path.join(webpackRoot, "index.html"), '<script src="./app.js"></script>');
      for (const [bundlerLabel, bundlerOrigin] of [
        ["vite dev (no optimizeDeps.exclude)", viteDevOrigin],
        ["vite build", await serve(viteRoot, true)],
        ["webpack build", await serve(webpackRoot, true)],
      ]) {
        const bundlerCtx = await browser.newContext();
        const bundlerPage = await bundlerCtx.newPage();
        const bundlerErrors = [];
        bundlerPage.on("pageerror", (err) => bundlerErrors.push(err.message));
        await bundlerPage.goto(`${bundlerOrigin}/index.html`);
        await bundlerPage.waitForFunction(
          () => typeof window.runPumpkinCheck === "function" && typeof window.runGlpkCheck === "function" && typeof window.runZ3Check === "function",
          { timeout: 30_000 }
        );
        const bundlerOutcome = await timeout(
          bundlerPage.evaluate(async () => ({
            hiMain: await window.runPlan(true, false),
            hiWorker: await window.runPlan(true, true),
            pMain: await window.runPumpkinCheck(false),
            pWorker: await window.runPumpkinCheck(true),
            glpk: await window.runGlpkCheck(),
            z3: await window.runZ3Check(),
          })),
          30_000
        );
        assert.deepEqual(bundlerErrors, [], `${bundlerLabel} unexpected pageerrors: ${bundlerErrors.join("; ")}`);
        assert.deepEqual(bundlerOutcome.hiMain, expected);
        assert.deepEqual(bundlerOutcome.hiWorker, expected);
        assert.deepEqual(bundlerOutcome.pMain, { status: "Optimal", objective: 60, px: 6 });
        assert.deepEqual(bundlerOutcome.pWorker, { status: "Optimal", objective: 60, px: 6 });
        assert.deepEqual(bundlerOutcome.glpk, { status: "Optimal", objective: 28, gx: 7 });
        assert.deepEqual(bundlerOutcome.z3, { status: "Sat", za: true });
        await bundlerCtx.close();
        console.log(`PASS Chromium: ${bundlerLabel} solves HiGHS (main + worker), Pumpkin (main + worker), GLPK, and Z3`);
      }

      // Mount unified dist/ same-origin inside pagesRoot so ESM explicit { useWorker: true } works cleanly same-origin
      await cp(path.join(packageRoot, "dist"), path.join(fixture, "pages", "same-origin"), { recursive: true });
      const cases = [
        ["vite", viteRoot, null, true],
        ["webpack", webpackRoot, null, true],
        ["esm-same-origin", path.join(fixture, "pages"), `<script type="module">import {Model, maximize} from './same-origin/washi.js';${source}</script>`, true],
        ["esm-cross-origin", path.join(fixture, "pages"), `<script type="module">import {Model, maximize} from '${cdn}/factory/washi.js';${source}</script>`, false],
        ["iife", path.join(fixture, "pages"), `<script src="${cdn}/factory/washi.min.js"></script><script>const {Model, maximize}=Washi;${source}</script>`, true],
      ];
      await writeFile(path.join(webpackRoot, "index.html"), '<script src="./app.js"></script>');
      for (const [name, root, content, supportsWorker] of cases) {
        if (content) await writeFile(path.join(root, `${name}.html`), content);
        const site = await serve(root);
        for (const base of ["/", "/factory/"]) {
          const context = await browser.newContext();
          const blocked = [];
          await context.route("**/*", (route) => {
            if (new URL(route.request().url()).hostname !== "127.0.0.1") { blocked.push(route.request().url()); return route.abort(); }
            return route.continue();
          });
          const page = await context.newPage();
          await page.goto(`${site}${base}${content ? name + ".html" : "index.html"}`);
          await page.waitForFunction(() => typeof window.runPlan === "function");
          check(await timeout(page.evaluate(() => window.runPlan(true, false))));
          check(await timeout(page.evaluate(() => window.runPlan(false, false))));
          if (supportsWorker) {
            check(await timeout(page.evaluate(() => window.runPlan(true, true))));
          } else {
            const crossErr = await timeout(page.evaluate(async () => {
              try {
                await window.runPlan(true, true);
                return null;
              } catch (e) {
                return e?.message || String(e);
              }
            }));
            assert(
              crossErr && crossErr.includes("useWorker: false") && crossErr.includes("dist/washi.min.js"),
              `Expected actionable cross-origin Worker error for ${name}, got: ${crossErr}`
            );
          }
          assert.deepEqual(blocked, []);
          await context.close();
          console.log(`PASS Chromium: ${base}${name} (${supportsWorker ? "main + worker" : "main + actionable cross-origin Worker error"}, external network blocked)`);
        }
      }

      // Test effective window.origin vs location.origin across file://, URL-loaded sandbox, srcdoc sandbox, and inherited about:blank iframes
      const originSuiteBody = `
        const runOriginSuite = async (api, expectMode, solveOpts) => {
          const { Model, expr, maximize } = api;
          if (expectMode === "file") {
            if (window.location.protocol !== "file:" || window.origin !== "null") {
              throw new Error("Expected file: with opaque window.origin, got protocol=" + window.location.protocol + ", origin=" + window.origin);
            }
          } else if (expectMode === "url-sandbox") {
            if (!window.location.origin.startsWith("http://") || window.origin !== "null") {
              throw new Error("Expected HTTP location.origin with opaque window.origin, got location.origin=" + window.location.origin + ", window.origin=" + window.origin);
            }
          } else if (expectMode === "srcdoc-sandbox") {
            if (window.origin !== "null") {
              throw new Error("Expected opaque window.origin ('null'), got: " + window.origin);
            }
          } else if (expectMode === "inherited-blank") {
            if (window.location.origin !== "null" || !window.origin.startsWith("http://")) {
              throw new Error("Expected null location.origin with inherited HTTP window.origin, got location.origin=" + window.location.origin + ", window.origin=" + window.origin);
            }
          }

          let workersCreated = 0;
          const NativeWorker = window.Worker;
          window.Worker = class extends NativeWorker {
            constructor(...args) {
              workersCreated++;
              super(...args);
            }
          };
          try {
            const m = new Model("EffectiveOriginMIP");
            const x = m.integer("x", { lb: 0 });
            const y = m.integer("y", { lb: 0 });
            m.objective(maximize(expr\`30 * \${x} + 50 * \${y}\`));
            m.constraint(expr\`\${x} + 2 * \${y} <= 40\`, "wood");
            m.constraint(expr\`2 * \${x} + \${y} <= 50\`, "labor");
            const status = await (solveOpts === undefined ? m.solve() : m.solve(solveOpts));
            if (!m.verify().valid) {
              throw new Error("Expected valid primal solution");
            }
            const diag = new Model("EffectiveOriginConflicts");
            const z = diag.continuous("z", { lb: 0, ub: 10 });
            diag.constraint(expr\`\${z} >= 8\`, "min_req");
            diag.constraint(expr\`\${z} <= 3\`, "max_cap");
            const checkRes = await (solveOpts === undefined ? diag.check() : diag.check(solveOpts));
            return {
              status,
              objective: m.objectiveValue,
              x: x.value,
              y: y.value,
              checkStatus: checkRes.status,
              conflicts: checkRes.conflicts,
              workersCreated,
            };
          } finally {
            window.Worker = NativeWorker;
          }
        };
      `;

      const blockExternalOnContext = async (ctx) => {
        const blocked = [];
        await ctx.route("**/*", (route) => {
          const reqUrl = route.request().url();
          if (!reqUrl.startsWith("file:") && new URL(reqUrl).hostname !== "127.0.0.1") {
            blocked.push(reqUrl);
            return route.abort();
          }
          return route.continue();
        });
        return blocked;
      };

      const assertOriginSuiteResult = (res, expectWorker) => {
        check({ status: res.status, objective: res.objective, x: res.x, y: res.y });
        assert.equal(res.checkStatus, "Unsat");
        assert(
          Array.isArray(res.conflicts) &&
            (res.conflicts.includes("min_req") || res.conflicts.includes("max_cap")),
          `Expected named conflict from {min_req, max_cap}, got: ${JSON.stringify(res.conflicts)}`
        );
        if (expectWorker) {
          assert(res.workersCreated >= 1, `Expected Web Worker execution, got workersCreated=${res.workersCreated}`);
        } else {
          assert.equal(res.workersCreated, 0, `Expected main-thread execution without Worker construction, got workersCreated=${res.workersCreated}`);
        }
      };

      for (const [label, scriptBlock] of [
        ["file-iife", `<script src="${cdn}/factory/washi.min.js"></script><script>${originSuiteBody};window.runOpaque = () => runOriginSuite(Washi, "file");</script>`],
        ["file-esm", `<script type="module">import * as api from '${cdn}/factory/washi.js';${originSuiteBody};window.runOpaque = () => runOriginSuite(api, "file");</script>`],
      ]) {
        const localHtmlPath = path.join(fixture, "pages", `${label}.html`);
        await writeFile(localHtmlPath, `<!doctype html><html><body>${scriptBlock}</body></html>`);
        const fileCtx = await browser.newContext();
        const fileBlocked = await blockExternalOnContext(fileCtx);
        const filePage = await fileCtx.newPage();
        await filePage.goto(`file://${localHtmlPath}`);
        await filePage.waitForFunction(() => typeof window.runOpaque === "function");
        const opaqueRes = await timeout(filePage.evaluate(() => window.runOpaque()));
        assertOriginSuiteResult(opaqueRes, false);
        assert.deepEqual(fileBlocked, []);
        await fileCtx.close();
        console.log(`PASS Chromium: file:// ${label} (opaque window.origin default solve() & check() on main thread)`);
      }

      const sandboxEmbedHtml = `<!doctype html><html><body><script src="${cdn}/factory/washi.min.js"></script><script>
        ${originSuiteBody}
        runOriginSuite(Washi, "url-sandbox").then(
          (data) => parent.postMessage({ tag: "url-sandbox", ok: true, data }, "*"),
          (err) => parent.postMessage({ tag: "url-sandbox", ok: false, error: String(err && err.message || err) }, "*")
        );
      </script></body></html>`;
      const sandboxSrcdoc = `<!doctype html><html><body><script src="${cdn}/factory/washi.min.js"></script><script>
        ${originSuiteBody}
        runOriginSuite(Washi, "srcdoc-sandbox").then(
          (data) => parent.postMessage({ tag: "srcdoc-sandbox", ok: true, data }, "*"),
          (err) => parent.postMessage({ tag: "srcdoc-sandbox", ok: false, error: String(err && err.message || err) }, "*")
        );
      </script></body></html>`;
      await writeFile(path.join(fixture, "pages", "sandbox-embed.html"), sandboxEmbedHtml);
      await writeFile(path.join(fixture, "pages", "sandbox-host.html"), "<!doctype html><html><body></body></html>");
      const sandboxHostSite = await serve(path.join(fixture, "pages"));
      const sbCtx = await browser.newContext();
      const sbBlocked = await blockExternalOnContext(sbCtx);
      const sbPage = await sbCtx.newPage();
      await sbPage.goto(`${sandboxHostSite}/sandbox-host.html`);

      // 1. URL-loaded sandboxed iframe (location.origin is HTTP, effective window.origin is "null")
      const urlSbOutcome = await timeout(sbPage.evaluate((embedUrl) => new Promise((resolve) => {
        const handler = (ev) => {
          if (ev.data?.tag === "url-sandbox") {
            window.removeEventListener("message", handler);
            resolve(ev.data);
          }
        };
        window.addEventListener("message", handler);
        const f = document.createElement("iframe");
        f.sandbox = "allow-scripts";
        f.src = embedUrl;
        document.body.appendChild(f);
      }), `${sandboxHostSite}/sandbox-embed.html`));
      assert.equal(urlSbOutcome.ok, true, urlSbOutcome.error || "URL-loaded sandboxed iframe solve failed");
      assertOriginSuiteResult(urlSbOutcome.data, false);
      console.log("PASS Chromium: URL-loaded sandbox='allow-scripts' iframe (opaque window.origin -> main thread)");

      // 2. srcdoc sandboxed iframe
      const srcdocSbOutcome = await timeout(sbPage.evaluate((srcdoc) => new Promise((resolve) => {
        const handler = (ev) => {
          if (ev.data?.tag === "srcdoc-sandbox") {
            window.removeEventListener("message", handler);
            resolve(ev.data);
          }
        };
        window.addEventListener("message", handler);
        const f = document.createElement("iframe");
        f.sandbox = "allow-scripts";
        f.srcdoc = srcdoc;
        document.body.appendChild(f);
      }), sandboxSrcdoc));
      assert.equal(srcdocSbOutcome.ok, true, srcdocSbOutcome.error || "srcdoc sandboxed iframe solve failed");
      assertOriginSuiteResult(srcdocSbOutcome.data, false);
      console.log("PASS Chromium: srcdoc sandbox='allow-scripts' iframe (opaque window.origin -> main thread)");

      // 100% offline file:// double-click test (Classic <script> washi.min.js + inline packs only, zero .wasm files)
      const offlineDir = path.join(fixture, "offline-file");
      await mkdir(path.join(offlineDir, "solvers"), { recursive: true });
      await cp(path.join(packageRoot, "dist/washi.min.js"), path.join(offlineDir, "washi.min.js"));
      await cp(path.join(packageRoot, "dist/solvers/highs-inline.js"), path.join(offlineDir, "solvers/highs-inline.js"));
      await cp(path.join(packageRoot, "dist/solvers/pumpkin-inline.js"), path.join(offlineDir, "solvers/pumpkin-inline.js"));
      const offlineHtmlPath = path.join(offlineDir, "index.html");
      await writeFile(
        offlineHtmlPath,
        `<!doctype html><html><body>
          <script src="./washi.min.js"></script>
          <script src="./solvers/highs-inline.js"></script>
          <script src="./solvers/pumpkin-inline.js"></script>
          <script>
            window.runOfflineFile = async () => {
              const { Model, expr, maximize } = window.Washi;
              const mh = new Model("OfflineHighs");
              const x = mh.integer("x", { lb: 0 });
              const y = mh.integer("y", { lb: 0 });
              mh.objective(maximize(expr\`30 * \${x} + 50 * \${y}\`));
              mh.constraint(expr\`\${x} + 2 * \${y} <= 40\`);
              mh.constraint(expr\`2 * \${x} + \${y} <= 50\`);
              const hStatus = await mh.solve();
              const mp = new Model("OfflinePumpkin", { solver: "pumpkin" });
              const px = mp.integer("px", { lb: 0, ub: 10 });
              mp.constraint(expr\`\${px} <= 6\`);
              mp.objective(maximize(expr\`10 * \${px}\`));
              const pStatus = await mp.solve();
              const mc = new Model("OfflinePumpkinCheck", { solver: "pumpkin" });
              const a = mc.bool("a");
              mc.constraint(a, "must_a");
              mc.constraint(a.not(), "forbid_a");
              const pChk = await mc.check();
              return { hStatus, hObj: mh.objectiveValue, pStatus, pObj: mp.objectiveValue, pCheckStatus: pChk.status, pUnsatCore: pChk.unsatCore };
            };
          </script>
        </body></html>`
      );
      const offlineCtx = await browser.newContext();
      await offlineCtx.setOffline(true);
      const offlinePage = await offlineCtx.newPage();
      await offlinePage.goto(`file://${offlineHtmlPath}`);
      await offlinePage.waitForFunction(() => typeof window.runOfflineFile === "function");
      const offlineRes = await timeout(offlinePage.evaluate(() => window.runOfflineFile()));
      assert.equal(offlineRes.hStatus, "Optimal");
      assert.equal(offlineRes.hObj, 1100);
      assert.equal(offlineRes.pStatus, "Optimal");
      assert.equal(offlineRes.pObj, 60);
      assert.equal(offlineRes.pCheckStatus, "Unsat");
      assert(offlineRes.pUnsatCore?.includes("must_a") && offlineRes.pUnsatCore?.includes("forbid_a"));
      await offlineCtx.close();
      console.log("PASS Chromium: file:// offline double-click (washi.min.js + inline packs only, setOffline(true)) solves HiGHS & Pumpkin");

      // 3. Same-origin about:blank iframe (location.origin is "null", effective window.origin is inherited HTTP: defaults to calling thread, supports explicit { useWorker: true })
      for (const [blankLabel, scriptSrc] of [
        ["cross-origin CDN", `${cdn}/factory/washi.min.js`],
        ["same-origin bundle", `${sandboxHostSite}/same-origin/washi.min.js`],
      ]) {
        const blankOutcome = await timeout(sbPage.evaluate(({ src, bodyCode }) => new Promise((resolve, reject) => {
          const f = document.createElement("iframe");
          document.body.appendChild(f);
          const doc = f.contentDocument;
          const s1 = doc.createElement("script");
          s1.src = src;
          s1.onload = () => {
            const s2 = doc.createElement("script");
            s2.textContent = `${bodyCode}; (async () => ({ defaultRes: await runOriginSuite(Washi, "inherited-blank"), workerRes: await runOriginSuite(Washi, "inherited-blank", { useWorker: true }) }))().then(window.__done, window.__fail);`;
            f.contentWindow.__done = (data) => resolve({ ok: true, data });
            f.contentWindow.__fail = (err) => resolve({ ok: false, error: String(err && err.message || err) });
            doc.body.appendChild(s2);
          };
          s1.onerror = () => reject(new Error("Failed to load script in about:blank iframe: " + src));
          doc.head.appendChild(s1);
        }), { src: scriptSrc, bodyCode: originSuiteBody }));
        assert.equal(blankOutcome.ok, true, blankOutcome.error || `about:blank (${blankLabel}) solve failed`);
        assertOriginSuiteResult(blankOutcome.data.defaultRes, false);
        assertOriginSuiteResult(blankOutcome.data.workerRes, true);
        console.log(`PASS Chromium: inherited-origin about:blank iframe (${blankLabel}) defaults to calling thread and supports explicit { useWorker: true }`);
      }

      assert.deepEqual(sbBlocked, []);
      await sbCtx.close();

      // Test GLPK ESM via Import Map in Chromium
      const glpkPage = `<script type="importmap">${JSON.stringify({
        imports: { "glpk.js": `${peerCdn}/factory/glpk.js` },
      })}</script><script type="module">
        import { Model, maximize } from '${cdn}/factory/washi.js';
        import '${cdn}/factory/solvers/glpk.js';
        window.runGlpk = async () => {
          const m = new Model({ solver: 'glpk' });
          const x = m.integer('x', { lb: 0 });
          m.objective(maximize(x.mul(10)));
          m.constraint(x.le(5));
          const status = await m.solve();
          return { status, x: x.value, objective: m.objectiveValue };
        };
      </script>`;
      await writeFile(path.join(fixture, "pages", "glpk-esm.html"), glpkPage);
      const glpkSite = await serve(path.join(fixture, "pages"));
      const glpkCtx = await browser.newContext();
      const glpkBrowserPage = await glpkCtx.newPage();
      await glpkBrowserPage.goto(`${glpkSite}/glpk-esm.html`);
      await glpkBrowserPage.waitForFunction(() => typeof window.runGlpk === "function");
      const glpkRes = await timeout(glpkBrowserPage.evaluate(() => window.runGlpk()));
      assert.equal(glpkRes.status, "Optimal");
      assert.equal(glpkRes.objective, 50);
      assert.equal(glpkRes.x, 5);
      await glpkCtx.close();
      console.log("PASS Chromium: glpk-esm (unbundled peer via Import Map)");

      // Test Z3 browser environment requirement (throws error when crossOriginIsolated is false)
      const z3MissingPage = `<script type="importmap">${JSON.stringify({
        imports: { "z3-solver": `${peerCdn}/factory/z3-solver.js` },
      })}</script><script type="module">
        import { Model } from '${cdn}/factory/washi.js';
        import { registerZ3Solver } from '${cdn}/factory/solvers/z3.js';
        registerZ3Solver({
          z3JsUrl: '${peerCdn}/factory/z3-built.js',
          z3WasmUrl: '${peerCdn}/factory/z3-built.wasm',
        });
        window.runZ3 = async () => {
          const m = new Model({ solver: 'z3' });
          return await m.check();
        };
      </script>`;
      await writeFile(path.join(fixture, "pages", "z3-missing.html"), z3MissingPage);
      const standardSite = await serve(path.join(fixture, "pages"), false);

      // Test Pumpkin ESM and IIFE in Chromium WITHOUT extra solver imports/scripts and WITHOUT Cross-Origin-Isolation headers (coopCoep = false)
      const buildPumpkinHtml = (name, extraHead) => `<!doctype html><html><body>${extraHead}<script ${name === "pumpkin-esm" ? 'type="module"' : ""}>
        window.runPumpkin = async () => {
          if (window.crossOriginIsolated !== false) {
            throw new Error("Expected window.crossOriginIsolated === false");
          }
          const { Model, maximize } = window.Washi || await import('${cdn}/factory/washi.js');

          const mOpt = new Model({ solver: 'pumpkin' });
          const x = mOpt.integer('x', { lb: 0, ub: 10 });
          mOpt.objective(maximize(x.mul(10)));
          mOpt.constraint(x.le(6));
          const status = await mOpt.solve();

          const mCheck = new Model({ solver: 'pumpkin' });
          const a = mCheck.bool('a');
          const u = mCheck.integer('u', { lb: 0, ub: 5 });
          mCheck.constraint(a, 'must_a');
          mCheck.constraint(a.not(), 'forbid_a');
          mCheck.constraint(u.ge(1), 'unrelated');
          const checkRes = await mCheck.check();

          let htmlErr = null;
          if (!window.Washi) {
            const pumpkinMod = await import('${cdn}/factory/solvers/pumpkin.js');
            pumpkinMod.setPumpkinWasmUrl(window.location.href);
            try {
              const mBad = new Model({ solver: 'pumpkin' });
              mBad.constraint(mBad.bool('z'));
              await mBad.check({ useWorker: false });
            } catch (e) {
              htmlErr = e?.message || String(e);
            } finally {
              pumpkinMod.setPumpkinWasmUrl(null);
            }
          } else {
            try {
              const mBad = new Model({ solver: 'pumpkin' });
              mBad.constraint(mBad.bool('z'));
              await mBad.check({ useWorker: false, wasmUrl: window.location.href });
            } catch (e) {
              htmlErr = e?.message || String(e);
            }
          }

          const mRec = new Model({ solver: 'pumpkin' });
          const rb = mRec.bool('rb');
          mRec.constraint(rb);
          const recRes = await mRec.check();

          const mWarm = new Model({ solver: 'pumpkin' });
          const pw4 = mWarm.binary('pw4', { initialValue: 1 });
          const pw3 = mWarm.binary('pw3');
          const pw2 = mWarm.binary('pw2');
          const pw1 = mWarm.binary('pw1', { initialValue: 1 });
          mWarm.constraint(pw1.add(pw2).add(pw3).add(pw4).le(2));
          mWarm.constraint(pw1.add(pw2).ge(1));
          mWarm.constraint(pw3.add(pw4).ge(1));
          mWarm.objective(maximize(pw1.mul(10).add(pw2.mul(10)).add(pw3.mul(10)).add(pw4.mul(10))));
          const warmStatus = await mWarm.solve();

          return {
            status,
            x: x.value,
            objective: mOpt.objectiveValue,
            checkStatus: checkRes.status,
            unsatCore: checkRes.unsatCore,
            htmlErr,
            recStatus: recRes.status,
            recVal: recRes.values.rb,
            warmStatus,
            warmVals: [pw1.value, pw2.value, pw3.value, pw4.value],
          };
        };
      </script></body></html>`;

      const pumpkinCases = [
        ["pumpkin-esm", buildPumpkinHtml("pumpkin-esm", "")],
        ["pumpkin-iife", buildPumpkinHtml("pumpkin-iife", `<script src="${cdn}/factory/washi.min.js"></script>`)],
      ];
      for (const [name, content] of pumpkinCases) {
        await writeFile(path.join(fixture, "pages", `${name}.html`), content);
        const context = await browser.newContext();
        const page = await context.newPage();
        await page.goto(`${standardSite}/${name}.html`);
        await page.waitForFunction(() => typeof window.runPumpkin === "function");
        const res = await timeout(page.evaluate(() => window.runPumpkin()));
        assert.equal(res.status, "Optimal");
        assert.equal(res.objective, 60);
        assert.equal(res.x, 6);
        assert.equal(res.checkStatus, "Unsat");
        assert(res.unsatCore?.includes("must_a") && res.unsatCore?.includes("forbid_a"));
        assert(!res.unsatCore?.includes("unrelated"));
        assert(res.htmlErr && /html|wasm/i.test(res.htmlErr) && res.htmlErr.includes("no CDN fallback"), res.htmlErr);
        assert.equal(res.recStatus, "Sat");
        assert.equal(res.recVal, true);
        assert.equal(res.warmStatus, "Optimal");
        assert.deepEqual(res.warmVals, [1, 0, 0, 1]);
        await context.close();
        console.log(`PASS Chromium: ${name} (zero COOP/COEP, Worker solve, warm-start, unsatCore, HTML fallback rejection & recovery)`);
      }

      const z3Ctx1 = await browser.newContext();
      const z3Page1 = await z3Ctx1.newPage();
      await z3Page1.goto(`${standardSite}/z3-missing.html`);
      await z3Page1.waitForFunction(() => typeof window.runZ3 === "function");
      const errMessage = await z3Page1.evaluate(async () => {
        try { await window.runZ3(); return null; } catch (e) { return e.message; }
      });
      assert(errMessage && errMessage.includes("SharedArrayBuffer and crossOriginIsolated"), errMessage);
      await z3Ctx1.close();
      console.log("PASS Chromium: Z3 rejects when Cross-Origin-Isolation headers are missing");

      // Test Z3 browser error when crossOriginIsolated is true but asset URLs are not configured
      const z3UnconfiguredPage = `<script type="importmap">${JSON.stringify({
        imports: { "z3-solver": `${peerCdn}/factory/z3-solver.js` },
      })}</script><script type="module">
        import { Model } from '${cdnIsolated}/factory/washi.js';
        import '${cdnIsolated}/factory/solvers/z3.js';
        window.runZ3 = async () => {
          const m = new Model({ solver: 'z3' });
          return await m.check();
        };
      </script>`;
      await writeFile(path.join(fixture, "pages", "z3-unconfigured.html"), z3UnconfiguredPage);

      // Test Z3 browser solve with COOP / COEP headers enabled and explicit cross-origin CDN asset URLs
      const z3IsolatedPage = `<script type="importmap">${JSON.stringify({
        imports: { "z3-solver": `${peerCdn}/factory/z3-solver.js` },
      })}</script><script type="module">
        import { Model } from '${cdnIsolated}/factory/washi.js';
        import { registerZ3Solver } from '${cdnIsolated}/factory/solvers/z3.js';
        registerZ3Solver({
          z3JsUrl: '${peerCdn}/factory/z3-built.js',
          z3WasmUrl: '${peerCdn}/factory/z3-built.wasm',
        });
        window.runZ3 = async () => {
          const m = new Model({ solver: 'z3' });
          const a = m.bool('a');
          m.constraint(a);
          return await m.check();
        };
      </script>`;
      await writeFile(path.join(fixture, "pages", "z3-isolated.html"), z3IsolatedPage);
      const isolatedSite = await serve(path.join(fixture, "pages"), true);
      const z3UnconfiguredCtx = await browser.newContext();
      const z3UnconfiguredBrowserPage = await z3UnconfiguredCtx.newPage();
      await z3UnconfiguredBrowserPage.goto(`${isolatedSite}/z3-unconfigured.html`);
      await z3UnconfiguredBrowserPage.waitForFunction(() => typeof window.runZ3 === "function");
      const unconfiguredErr = await z3UnconfiguredBrowserPage.evaluate(async () => {
        try { await window.runZ3(); return null; } catch (e) { return e.message; }
      });
      assert(
        unconfiguredErr &&
          unconfiguredErr.includes("z3JsUrl") &&
          unconfiguredErr.includes("z3WasmUrl") &&
          unconfiguredErr.includes("registerZ3Solver"),
        unconfiguredErr
      );
      await z3UnconfiguredCtx.close();
      console.log("PASS Chromium: Z3 throws actionable error when z3JsUrl/z3WasmUrl are omitted");

      const z3Ctx2 = await browser.newContext();
      const z3Page2 = await z3Ctx2.newPage();
      await z3Page2.goto(`${isolatedSite}/z3-isolated.html`);
      await z3Page2.waitForFunction(() => typeof window.runZ3 === "function");
      const z3Res = await timeout(z3Page2.evaluate(() => window.runZ3()), 30_000);
      assert.equal(z3Res.status, "Sat");
      assert.equal(z3Res.values.a, true);
      await z3Ctx2.close();
      console.log("PASS Chromium: Z3 solves SMT check under Cross-Origin-Isolation with cross-origin peer assets");

      await checkBrowserRegressions({
        browser,
        serve,
        fixture,
        browserRoot: path.join(packageRoot, "dist"),
        peerAssets: peerCdn,
      });

      // Test real Chromium strict CSP across ESM and Classic <script> (with and without Workers/Blob URLs)
      const cspRunnerFn = `async (washiApi, workerModes) => {
        const results = [];
        for (const useWorker of workerModes) {
          let workersCreated = 0;
          const NativeWorker = window.Worker;
          if (typeof NativeWorker === "function") {
            window.Worker = class extends NativeWorker {
              constructor(...args) {
                workersCreated++;
                super(...args);
              }
            };
          }
          try {
            const opt = useWorker === undefined ? undefined : { useWorker };
            const mh = new washiApi.Model("CspHighs");
            const x = mh.integer("x", { lb: 0 });
            const y = mh.integer("y", { lb: 0 });
            mh.objective(washiApi.maximize(washiApi.expr\\\`30 * \\\${x} + 50 * \\\${y}\\\`));
            mh.constraint(washiApi.expr\\\`\\\${x} + 2 * \\\${y} <= 40\\\`);
            mh.constraint(washiApi.expr\\\`2 * \\\${x} + \\\${y} <= 50\\\`);
            const hStatus = await (opt === undefined ? mh.solve() : mh.solve(opt));

            const mp = new washiApi.Model("CspPumpkin", { solver: "pumpkin" });
            const px = mp.integer("px", { lb: 0, ub: 10 });
            mp.constraint(washiApi.expr\\\`\\\${px} <= 6\\\`);
            mp.objective(washiApi.maximize(washiApi.expr\\\`10 * \\\${px}\\\`));
            const pStatus = await (opt === undefined ? mp.solve() : mp.solve(opt));

            const mc = new washiApi.Model("CspPumpkinCheck", { solver: "pumpkin" });
            const a = mc.bool("a");
            mc.constraint(a, "must_a");
            mc.constraint(a.not(), "forbid_a");
            const pChk = await (opt === undefined ? mc.check() : mc.check(opt));

            results.push({
              useWorker,
              workersCreated,
              hStatus,
              hObj: mh.objectiveValue,
              hx: x.value,
              hy: y.value,
              pStatus,
              pObj: mp.objectiveValue,
              px: px.value,
              pCheckStatus: pChk.status,
              pUnsatCore: pChk.unsatCore,
            });
          } finally {
            if (typeof NativeWorker === "function") {
              window.Worker = NativeWorker;
            }
          }
        }
        return results;
      }`;

      const cspTrackScript = `
        window.__cspViolations = [];
        document.addEventListener("securitypolicyviolation", (ev) => {
          window.__cspViolations.push({
            effectiveDirective: ev.effectiveDirective,
            blockedURI: ev.blockedURI,
          });
        });
      `;

      const cspTestScenarios = [
        {
          label: "Cross-origin CDN ESM core-first ultra-strict (connect-src 'none', worker-src 'none')",
          csp: () => `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${cdn}; worker-src 'none'; connect-src 'none'`,
          workerModes: [undefined, false],
          forbidBlobs: true,
          forbidWasmRequests: true,
          html: () => `<!doctype html><html><body><script>${cspTrackScript}</script><script type="module">
            const base = "${cdn}/factory/";
            const washi = await import(base + "washi.js");
            await import(base + "solvers/highs-inline.js");
            await import(base + "solvers/pumpkin-inline.js");
            const run = ${cspRunnerFn.replace(/\\`/g, "`").replace(/\\\$/g, "$")};
            window.runStrictCspInline = () => run(washi, [undefined, false]);
          </script></body></html>`,
        },
        {
          label: "Cross-origin CDN ESM pack-first ultra-strict (connect-src 'none', worker-src 'none')",
          csp: () => `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${cdn}; worker-src 'none'; connect-src 'none'`,
          workerModes: [undefined, false],
          forbidBlobs: true,
          forbidWasmRequests: true,
          html: () => `<!doctype html><html><body><script>${cspTrackScript}</script><script type="module">
            const base = "${cdn}/factory/";
            await import(base + "solvers/highs-inline.js");
            await import(base + "solvers/pumpkin-inline.js");
            const washi = await import(base + "washi.js");
            const run = ${cspRunnerFn.replace(/\\`/g, "`").replace(/\\\$/g, "$")};
            window.runStrictCspInline = () => run(washi, [undefined, false]);
          </script></body></html>`,
        },
        {
          label: "Same-origin ESM core-first with Worker CSP (connect-src 'none', worker-src 'self')",
          csp: (selfOrigin) => `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${selfOrigin}; worker-src ${selfOrigin}; connect-src 'none'`,
          workerModes: [undefined, false, true],
          forbidBlobs: true,
          forbidWasmRequests: true,
          serveDistSameOrigin: true,
          html: (selfOrigin) => `<!doctype html><html><body><script>${cspTrackScript}</script><script type="module">
            const base = "${selfOrigin}/dist/";
            const washi = await import(base + "washi.js");
            await import(base + "solvers/highs-inline.js");
            await import(base + "solvers/pumpkin-inline.js");
            const run = ${cspRunnerFn.replace(/\\`/g, "`").replace(/\\\$/g, "$")};
            window.runStrictCspInline = () => run(washi, [undefined, false, true]);
          </script></body></html>`,
        },
        {
          label: "Classic <script> core-first ultra-strict (connect-src 'none', worker-src 'none')",
          csp: () => `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${cdn}; worker-src 'none'; connect-src 'none'`,
          workerModes: [undefined, false],
          forbidBlobs: true,
          forbidWasmRequests: true,
          html: () => `<!doctype html><html><body>
            <script>${cspTrackScript}</script>
            <script src="${cdn}/factory/washi.min.js"></script>
            <script src="${cdn}/factory/solvers/highs-inline.js"></script>
            <script src="${cdn}/factory/solvers/pumpkin-inline.js"></script>
            <script>
              const run = ${cspRunnerFn.replace(/\\`/g, "`").replace(/\\\$/g, "$")};
              window.runStrictCspInline = () => run(window.Washi, [undefined, false]);
            </script>
          </body></html>`,
        },
        {
          label: "Classic <script> pack-first ultra-strict (connect-src 'none', worker-src 'none')",
          csp: () => `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${cdn}; worker-src 'none'; connect-src 'none'`,
          workerModes: [undefined, false],
          forbidBlobs: true,
          forbidWasmRequests: true,
          html: () => `<!doctype html><html><body>
            <script>${cspTrackScript}</script>
            <script src="${cdn}/factory/solvers/highs-inline.js"></script>
            <script src="${cdn}/factory/solvers/pumpkin-inline.js"></script>
            <script src="${cdn}/factory/washi.min.js"></script>
            <script>
              const run = ${cspRunnerFn.replace(/\\`/g, "`").replace(/\\\$/g, "$")};
              window.runStrictCspInline = () => run(window.Washi, [undefined, false]);
            </script>
          </body></html>`,
        },
        {
          label: "Classic <script> with Worker CSP (connect-src 'none', worker-src blob:)",
          csp: () => `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${cdn}; worker-src blob: ${cdn}; connect-src 'none'`,
          workerModes: [true],
          forbidBlobs: false,
          forbidWasmRequests: true,
          html: () => `<!doctype html><html><body>
            <script>${cspTrackScript}</script>
            <script src="${cdn}/factory/washi.min.js"></script>
            <script src="${cdn}/factory/solvers/highs-inline.js"></script>
            <script src="${cdn}/factory/solvers/pumpkin-inline.js"></script>
            <script>
              const run = ${cspRunnerFn.replace(/\\`/g, "`").replace(/\\\$/g, "$")};
              window.runStrictCspInline = () => run(window.Washi, [true]);
            </script>
          </body></html>`,
        },
        {
          label: "dist/washi.js zero-option under worker-src 'none'",
          csp: () => `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${cdn}; connect-src ${cdn}; worker-src 'none'`,
          workerModes: [undefined],
          forbidBlobs: true,
          forbidWasmRequests: false,
          html: () => `<!doctype html><html><body><script>${cspTrackScript}</script><script type="module">
            const washi = await import("${cdn}/factory/washi.js");
            const run = ${cspRunnerFn.replace(/\\`/g, "`").replace(/\\\$/g, "$")};
            window.runStrictCspInline = () => run(washi, [undefined]);
          </script></body></html>`,
        },
        {
          label: "dist/washi.min.js zero-option under worker-src 'none'",
          csp: () => `default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' ${cdn}; connect-src ${cdn}; worker-src 'none'`,
          workerModes: [undefined],
          forbidBlobs: true,
          forbidWasmRequests: false,
          html: () => `<!doctype html><html><body>
            <script>${cspTrackScript}</script>
            <script src="${cdn}/factory/washi.min.js"></script>
            <script>
              const run = ${cspRunnerFn.replace(/\\`/g, "`").replace(/\\\$/g, "$")};
              window.runStrictCspInline = () => run(window.Washi, [undefined]);
            </script>
          </body></html>`,
        },
      ];

      for (const scenario of cspTestScenarios) {
        let selfOrigin = "";
        const cspServer = createServer(async (req, res) => {
          const pathname = new URL(req.url, "http://127.0.0.1").pathname;
          if (scenario.serveDistSameOrigin && pathname.startsWith("/dist/")) {
            try {
              const bytes = await readFile(path.join(packageRoot, pathname.slice(1)));
              res.setHeader("Content-Type", pathname.endsWith(".wasm") ? "application/wasm" : "text/javascript");
              res.end(bytes);
              return;
            } catch {
              res.writeHead(404);
              res.end("missing");
              return;
            }
          }
          res.setHeader("Content-Security-Policy", scenario.csp(selfOrigin));
          res.setHeader("Content-Type", "text/html");
          res.end(scenario.html(selfOrigin));
        });
        await new Promise((resolve) => cspServer.listen(0, "127.0.0.1", resolve));
        servers.push(cspServer);
        const cspSite = `http://127.0.0.1:${cspServer.address().port}`;
        selfOrigin = cspSite;

        const cspCtx = await browser.newContext();
        const cspPage = await cspCtx.newPage();
        if (scenario.forbidBlobs) {
          await cspPage.addInitScript(() => {
            const origCreate = URL.createObjectURL;
            URL.createObjectURL = () => {
              throw new Error("Blob URL creation should not be called when useWorker: false");
            };
            window.__origCreateObjectURL = origCreate;
          });
        }
        const cspPageErrors = [];
        const cspWasmRequests = [];
        cspPage.on("pageerror", (err) => cspPageErrors.push(err.message));
        cspPage.on("request", (req) => {
          if (req.url().endsWith(".wasm")) {
            cspWasmRequests.push(req.url());
          }
        });
        await cspPage.goto(`${cspSite}/index.html`);
        await cspPage.waitForFunction(() => typeof window.runStrictCspInline === "function");
        const cspOutcomes = await timeout(cspPage.evaluate(() => window.runStrictCspInline()), 30_000);
        const cspViolations = await cspPage.evaluate(() => window.__cspViolations);
        assert.equal(cspOutcomes.length, scenario.workerModes.length);
        for (const r of cspOutcomes) {
          if (r.useWorker === true) {
            assert(r.workersCreated >= 1, `[${scenario.label}] Expected Web Worker construction, got ${r.workersCreated}`);
          } else {
            assert.equal(r.workersCreated, 0, `[${scenario.label}] Unexpected Web Worker construction: ${r.workersCreated}`);
          }
          assert.equal(r.hStatus, "Optimal");
          assert.equal(r.hObj, 1100);
          assert.equal(r.hx, 20);
          assert.equal(r.hy, 10);
          assert.equal(r.pStatus, "Optimal");
          assert.equal(r.pObj, 60);
          assert.equal(r.px, 6);
          assert.equal(r.pCheckStatus, "Unsat");
          assert(r.pUnsatCore?.includes("must_a") && r.pUnsatCore?.includes("forbid_a"));
        }
        if (scenario.forbidWasmRequests) {
          assert.deepEqual(
            cspWasmRequests,
            [],
            `[${scenario.label}] Unexpected .wasm requests: ${JSON.stringify(cspWasmRequests)}`
          );
        }
        assert.deepEqual(
          cspViolations,
          [],
          `[${scenario.label}] Unexpected CSP violations: ${JSON.stringify(cspViolations)}`
        );
        assert.deepEqual(
          cspPageErrors,
          [],
          `[${scenario.label}] Unexpected page errors: ${JSON.stringify(cspPageErrors)}`
        );
        await cspCtx.close();
        console.log(`PASS Chromium strict CSP (${scenario.label})`);
      }

    } finally {
      await browser.close();
      if (viteDevServer) {
        await viteDevServer.close();
      }
      await Promise.all(servers.map((server) => new Promise((resolve) => server.close(resolve))));
    }
  } else console.log("Browser/CORS checks not run; set RUN_DISTRIBUTION_BROWSER=1 with Playwright Chromium installed.");
} catch (error) {
  failed = true;
  console.error("Distribution verification failed:", error);
} finally {
  await rm(fixture, { recursive: true, force: true });
  if (failed) {
    process.exit(1);
  }
}
process.exit(0);
