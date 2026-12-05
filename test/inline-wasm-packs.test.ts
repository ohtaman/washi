import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildInlineWasmPackSource } from "../build/distribution.js";
import {
  getEmbeddedWasmCompatId,
  getEmbeddedWasmSymbolKey,
  HIGHS_EMBEDDED_WASM_COMPAT_ID,
  PUMPKIN_EMBEDDED_WASM_COMPAT_ID,
} from "../src/modeler/solvers/embedded-wasm.js";

const HIGHS_WASM_PATH = path.resolve(process.cwd(), "public/solvers/highs.wasm");
const HIGHS_RUNTIME_PATH = path.resolve(process.cwd(), "src/modeler/solvers/highs/runtime.js");
const PUMPKIN_WASM_PATH = path.resolve(process.cwd(), "public/solvers/pumpkin.wasm");
const PUMPKIN_RUNTIME_PATH = path.resolve(process.cwd(), "src/modeler/solvers/pumpkin/runtime.js");

function readBytes(filePath: string): Uint8Array {
  const buf = fs.readFileSync(filePath);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function sha256Hex(filePath: string): string {
  return createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function makeOffsetSubarrayView(bytes: Uint8Array): Uint8Array {
  const padded = new Uint8Array(bytes.byteLength + 19);
  padded.fill(0xaa);
  padded.set(bytes, 11);
  return padded.subarray(11, 11 + bytes.byteLength);
}

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  messages: Array<{ data: any; transfer?: any[] }> = [];
  terminate = vi.fn();
  postMessage(data: any, transfer?: any[]) {
    this.messages.push({ data, transfer });
  }
  constructor() {
    FakeWorker.instances.push(this);
  }
}

const registeredTestSymbols: symbol[] = [];

function registerConfigurableTestPack(
  solver: "highs" | "pumpkin",
  providerValue: unknown
): symbol {
  const key = getEmbeddedWasmSymbolKey(solver);
  Object.defineProperty(globalThis, key, {
    value: providerValue,
    writable: true,
    enumerable: false,
    configurable: true,
  });
  registeredTestSymbols.push(key);
  return key;
}

describe("Self-Registering Inline WASM Packs (#520)", () => {
  beforeEach(() => {
    vi.resetModules();
    FakeWorker.instances = [];
  });

  afterEach(() => {
    while (registeredTestSymbols.length > 0) {
      const sym = registeredTestSymbols.pop()!;
      Reflect.deleteProperty(globalThis, sym);
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("Compatibility ID integrity", () => {
    it("matches highs.config.json, pumpkin.config.json, and on-disk asset SHA-256 digests", () => {
      const highsConfig = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), "highs.config.json"), "utf8")
      );
      const pumpkinConfig = JSON.parse(
        fs.readFileSync(path.resolve(process.cwd(), "pumpkin.config.json"), "utf8")
      );

      const highsWasmSha = sha256Hex(HIGHS_WASM_PATH);
      const highsRuntimeSha = sha256Hex(HIGHS_RUNTIME_PATH);
      const pumpkinWasmSha = sha256Hex(PUMPKIN_WASM_PATH);
      const pumpkinRuntimeSha = sha256Hex(PUMPKIN_RUNTIME_PATH);

      expect(highsWasmSha).toBe(highsConfig.wasm.sha256);
      expect(highsRuntimeSha).toBe(highsConfig.runtime.sha256);
      expect(pumpkinWasmSha).toBe(pumpkinConfig.wasm.sha256);
      expect(pumpkinRuntimeSha).toBe(pumpkinConfig.runtime.sha256);

      expect(HIGHS_EMBEDDED_WASM_COMPAT_ID).toBe(
        `${highsConfig.version}:${highsWasmSha.slice(0, 16)}:${highsRuntimeSha.slice(0, 16)}`
      );
      expect(PUMPKIN_EMBEDDED_WASM_COMPAT_ID).toBe(
        `${pumpkinConfig.version}:${pumpkinWasmSha.slice(0, 16)}:${pumpkinRuntimeSha.slice(0, 16)}`
      );
      expect(getEmbeddedWasmCompatId("highs")).toBe(HIGHS_EMBEDDED_WASM_COMPAT_ID);
      expect(getEmbeddedWasmCompatId("pumpkin")).toBe(PUMPKIN_EMBEDDED_WASM_COMPAT_ID);
      expect(getEmbeddedWasmSymbolKey("highs")).not.toBe(getEmbeddedWasmSymbolKey("pumpkin"));
    });
  });

  describe("Generated inline pack script semantics", () => {
    it("emits zero import/export script that registers an immutable, idempotent provider and decodes real WASM bytes", () => {
      for (const [solver, compatId, wasmPath] of [
        ["highs", HIGHS_EMBEDDED_WASM_COMPAT_ID, HIGHS_WASM_PATH],
        ["pumpkin", PUMPKIN_EMBEDDED_WASM_COMPAT_ID, PUMPKIN_WASM_PATH],
      ] as const) {
        const originalBytes = readBytes(wasmPath);
        const packSource = buildInlineWasmPackSource(solver, compatId, originalBytes);

        // Must be valid as both classic <script> and ESM side-effect import (no module syntax)
        expect(packSource).not.toMatch(/^\s*(?:import|export)\b/m);

        const vmContext = vm.createContext({ atob, btoa });
        vm.runInContext(packSource, vmContext);

        const keyExpr = `Symbol.for(${JSON.stringify(`washi.embeddedWasm.${solver}.${compatId}`)})`;
        const firstProvider = vm.runInContext(`globalThis[${keyExpr}]`, vmContext);
        expect(firstProvider).toBeDefined();
        expect(firstProvider.solver).toBe(solver);
        expect(firstProvider.compatId).toBe(compatId);
        expect(Object.isFrozen(firstProvider)).toBe(true);

        const desc = vm.runInContext(
          `Object.getOwnPropertyDescriptor(globalThis, ${keyExpr})`,
          vmContext
        );
        expect(desc.writable).toBe(false);
        expect(desc.configurable).toBe(false);

        // Duplicate evaluation is idempotent and keeps the exact same provider instance
        vm.runInContext(packSource, vmContext);
        const secondProvider = vm.runInContext(`globalThis[${keyExpr}]`, vmContext);
        expect(secondProvider).toBe(firstProvider);

        // Decoded bytes match byte-for-byte and return defensive copies
        const decoded1 = new Uint8Array(firstProvider.getBytes());
        expect(decoded1.byteLength).toBe(originalBytes.byteLength);
        expect(Buffer.compare(decoded1, originalBytes)).toBe(0);
        decoded1.fill(0xff);
        const decoded2 = new Uint8Array(firstProvider.getBytes());
        expect(Buffer.compare(decoded2, originalBytes)).toBe(0);

        // Silent overwrite and deletion must fail / keep the registered provider intact
        expect(() =>
          vm.runInContext(`"use strict"; globalThis[${keyExpr}] = { tampered: true };`, vmContext)
        ).toThrow(/read only|Cannot assign/i);
        expect(
          vm.runInContext(`Reflect.deleteProperty(globalThis, ${keyExpr})`, vmContext)
        ).toBe(false);
        expect(vm.runInContext(`globalThis[${keyExpr}]`, vmContext)).toBe(firstProvider);
      }
    });

    it("supports both Uint8Array.fromBase64 and atob fallback, rejects incompatible pre-existing slot, and ignores mismatched compatId", async () => {
      const sampleBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x42]);
      const packSource = buildInlineWasmPackSource(
        "pumpkin",
        PUMPKIN_EMBEDDED_WASM_COMPAT_ID,
        sampleBytes
      );

      // 1. Force atob fallback by removing Uint8Array.fromBase64
      const atobVm = vm.createContext({ atob, btoa });
      vm.runInContext("Uint8Array.fromBase64 = undefined;", atobVm);
      vm.runInContext(packSource, atobVm);
      const atobBytes = new Uint8Array(
        vm.runInContext(
          `globalThis[Symbol.for(${JSON.stringify(`washi.embeddedWasm.pumpkin.${PUMPKIN_EMBEDDED_WASM_COMPAT_ID}`)})].getBytes()`,
          atobVm
        )
      );
      expect(Array.from(atobBytes)).toEqual(Array.from(sampleBytes));

      // 2. Force Uint8Array.fromBase64 branch explicitly
      let fromBase64Called = 0;
      const fromB64Vm = vm.createContext({ atob, btoa });
      fromB64Vm.__spyFromB64 = (s: string) => {
        fromBase64Called++;
        return Uint8Array.from(Buffer.from(s, "base64"));
      };
      vm.runInContext("Uint8Array.fromBase64 = __spyFromB64;", fromB64Vm);
      vm.runInContext(packSource, fromB64Vm);
      const b64Bytes = new Uint8Array(
        vm.runInContext(
          `globalThis[Symbol.for(${JSON.stringify(`washi.embeddedWasm.pumpkin.${PUMPKIN_EMBEDDED_WASM_COMPAT_ID}`)})].getBytes()`,
          fromB64Vm
        )
      );
      expect(fromBase64Called).toBe(1);
      expect(Array.from(b64Bytes)).toEqual(Array.from(sampleBytes));

      // 3. Pre-existing incompatible value on the exact symbol key throws instead of replacing
      const conflictVm = vm.createContext({ atob, btoa });
      vm.runInContext(
        `globalThis[Symbol.for(${JSON.stringify(`washi.embeddedWasm.pumpkin.${PUMPKIN_EMBEDDED_WASM_COMPAT_ID}`)})] = { bogus: true };`,
        conflictVm
      );
      expect(() => vm.runInContext(packSource, conflictVm)).toThrow(
        /Cannot register inline WASM pack/
      );

      // 4. Invalid bytes passed to buildInlineWasmPackSource reject loudly
      expect(() => buildInlineWasmPackSource("highs", "v1", new Uint8Array([1, 2, 3, 4]))).toThrow(
        /Invalid highs WASM bytes/
      );

      // 5. A pack scoped to a different compatId is ignored by current embedded-wasm loader
      const oldCompatKey = Symbol.for("washi.embeddedWasm.highs.v0.0.0:0000:0000");
      Object.defineProperty(globalThis, oldCompatKey, {
        value: {
          solver: "highs",
          compatId: "v0.0.0:0000:0000",
          getBytes: () => sampleBytes,
        },
        writable: true,
        configurable: true,
      });
      registeredTestSymbols.push(oldCompatKey);
      const { latchDefaultWasmSource } = await import("../src/modeler/solvers/embedded-wasm.js");
      expect(latchDefaultWasmSource("highs").kind).toBe("url");
    });
  });

  describe("HiGHS embedded pack lifecycle, precedence, and latching", () => {
    it("solves fetch-free when registered before first init, preserves explicit wasmUrl precedence, and does not prematurely latch on cache checks", async () => {
      const fetchMock = vi.fn().mockRejectedValue(new Error("fetch blocked by connect-src 'none'"));
      vi.stubGlobal("fetch", fetchMock);

      const highsBytes = readBytes(HIGHS_WASM_PATH);
      registerConfigurableTestPack("highs", {
        solver: "highs",
        compatId: HIGHS_EMBEDDED_WASM_COMPAT_ID,
        getBytes: () => makeOffsetSubarrayView(highsBytes),
      });

      const highsLoader = await import("../src/modeler/solvers/highs/loader.js");
      const { getHighs, isHighsCached, setHighsWasmUrl, solveLpWithHighs } = highsLoader;

      // Read-only cache check before initialization must return false and not prematurely latch
      expect(await isHighsCached()).toBe(false);

      // Actual solve succeeds with zero fetch() calls
      const { Model, expr, maximize } = await import("../src/index.js");
      const m = new Model("EmbeddedHighsSolve");
      const x = m.integer("x", { lb: 0 });
      const y = m.integer("y", { lb: 0 });
      m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
      m.constraint(expr`${x} + 2 * ${y} <= 40`);
      m.constraint(expr`2 * ${x} + ${y} <= 50`);
      expect(await m.solve({ useWorker: false })).toBe("Optimal");
      expect(m.objectiveValue).toBe(1100);
      expect(x.value).toBe(20);
      expect(y.value).toBe(10);
      expect(await isHighsCached()).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();

      // Explicit wasmUrl overrides embedded pack; clearing setHighsWasmUrl restores latched embedded pack
      setHighsWasmUrl("https://custom.invalid/highs.wasm");
      expect(await isHighsCached()).toBe(false);
      setHighsWasmUrl(null);
      await expect(getHighs()).resolves.toBeDefined();
      const lpRes = await solveLpWithHighs(
        "Maximize\n obj: x\nSubject To\n c1: x <= 7\nBounds\n 0 <= x <= 10\nEnd\n"
      );
      expect(lpRes.result.Status).toBe("Optimal");
      expect(lpRes.result.ObjectiveValue).toBe(7);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it("transfers embedded WASM once per HiGHS Worker, re-sends after abort respawn, and keeps Message #1 with explicit wasmUrl consistent", async () => {
      vi.stubGlobal("window", { origin: "https://app.example", location: { origin: "https://app.example" } });
      vi.stubGlobal("Worker", FakeWorker as any);

      vi.doMock("../src/modeler/solvers/highs/worker-factory.js", () => ({
        createHighsWorker: () => new FakeWorker() as any,
      }));

      const highsBytes = readBytes(HIGHS_WASM_PATH);
      registerConfigurableTestPack("highs", {
        solver: "highs",
        compatId: HIGHS_EMBEDDED_WASM_COMPAT_ID,
        getBytes: () => highsBytes,
      });

      try {
        const workerClient = await import("../src/modeler/solvers/highs/worker-client.js");
        const { solveLp, warmupHighs, isHighsWarmed } = workerClient;

        expect(await isHighsWarmed({ useWorker: true })).toBe(false);

        // Message #1 carries explicit wasmUrl: fresh Worker STILL receives embeddedWasmBinary so subsequent default calls stay consistent
        const p1 = solveLp("Maximize\n obj: x\nSubject To\n c1: x <= 5\nBounds\n 0 <= x <= 5\nEnd\n", {
          useWorker: true,
          wasmUrl: "https://custom.example/override.wasm",
        });
        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1));
        const w1 = FakeWorker.instances[0];
        await vi.waitFor(() => expect(w1.messages).toHaveLength(1));
        expect(w1.messages[0].data.options.wasmUrl).toBe("https://custom.example/override.wasm");
        expect(w1.messages[0].data.embeddedWasmBinary).toBeInstanceOf(Uint8Array);
        expect(w1.messages[0].data.embeddedWasmBinary.byteLength).toBe(highsBytes.byteLength);
        w1.onmessage?.({
          data: { type: "SOLVE_SUCCESS", id: w1.messages[0].data.id, result: { Status: "Optimal", ObjectiveValue: 5, Columns: {} }, runTime: 0.01 },
        });
        await p1;

        // Message #2 (default): uses embedded target, does NOT re-send embeddedWasmBinary
        const w2p = warmupHighs({ useWorker: true });
        await vi.waitFor(() => expect(w1.messages).toHaveLength(2));
        expect(w1.messages[1].data.type).toBe("WARMUP");
        expect(w1.messages[1].data.options.wasmUrl).toBeUndefined();
        expect(w1.messages[1].data.embeddedWasmBinary).toBeUndefined();
        w1.onmessage?.({ data: { type: "WARMUP_SUCCESS", id: w1.messages[1].data.id } });
        await w2p;
        expect(await isHighsWarmed({ useWorker: true })).toBe(true);

        // Message #3 aborted mid-flight -> terminates Worker, replacement Worker receives embeddedWasmBinary again
        const ac = new AbortController();
        const aborted = solveLp("Maximize\n obj: x\nEnd\n", { useWorker: true, signal: ac.signal });
        await vi.waitFor(() => expect(w1.messages).toHaveLength(3));
        ac.abort();
        await aborted;
        expect(w1.terminate).toHaveBeenCalledTimes(1);
        expect(await isHighsWarmed({ useWorker: true })).toBe(false);

        const nextP = solveLp("Maximize\n obj: x\nSubject To\n c1: x <= 3\nEnd\n", { useWorker: true });
        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
        const w2 = FakeWorker.instances[1];
        await vi.waitFor(() => expect(w2.messages).toHaveLength(1));
        expect(w2.messages[0].data.embeddedWasmBinary).toBeInstanceOf(Uint8Array);
        expect(w2.messages[0].data.embeddedWasmBinary.byteLength).toBe(highsBytes.byteLength);
        w2.onmessage?.({
          data: { type: "SOLVE_SUCCESS", id: w2.messages[0].data.id, result: { Status: "Optimal", ObjectiveValue: 3, Columns: {} }, runTime: 0.01 },
        });
        await nextP;
      } finally {
        vi.doUnmock("../src/modeler/solvers/highs/worker-factory.js");
      }
    });

    it("latches default WASM source on first init so late registration does not switch main-thread or Worker behavior", async () => {
      vi.stubGlobal("window", { origin: "https://app.example", location: { origin: "https://app.example" } });
      vi.stubGlobal("Worker", FakeWorker as any);

      vi.doMock("../src/modeler/solvers/highs/worker-factory.js", () => ({
        createHighsWorker: () => new FakeWorker() as any,
      }));
      vi.doMock("../src/modeler/solvers/highs/assets.js", () => ({
        getBundledWasmUrl: () => "https://cdn.example/solvers/highs.wasm",
      }));

      try {
        const highsLoader = await import("../src/modeler/solvers/highs/loader.js");
        const workerClient = await import("../src/modeler/solvers/highs/worker-client.js");

        // Cache checks before init do NOT latch: registering before first solve/warmup still works
        expect(await highsLoader.isHighsCached()).toBe(false);
        expect(await workerClient.isHighsWarmed({ useWorker: true })).toBe(false);

        // Now trigger first init BEFORE registering any pack (even with explicit wasmUrl) -> latches "url"
        const p1 = workerClient.warmupHighs({
          useWorker: true,
          wasmUrl: "https://custom.example/first.wasm",
        });
        await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1));
        const w1 = FakeWorker.instances[0];
        await vi.waitFor(() => expect(w1.messages).toHaveLength(1));
        expect(w1.messages[0].data.embeddedWasmBinary).toBeUndefined();
        expect(w1.messages[0].data.options.wasmUrl).toBe("https://custom.example/first.wasm");
        w1.onmessage?.({ data: { type: "WARMUP_SUCCESS", id: w1.messages[0].data.id } });
        await p1;

        // Register inline pack LATE (after first init)
        const highsBytes = readBytes(HIGHS_WASM_PATH);
        registerConfigurableTestPack("highs", {
          solver: "highs",
          compatId: HIGHS_EMBEDDED_WASM_COMPAT_ID,
          getBytes: () => highsBytes,
        });

        // Neither Worker nor main-thread switches to embedded!
        const p2 = workerClient.solveLp("Maximize\n obj: x\nEnd\n", { useWorker: true });
        await vi.waitFor(() => expect(w1.messages).toHaveLength(2));
        expect(w1.messages[1].data.embeddedWasmBinary).toBeUndefined();
        expect(w1.messages[1].data.options.wasmUrl).toBe("https://cdn.example/solvers/highs.wasm");
        w1.onmessage?.({
          data: { type: "SOLVE_SUCCESS", id: w1.messages[1].data.id, result: { Status: "Optimal", ObjectiveValue: 0, Columns: {} }, runTime: 0.01 },
        });
        await p2;

        // Even setHighsWasmUrl(null) stays on latched "url" rather than switching late to embedded
        const capturedLoadOpts: any[] = [];
        vi.doMock("../src/modeler/solvers/highs/browser-runtime.js", () => ({
          default: async (opts: any) => {
            capturedLoadOpts.push(opts);
            throw new Error(`simulated fetch fail for ${opts.locateFile("highs.wasm")}`);
          },
        }));
        vi.stubGlobal("process", { ...process, type: "renderer" });
        highsLoader.setHighsWasmUrl("https://other.example/highs.wasm");
        highsLoader.setHighsWasmUrl(null);
        expect(await highsLoader.isHighsCached()).toBe(false);
        await expect(highsLoader.getHighs()).rejects.toThrow(
          /https:\/\/cdn\.example\/solvers\/highs\.wasm/
        );
        expect(capturedLoadOpts).toHaveLength(1);
        expect(capturedLoadOpts[0].wasmBinary).toBeUndefined();
      } finally {
        vi.doUnmock("../src/modeler/solvers/highs/browser-runtime.js");
        vi.doUnmock("../src/modeler/solvers/highs/worker-factory.js");
        vi.doUnmock("../src/modeler/solvers/highs/assets.js");
      }
    });

    it("fails loudly on a corrupt provider on the matching key and keeps #518 corrupt-WASM Node rejection clean", async () => {
      const fetchMock = vi.fn();
      vi.stubGlobal("fetch", fetchMock);

      registerConfigurableTestPack("highs", {
        solver: "highs",
        compatId: HIGHS_EMBEDDED_WASM_COMPAT_ID,
        getBytes: () => new Uint8Array([0x3c, 0x21, 0x44, 0x4f, 0x43, 0x54, 0x59, 0x50]),
      });

      const highsLoader = await import("../src/modeler/solvers/highs/loader.js");
      await expect(highsLoader.getHighs()).rejects.toThrow(/magic header/i);
      expect(fetchMock).not.toHaveBeenCalled();

      // Retained #518 fix: loadNodeHighs rejects cleanly on corrupt WASM binary
      const { loadNodeHighs } = await import("../src/modeler/solvers/highs/node-runtime.js");
      const factory = await loadNodeHighs();
      await expect(
        factory({
          wasmBinary: new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x01, 0x00, 0x00, 0x00]),
          locateFile: (file: string) => file,
        })
      ).rejects.toThrow();
    });
  });

  describe("Pumpkin embedded pack lifecycle, precedence, and latching", () => {
    it("solves and checks fetch-free when registered before first init, preserves wasmUrl precedence, and does not prematurely latch", async () => {
      const fetchMock = vi.fn().mockRejectedValue(new Error("fetch blocked by connect-src 'none'"));
      vi.stubGlobal("fetch", fetchMock);

      const pumpkinBytes = readBytes(PUMPKIN_WASM_PATH);
      registerConfigurableTestPack("pumpkin", {
        solver: "pumpkin",
        compatId: PUMPKIN_EMBEDDED_WASM_COMPAT_ID,
        getBytes: () => makeOffsetSubarrayView(pumpkinBytes),
      });

      const pumpkinLoader = await import("../src/modeler/solvers/pumpkin/loader.js");
      const {
        isPumpkinRuntimeCached,
        loadPumpkinRuntime,
        setPumpkinWasmUrl,
      } = pumpkinLoader;

      // Read-only cache checks before init return false without latching
      expect(isPumpkinRuntimeCached()).toBe(false);

      const { Model, expr, maximize } = await import("../src/index.js");
      const mOpt = new Model("EmbeddedPumpkinOpt", { solver: "pumpkin" });
      const x = mOpt.integer("x", { lb: 0, ub: 10 });
      mOpt.constraint(expr`${x} <= 6`);
      mOpt.objective(maximize(expr`10 * ${x}`));
      expect(await mOpt.solve({ useWorker: false })).toBe("Optimal");
      expect(mOpt.objectiveValue).toBe(60);
      expect(x.value).toBe(6);
      expect(isPumpkinRuntimeCached()).toBe(true);

      const mChk = new Model("EmbeddedPumpkinCheck", { solver: "pumpkin" });
      const a = mChk.bool("a");
      mChk.constraint(a, "must_a");
      mChk.constraint(a.not(), "forbid_a");
      const chkRes = await mChk.check({ useWorker: false });
      expect(chkRes.status).toBe("Unsat");
      expect(chkRes.unsatCore).toEqual(expect.arrayContaining(["must_a", "forbid_a"]));
      expect(fetchMock).not.toHaveBeenCalled();

      // Explicit wasmUrl overrides embedded pack; setPumpkinWasmUrl(null) & { wasmUrl: null } restore latched embedded pack
      setPumpkinWasmUrl("https://custom.invalid/pumpkin.wasm");
      expect(isPumpkinRuntimeCached()).toBe(false);
      expect(isPumpkinRuntimeCached(null)).toBe(false);
      await expect(loadPumpkinRuntime()).rejects.toThrow(/https:\/\/custom\.invalid\/pumpkin\.wasm/);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await expect(loadPumpkinRuntime(null)).resolves.toBeDefined();
      setPumpkinWasmUrl(null);
      expect(isPumpkinRuntimeCached()).toBe(false);
      await expect(loadPumpkinRuntime()).resolves.toBeDefined();
      expect(isPumpkinRuntimeCached()).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it("transfers embedded WASM once per Pumpkin Worker, preserves explicit Message #1 wasmUrl, and ignores late registration", async () => {
      vi.stubGlobal("window", { origin: "https://app.example", location: { origin: "https://app.example" } });
      vi.stubGlobal("Worker", FakeWorker as any);

      vi.doMock("../src/modeler/solvers/pumpkin/worker-factory.js", () => ({
        createPumpkinWorker: () => new FakeWorker() as any,
      }));

      try {
        const pumpkinBytes = readBytes(PUMPKIN_WASM_PATH);
        registerConfigurableTestPack("pumpkin", {
          solver: "pumpkin",
          compatId: PUMPKIN_EMBEDDED_WASM_COMPAT_ID,
          getBytes: () => pumpkinBytes,
        });

        const workerClient = await import("../src/modeler/solvers/pumpkin/worker-client.js");
        const client = workerClient.createPumpkinWorkerClient();

        // Message #1 with explicit wasmUrl still sends embeddedWasmBinary so Worker latches embedded default
        const p1 = client.check({ requestJson: "{}", wasmUrl: "https://custom.example/p1.wasm" });
        const w1 = FakeWorker.instances[0];
        expect(w1.messages[0].data.wasmUrl).toBe("https://custom.example/p1.wasm");
        expect(w1.messages[0].data.embeddedWasmBinary).toBeInstanceOf(Uint8Array);
        expect(w1.messages[0].data.embeddedWasmBinary.byteLength).toBe(pumpkinBytes.byteLength);
        w1.onmessage?.({
          data: { id: w1.messages[0].data.id, type: "CHECK_SUCCESS", responseJson: '{"status":"Sat"}' },
        });
        await p1;

        // Message #2 (default): omits external URL and does NOT re-send embeddedWasmBinary
        const p2 = client.check({ requestJson: "{}" });
        expect(w1.messages[1].data.wasmUrl).toBeNull();
        expect(w1.messages[1].data.embeddedWasmBinary).toBeUndefined();
        w1.onmessage?.({
          data: { id: w1.messages[1].data.id, type: "CHECK_SUCCESS", responseJson: '{"status":"Sat"}' },
        });
        await p2;
        expect(client.isWarmed()).toBe(true);

        // Abort resets Worker so replacement Worker receives embeddedWasmBinary again
        const ac = new AbortController();
        const pAbort = client.check({ requestJson: "{}" }, { signal: ac.signal });
        ac.abort();
        await pAbort;
        expect(w1.terminate).toHaveBeenCalledTimes(1);

        const p3 = client.check({ requestJson: "{}" });
        const w2 = FakeWorker.instances[1];
        expect(w2.messages[0].data.embeddedWasmBinary).toBeInstanceOf(Uint8Array);
        w2.onmessage?.({
          data: { id: w2.messages[0].data.id, type: "CHECK_SUCCESS", responseJson: '{"status":"Sat"}' },
        });
        await p3;
        client.dispose();
      } finally {
        vi.doUnmock("../src/modeler/solvers/pumpkin/worker-factory.js");
      }

      // Fresh module graph: init before pack load latches URL; late pack load is ignored in main thread & Worker
      vi.resetModules();
      while (registeredTestSymbols.length > 0) {
        Reflect.deleteProperty(globalThis, registeredTestSymbols.pop()!);
      }
      FakeWorker.instances = [];
      vi.doMock("../src/modeler/solvers/pumpkin/worker-factory.js", () => ({
        createPumpkinWorker: () => new FakeWorker() as any,
      }));
      try {
        const pumpkinLoader = await import("../src/modeler/solvers/pumpkin/loader.js");
        const workerClient = await import("../src/modeler/solvers/pumpkin/worker-client.js");
        const fetchMock = vi.fn().mockRejectedValue(new Error("fetch blocked"));
        vi.stubGlobal("fetch", fetchMock);

        expect(workerClient.isPumpkinWarmed({ useWorker: false })).toBe(false);

        // First init before pack registration latches "url"
        await expect(pumpkinLoader.loadPumpkinRuntime()).rejects.toThrow(/fetch blocked/);

        // Late pack registration must not switch main thread or Worker to embedded
        const pumpkinBytes = readBytes(PUMPKIN_WASM_PATH);
        registerConfigurableTestPack("pumpkin", {
          solver: "pumpkin",
          compatId: PUMPKIN_EMBEDDED_WASM_COMPAT_ID,
          getBytes: () => pumpkinBytes,
        });

        await expect(pumpkinLoader.loadPumpkinRuntime()).rejects.toThrow(/fetch blocked/);
        const client = workerClient.createPumpkinWorkerClient();
        const pLate = client.check({ requestJson: "{}" });
        expect(FakeWorker.instances[0].messages[0].data.embeddedWasmBinary).toBeUndefined();
        FakeWorker.instances[0].onmessage?.({
          data: {
            id: FakeWorker.instances[0].messages[0].data.id,
            type: "CHECK_SUCCESS",
            responseJson: '{"status":"Sat"}',
          },
        });
        await pLate;
        client.dispose();
      } finally {
        vi.doUnmock("../src/modeler/solvers/pumpkin/worker-factory.js");
      }
    });

    it("retains #518 Pumpkin worker undefined vs null wasmUrl handling and binds worker embedded WASM once", async () => {
      const posted: any[] = [];
      vi.stubGlobal("postMessage", (msg: any) => posted.push(msg));
      const loadRuntimeCalls: Array<string | null | undefined> = [];
      vi.doMock("../src/modeler/solvers/pumpkin/loader.js", () => ({
        loadPumpkinRuntime: async (url?: string | null) => {
          loadRuntimeCalls.push(url);
          return {
            check_with_callback: () => '{"status":"Sat"}',
            solve_with_callback: () => '{"status":"Optimal"}',
          };
        },
      }));

      try {
        await import("../src/modeler/solvers/pumpkin/worker.js");
        const workerScope = globalThis as unknown as {
          onmessage: ((ev: { data: any }) => Promise<void>) | null;
        };
        const pumpkinBytes = readBytes(PUMPKIN_WASM_PATH);
        await workerScope.onmessage?.({
          data: {
            id: 1,
            type: "check",
            requestJson: "{}",
            embeddedWasmBinary: pumpkinBytes,
          },
        });
        await workerScope.onmessage?.({
          data: {
            id: 2,
            type: "check",
            requestJson: "{}",
            wasmUrl: null,
          },
        });

        expect(loadRuntimeCalls).toEqual([undefined, null]);
        expect(posted.map((p) => p.type)).toEqual(["CHECK_SUCCESS", "CHECK_SUCCESS"]);

        const { peekLatchedDefaultWasmSource } = await import(
          "../src/modeler/solvers/embedded-wasm.js"
        );
        expect(peekLatchedDefaultWasmSource("pumpkin")?.kind).toBe("embedded");
      } finally {
        vi.doUnmock("../src/modeler/solvers/pumpkin/loader.js");
      }
    });
  });
});
