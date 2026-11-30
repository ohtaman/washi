import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";

const HIGHS_WASM_PATH = path.resolve(process.cwd(), "public/solvers/highs.wasm");
const PUMPKIN_WASM_PATH = path.resolve(process.cwd(), "public/solvers/pumpkin.wasm");

function readWasmBytes(filePath: string): Uint8Array {
  const buf = fs.readFileSync(filePath);
  return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
}

function makeOffsetSubarrayView(bytes: Uint8Array): Uint8Array {
  const padded = new Uint8Array(bytes.byteLength + 17);
  padded.fill(0xaa);
  padded.set(bytes, 9);
  return padded.subarray(9, 9 + bytes.byteLength);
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

describe("Fetch-Free Binary WASM Loading (Issue #517)", () => {
  beforeEach(() => {
    vi.resetModules();
    FakeWorker.instances = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  describe("HiGHS binary loading (setHighsWasmBinary / getHighsWasmBinary)", () => {
    it("defaults to null, validates inputs strictly, and stores a defensive copy", async () => {
      const highsLoader = await import("../src/modeler/solvers/highs/loader.js");
      const { setHighsWasmBinary, getHighsWasmBinary, setHighsWasmUrl, getHighsWasmUrl } = highsLoader;

      expect(getHighsWasmBinary()).toBeNull();

      // Rejects invalid binary inputs
      expect(() => setHighsWasmBinary(new Uint8Array([]))).toThrow(/wasm|magic|header|byte/i);
      expect(() => setHighsWasmBinary(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01]))).toThrow(
        /wasm|magic|header|byte|short|length/i
      );
      expect(() =>
        setHighsWasmBinary(new TextEncoder().encode("<!DOCTYPE html><html></html>"))
      ).toThrow(/wasm|magic|header/i);
      expect(() => setHighsWasmBinary("https://example.com/highs.wasm" as any)).toThrow(
        /Uint8Array|ArrayBuffer|null/i
      );
      expect(() => setHighsWasmBinary(123 as any)).toThrow(/Uint8Array|ArrayBuffer|null/i);
      expect(() => setHighsWasmBinary({} as any)).toThrow(/Uint8Array|ArrayBuffer|null/i);
      expect(getHighsWasmBinary()).toBeNull();

      // Accepts Uint8Array (including offset subarray view) & makes a defensive copy
      const realBytes = readWasmBytes(HIGHS_WASM_PATH);
      const view = makeOffsetSubarrayView(realBytes);
      setHighsWasmBinary(view);
      const stored = getHighsWasmBinary();
      expect(stored).toBeInstanceOf(Uint8Array);
      expect(stored!.byteLength).toBe(realBytes.byteLength);
      expect(stored!.byteOffset).toBe(0);
      expect(stored!.buffer.byteLength).toBe(realBytes.byteLength);

      // Mutating caller's view after setting must not corrupt stored binary
      view.fill(0);
      expect(getHighsWasmBinary()![0]).toBe(0x00);
      expect(getHighsWasmBinary()![1]).toBe(0x61);

      // Accepts cross-realm Uint8Array & ArrayBuffer
      const realmBuffer = vm.runInNewContext("new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]).buffer");
      setHighsWasmBinary(realmBuffer);
      expect(getHighsWasmBinary()).toBeInstanceOf(Uint8Array);
      expect(getHighsWasmBinary()!.byteLength).toBe(8);

      // Precedence & mutual clearing between URL and binary setters
      setHighsWasmUrl("https://example.com/custom.wasm");
      expect(getHighsWasmUrl()).toBe("https://example.com/custom.wasm");
      expect(getHighsWasmBinary()).toBeNull();

      setHighsWasmBinary(realBytes.buffer.slice(0));
      expect(getHighsWasmBinary()).not.toBeNull();
      expect(getHighsWasmUrl()).toBeNull();

      setHighsWasmBinary(null);
      expect(getHighsWasmBinary()).toBeNull();
    });

    it("solves a real MIP without calling fetch, handles corrupt WASM cleanly, and recovers", async () => {
      const fetchMock = vi.fn().mockRejectedValue(new Error("fetch blocked by connect-src 'none'"));
      vi.stubGlobal("fetch", fetchMock);

      const { Model: FreshModel, expr: freshExpr, maximize: freshMaximize } = await import(
        "../src/index.js"
      );
      const {
        setHighsWasmBinary,
        getHighsWasmBinary,
        isHighsCached,
        solveLpWithHighs,
      } = await import("../src/modeler/solvers/highs/loader.js");

      const realBytes = readWasmBytes(HIGHS_WASM_PATH);
      setHighsWasmBinary(makeOffsetSubarrayView(realBytes));

      expect(await isHighsCached()).toBe(false);

      const m = new FreshModel("HighsBinaryMIP");
      const x = m.integer("x", { lb: 0 });
      const y = m.integer("y", { lb: 0 });
      m.objective(freshMaximize(freshExpr`30 * ${x} + 50 * ${y}`));
      m.constraint(freshExpr`${x} + 2 * ${y} <= 40`, "wood");
      m.constraint(freshExpr`2 * ${x} + ${y} <= 50`, "labor");

      expect(await m.solve({ useWorker: false })).toBe("Optimal");
      expect(m.objectiveValue).toBeCloseTo(1100, 6);
      expect(x.value).toBe(20);
      expect(y.value).toBe(10);
      expect(m.verify().valid).toBe(true);
      expect(fetchMock).not.toHaveBeenCalled();
      expect(await isHighsCached()).toBe(true);

      // Corrupt WASM with valid magic header rejects cleanly without hanging or poisoning cache
      const corruptBytes = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff]);
      setHighsWasmBinary(corruptBytes);
      expect(await isHighsCached()).toBe(false);
      await expect(solveLpWithHighs("Maximize\n obj: x\nEnd")).rejects.toThrow(/HiGHS|wasm|compile|instantiate|magic/i);
      expect(await isHighsCached()).toBe(false);

      // Recovery with valid binary
      setHighsWasmBinary(realBytes);
      const m2 = new FreshModel("HighsBinaryRecover");
      const z = m2.continuous("z", { lb: 0, ub: 7 });
      m2.objective(freshMaximize(z));
      expect(await m2.solve({ useWorker: false })).toBe("Optimal");
      expect(m2.objectiveValue).toBeCloseTo(7, 6);
      expect(getHighsWasmBinary()).not.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();

      // Clear back to default
      setHighsWasmBinary(null);
      expect(await isHighsCached()).toBe(false);
    });

    it("transfers wasmBinary to HiGHS worker once per worker instance, survives worker replacement, and runs worker.ts without fetch", async () => {
      vi.stubGlobal("window", {
        origin: "https://example.com",
        location: { origin: "https://example.com", protocol: "https:" },
      });
      vi.stubGlobal("Worker", FakeWorker);
      const fetchMock = vi.fn().mockRejectedValue(new Error("fetch blocked by connect-src 'none'"));
      vi.stubGlobal("fetch", fetchMock);

      const loader = await import("../src/modeler/solvers/highs/loader.js");
      const resolveUrlSpy = vi.spyOn(loader, "resolveBrowserWasmUrl");
      const { setHighsWasmBinary } = loader;
      const { solveLp, warmupHighs, isHighsWarmed } = await import(
        "../src/modeler/solvers/highs/worker-client.js"
      );

      const realBytes = readWasmBytes(HIGHS_WASM_PATH);
      setHighsWasmBinary(realBytes);

      await expect(isHighsWarmed()).resolves.toBe(false);

      // First message (warmup) carries wasmBinary, omits wasmUrl, and does NOT detach buffer
      const warmPromise = warmupHighs();
      await vi.waitFor(() => expect(FakeWorker.instances[0]?.messages).toHaveLength(1));
      const w1 = FakeWorker.instances[0];
      const msg1 = w1.messages[0];
      expect(msg1.data.type).toBe("WARMUP");
      expect(msg1.data.wasmBinary).toBeInstanceOf(Uint8Array);
      expect(msg1.data.wasmBinary.byteLength).toBe(realBytes.byteLength);
      expect(msg1.data.options.wasmUrl).toBeUndefined();
      expect(msg1.transfer).toBeUndefined();
      expect(resolveUrlSpy).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();

      w1.onmessage?.({ data: { type: "WARMUP_SUCCESS", id: msg1.data.id } });
      await expect(warmPromise).resolves.toEqual({ cached: false });
      await expect(isHighsWarmed()).resolves.toBe(true);

      // Second warmup short-circuits
      await expect(warmupHighs()).resolves.toEqual({ cached: true });
      expect(w1.messages).toHaveLength(1);

      // Second message on same worker omits wasmBinary
      const solve2 = solveLp("Maximize\n obj: x\nEnd");
      await vi.waitFor(() => expect(w1.messages).toHaveLength(2));
      const msg2 = w1.messages[1];
      expect(msg2.data.type).toBe("SOLVE");
      expect("wasmBinary" in msg2.data).toBe(false);
      expect(msg2.data.options.wasmUrl).toBeUndefined();
      w1.onmessage?.({
        data: { type: "SOLVE_SUCCESS", id: msg2.data.id, result: { Status: "Optimal" }, runTime: 0.01 },
      });
      await expect(solve2).resolves.toMatchObject({ result: { Status: "Optimal" } });

      // Worker abort & replacement re-sends intact wasmBinary
      const ac = new AbortController();
      const abortedSolve = solveLp("Maximize\n obj: x\nEnd", { signal: ac.signal });
      const queuedSolve = solveLp("Maximize\n obj: x\nEnd");
      await vi.waitFor(() => expect(w1.messages).toHaveLength(3));
      ac.abort();
      await expect(abortedSolve).resolves.toMatchObject({ result: { Status: "Interrupted" } });

      await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
      const w2 = FakeWorker.instances[1];
      await vi.waitFor(() => expect(w2.messages).toHaveLength(1));
      const w2Msg1 = w2.messages[0];
      expect(w2Msg1.data.wasmBinary).toBeInstanceOf(Uint8Array);
      expect(w2Msg1.data.wasmBinary.byteLength).toBe(realBytes.byteLength);
      expect(w2Msg1.data.options.wasmUrl).toBeUndefined();
      w2.onmessage?.({
        data: { type: "SOLVE_SUCCESS", id: w2Msg1.data.id, result: { Status: "Optimal" }, runTime: 0.01 },
      });
      await expect(queuedSolve).resolves.toMatchObject({ result: { Status: "Optimal" } });

      // Changing binary invalidates warmed state and re-sends new binary on existing worker
      const otherHeader = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0x01]);
      setHighsWasmBinary(otherHeader);
      await expect(isHighsWarmed()).resolves.toBe(false);

      const solve3 = solveLp("Maximize\n obj: x\nEnd");
      await vi.waitFor(() => expect(w2.messages).toHaveLength(2));
      expect(w2.messages[1].data.wasmBinary).toEqual(otherHeader);
      w2.onmessage?.({
        data: { type: "SOLVE_SUCCESS", id: w2.messages[1].data.id, result: { Status: "Optimal" }, runTime: 0.01 },
      });
      await solve3;

      // Clearing binary sends wasmBinary: null and restores wasmUrl on existing worker
      setHighsWasmBinary(null);
      await expect(isHighsWarmed()).resolves.toBe(false);
      const solve4 = solveLp("Maximize\n obj: x\nEnd");
      await vi.waitFor(() => expect(w2.messages).toHaveLength(3));
      expect(w2.messages[2].data.wasmBinary).toBeNull();
      expect(typeof w2.messages[2].data.options.wasmUrl).toBe("string");
      w2.onmessage?.({
        data: { type: "SOLVE_SUCCESS", id: w2.messages[2].data.id, result: { Status: "Optimal" }, runTime: 0.01 },
      });
      await solve4;

      // Direct execution of worker.ts with wasmBinary while fetch throws
      vi.resetModules();
      vi.unstubAllGlobals();
      vi.stubGlobal("fetch", fetchMock);
      const workerReplies: any[] = [];
      const selfStub: any = {
        postMessage: (msg: any) => workerReplies.push(msg),
        onmessage: null,
      };
      vi.stubGlobal("self", selfStub);
      await import("../src/modeler/solvers/highs/worker.js");
      expect(typeof selfStub.onmessage).toBe("function");

      await selfStub.onmessage({
        data: { type: "WARMUP", id: "w_1", options: {}, wasmBinary: realBytes },
      });
      expect(workerReplies[0]).toEqual({ type: "WARMUP_SUCCESS", id: "w_1" });

      await selfStub.onmessage({
        data: {
          type: "SOLVE",
          id: "s_1",
          lpString: "Maximize\n obj: 30 x + 50 y\nSubject To\n c1: x + 2 y <= 40\n c2: 2 x + y <= 50\nBounds\n x >= 0\n y >= 0\nGeneral\n x y\nEnd\n",
          options: {},
        },
      });
      expect(workerReplies[1].type).toBe("SOLVE_SUCCESS");
      expect(workerReplies[1].result.Status).toBe("Optimal");
      expect(workerReplies[1].result.ObjectiveValue).toBeCloseTo(1100, 6);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });

  describe("Pumpkin binary loading (setPumpkinWasmBinary / getPumpkinWasmBinary)", () => {
    it("defaults to null, validates Uint8Array / ArrayBuffer / WebAssembly.Module, and manages precedence", async () => {
      const {
        setPumpkinWasmBinary,
        getPumpkinWasmBinary,
        setPumpkinWasmUrl,
        getPumpkinWasmUrl,
      } = await import("../src/modeler/solvers/pumpkin/loader.js");

      expect(getPumpkinWasmBinary()).toBeNull();

      expect(() => setPumpkinWasmBinary(new Uint8Array([]))).toThrow(/wasm|magic|header|byte/i);
      expect(() => setPumpkinWasmBinary(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01]))).toThrow(
        /wasm|magic|header|byte/i
      );
      expect(() =>
        setPumpkinWasmBinary(new TextEncoder().encode("<!DOCTYPE html><html></html>"))
      ).toThrow(/wasm|magic|header/i);
      expect(() => setPumpkinWasmBinary("https://example.com/pumpkin.wasm" as any)).toThrow(
        /Uint8Array|ArrayBuffer|WebAssembly\.Module|null/i
      );
      expect(() => setPumpkinWasmBinary(42 as any)).toThrow(
        /Uint8Array|ArrayBuffer|WebAssembly\.Module|null/i
      );
      expect(getPumpkinWasmBinary()).toBeNull();

      const realBytes = readWasmBytes(PUMPKIN_WASM_PATH);
      const view = makeOffsetSubarrayView(realBytes);
      setPumpkinWasmBinary(view);
      const stored = getPumpkinWasmBinary();
      expect(stored).toBeInstanceOf(Uint8Array);
      expect((stored as Uint8Array).byteLength).toBe(realBytes.byteLength);
      expect((stored as Uint8Array).byteOffset).toBe(0);
      view.fill(0);
      expect((getPumpkinWasmBinary() as Uint8Array)[0]).toBe(0x00);

      // Accepts WebAssembly.Module
      const compiled = await WebAssembly.compile(realBytes);
      setPumpkinWasmBinary(compiled);
      expect(getPumpkinWasmBinary()).toBe(compiled);

      // Mutual clearing with setPumpkinWasmUrl
      setPumpkinWasmUrl("https://example.com/pumpkin.wasm");
      expect(getPumpkinWasmUrl()).toBe("https://example.com/pumpkin.wasm");
      expect(getPumpkinWasmBinary()).toBeNull();

      setPumpkinWasmBinary(realBytes.buffer.slice(0));
      expect(getPumpkinWasmBinary()).toBeInstanceOf(Uint8Array);
      expect(getPumpkinWasmUrl()).toBeNull();

      setPumpkinWasmBinary(null);
      expect(getPumpkinWasmBinary()).toBeNull();
    });

    it("solves and checks (Sat & Unsat unsatCore) without fetch for Uint8Array and WebAssembly.Module, and honors per-call wasmUrl override", async () => {
      const fetchMock = vi.fn().mockRejectedValue(new Error("fetch blocked by connect-src 'none'"));
      vi.stubGlobal("fetch", fetchMock);

      const { Model: FreshModel, expr: freshExpr, maximize: freshMaximize } = await import(
        "../src/index.js"
      );
      const {
        setPumpkinWasmBinary,
        isPumpkinRuntimeCached,
        resetPumpkinLoader,
      } = await import("../src/modeler/solvers/pumpkin/loader.js");
      const { warmupPumpkin, isPumpkinWarmed } = await import(
        "../src/modeler/solvers/pumpkin/worker-client.js"
      );

      const realBytes = readWasmBytes(PUMPKIN_WASM_PATH);
      const compiledModule = await WebAssembly.compile(realBytes);

      for (const binaryInput of [makeOffsetSubarrayView(realBytes), compiledModule]) {
        setPumpkinWasmBinary(binaryInput);
        expect(isPumpkinRuntimeCached()).toBe(false);
        expect(isPumpkinWarmed({ useWorker: false })).toBe(false);

        await expect(warmupPumpkin({ useWorker: false })).resolves.toEqual({ cached: false });
        expect(isPumpkinRuntimeCached()).toBe(true);
        expect(isPumpkinWarmed({ useWorker: false })).toBe(true);

        // 1. solve()
        const opt = new FreshModel("PumpkinBinarySolve", { solver: "pumpkin" });
        const x = opt.integer("x", { lb: 0, ub: 10 });
        opt.constraint(freshExpr`${x} <= 6`, "cap");
        opt.objective(freshMaximize(freshExpr`10 * ${x}`));
        expect(await opt.solve({ useWorker: false })).toBe("Optimal");
        expect(opt.objectiveValue).toBe(60);
        expect(x.value).toBe(6);

        // 2. check() Sat and Unsat with unsatCore
        const chk = new FreshModel("PumpkinBinaryCheck", { solver: "pumpkin" });
        const a = chk.bool("a");
        const u = chk.integer("u", { lb: 0, ub: 5 });
        chk.constraint(a, "must_a");
        chk.constraint(u.ge(1), "unrelated");
        const satRes = await chk.check({ useWorker: false });
        expect(satRes.status).toBe("Sat");
        expect(satRes.values.a).toBe(true);

        chk.constraint(a.not(), "forbid_a");
        const unsatRes = await chk.check({ useWorker: false });
        expect(unsatRes.status).toBe("Unsat");
        expect(unsatRes.unsatCore).toEqual(expect.arrayContaining(["must_a", "forbid_a"]));
        expect(unsatRes.unsatCore).not.toContain("unrelated");
        expect(fetchMock).not.toHaveBeenCalled();
      }

      // Per-call { wasmUrl } overrides global binary without clearing global binary
      setPumpkinWasmBinary(realBytes);
      const overrideModel = new FreshModel("OverrideTest", { solver: "pumpkin" });
      overrideModel.constraint(overrideModel.bool("b"));
      await expect(
        overrideModel.check({ useWorker: false, wasmUrl: "https://override.test/pumpkin.wasm" })
      ).rejects.toThrow(/connect-src|pumpkin\.wasm/i);
      expect(fetchMock).toHaveBeenCalledWith("https://override.test/pumpkin.wasm");

      // Corrupt binary rejects cleanly and recovers
      setPumpkinWasmBinary(new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, 0xff]));
      await expect(overrideModel.check({ useWorker: false })).rejects.toThrow();
      expect(isPumpkinRuntimeCached()).toBe(false);

      setPumpkinWasmBinary(null);
      resetPumpkinLoader();
      const bundledRes = await overrideModel.check({ useWorker: false });
      expect(bundledRes.status).toBe("Sat");
    });

    it("transfers wasmBinary to Pumpkin worker once per worker instance, resets on setter change, and runs worker.ts without fetch", async () => {
      const fetchMock = vi.fn().mockRejectedValue(new Error("fetch blocked by connect-src 'none'"));
      vi.stubGlobal("fetch", fetchMock);

      const { setPumpkinWasmBinary, resetPumpkinLoader } = await import(
        "../src/modeler/solvers/pumpkin/loader.js"
      );
      const { createPumpkinWorkerClient } = await import(
        "../src/modeler/solvers/pumpkin/worker-client.js"
      );

      const realBytes = readWasmBytes(PUMPKIN_WASM_PATH);
      setPumpkinWasmBinary(realBytes);

      const created: FakeWorker[] = [];
      const client = createPumpkinWorkerClient({
        workerFactory: () => {
          const w = new FakeWorker();
          created.push(w);
          return w as unknown as Worker;
        },
      });

      const reqJson = JSON.stringify({
        vars: [{ name: "x", lb: 0, ub: 6 }],
        boolVars: [],
        constraints: [],
        logicalConstraints: [],
        auxPropagators: [],
        sense: "Maximize",
        objectiveTerms: [{ varIndex: 0, coeff: 10 }],
        objectiveConstant: 0,
        timeLimitMs: null,
      });

      // 1. First call sends wasmBinary and omits wasmUrl
      const p1 = client.solve({ requestJson: reqJson });
      await vi.waitFor(() => expect(created[0]?.messages).toHaveLength(1));
      const msg1 = created[0].messages[0];
      expect(msg1.data.wasmBinary).toBeInstanceOf(Uint8Array);
      expect(msg1.data.wasmBinary.byteLength).toBe(realBytes.byteLength);
      expect("wasmUrl" in msg1.data).toBe(false);
      expect(msg1.transfer).toBeUndefined();
      expect(fetchMock).not.toHaveBeenCalled();

      created[0].onmessage?.({
        data: {
          id: msg1.data.id,
          type: "SOLVE_SUCCESS",
          responseJson: JSON.stringify({ status: "Optimal", terminationStatus: "Optimal", objectiveValue: 60, values: [["x", 6]], boolValues: [] }),
          runTime: 0.01,
        },
      });
      await expect(p1).resolves.toMatchObject({ status: "Optimal", objectiveValue: 60 });
      expect(client.isWarmed()).toBe(true);

      // 2. Second call on same worker omits wasmBinary
      const p2 = client.check({ requestJson: reqJson });
      await vi.waitFor(() => expect(created[0].messages).toHaveLength(2));
      const msg2 = created[0].messages[1];
      expect("wasmBinary" in msg2.data).toBe(false);
      expect("wasmUrl" in msg2.data).toBe(false);
      created[0].onmessage?.({
        data: {
          id: msg2.data.id,
          type: "CHECK_SUCCESS",
          responseJson: JSON.stringify({ status: "Sat", values: [["x", 6]], boolValues: [] }),
          runTime: 0.01,
        },
      });
      await expect(p2).resolves.toMatchObject({ status: "Sat" });

      // 3. Clearing binary sends wasmBinary: null & bundled null wasmUrl
      setPumpkinWasmBinary(null);
      expect(client.isWarmed()).toBe(false);
      const p3 = client.check({ requestJson: reqJson });
      await vi.waitFor(() => expect(created[0].messages).toHaveLength(3));
      const msg3 = created[0].messages[2];
      expect(msg3.data.wasmBinary).toBeNull();
      expect(msg3.data.wasmUrl).toBeNull();
      created[0].onmessage?.({
        data: {
          id: msg3.data.id,
          type: "CHECK_SUCCESS",
          responseJson: JSON.stringify({ status: "Sat", values: [["x", 6]], boolValues: [] }),
          runTime: 0.01,
        },
      });
      await p3;

      client.dispose();
      resetPumpkinLoader();

      // 4. Direct execution of pumpkin/worker.ts with Uint8Array and WebAssembly.Module while fetch throws
      const compiledModule = await WebAssembly.compile(realBytes);
      for (const binaryPayload of [realBytes, compiledModule]) {
        vi.resetModules();
        vi.unstubAllGlobals();
        vi.stubGlobal("fetch", fetchMock);

        const replies: any[] = [];
        const scopeStub: any = {
          onmessage: null,
          postMessage: (msg: any) => replies.push(msg),
        };
        vi.stubGlobal("onmessage", undefined);
        vi.stubGlobal("postMessage", scopeStub.postMessage);
        await import("../src/modeler/solvers/pumpkin/worker.js");
        const onmessage = (globalThis as any).onmessage;
        expect(typeof onmessage).toBe("function");

        await onmessage({
          data: {
            id: 1,
            type: "solve",
            requestJson: reqJson,
            wasmBinary: binaryPayload,
          },
        });
        const solveReply = replies.find((r) => r.id === 1 && r.type === "SOLVE_SUCCESS");
        expect(solveReply).toBeDefined();
        const parsedSolve = JSON.parse(solveReply.responseJson);
        expect(parsedSolve.status).toBe("Optimal");
        expect(parsedSolve.objectiveValue).toBe(60);

        await onmessage({
          data: {
            id: 2,
            type: "check",
            requestJson: JSON.stringify({
              vars: [],
              boolVars: ["a"],
              constraints: [],
              logicalConstraints: [
                { name: "must_a", expr: { kind: "boolVar", index: 0 } },
                { name: "forbid_a", expr: { kind: "not", child: { kind: "boolVar", index: 0 } } },
              ],
              auxPropagators: [],
              timeLimitMs: null,
            }),
          },
        });
        const checkReply = replies.find((r) => r.id === 2 && r.type === "CHECK_SUCCESS");
        expect(checkReply).toBeDefined();
        const parsedCheck = JSON.parse(checkReply.responseJson);
        expect(parsedCheck.status).toBe("Unsat");
        expect(parsedCheck.unsatCore).toEqual(expect.arrayContaining(["must_a", "forbid_a"]));
        expect(fetchMock).not.toHaveBeenCalled();
      }
    });
  });
});
