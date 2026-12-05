import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

class FakeWorker {
  static instances: FakeWorker[] = [];
  onmessage: ((event: any) => void) | null = null;
  onerror: ((event: any) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  messages: any[] = [];
  terminate = vi.fn();
  postMessage(data: any) { this.messages.push(data); }
  constructor() { FakeWorker.instances.push(this); }
}

describe("HiGHS worker failures", () => {
  beforeEach(() => {
    vi.resetModules();
    FakeWorker.instances = [];
    vi.stubGlobal("window", {});
    vi.stubGlobal("Worker", FakeWorker);
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("rejects all pending requests on a load error and permits a fresh worker", async () => {
    const { solveLp } = await import("../src/modeler/solvers/highs/worker-client.js");
    const requests = [
      solveLp("first", { useWorker: true }),
      solveLp("second", { useWorker: true }),
    ];
    const rejected = requests.map((request) => expect(request).rejects.toThrow("Worker failed"));
    await vi.waitFor(() => expect(FakeWorker.instances[0]?.messages).toHaveLength(1));
    const failed = FakeWorker.instances[0];
    failed.onerror?.({ message: "404" });
    await Promise.all(rejected);
    expect(failed.terminate).toHaveBeenCalledOnce();

    const retry = solveLp("retry", { useWorker: true });
    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
    const worker = FakeWorker.instances[1];
    const id = worker.messages[0].id;
    worker.onmessage?.({ data: { type: "SOLVE_SUCCESS", id, result: { Status: "Optimal" }, runTime: 0 } });
    await expect(retry).resolves.toMatchObject({ result: { Status: "Optimal" } });
  });

  it("rejects when a response cannot be deserialized", async () => {
    const { solveLp } = await import("../src/modeler/solvers/highs/worker-client.js");
    const request = solveLp("model", { useWorker: true });
    const rejected = expect(request).rejects.toThrow("deserialize");
    await vi.waitFor(() => expect(FakeWorker.instances[0]?.messages).toHaveLength(1));
    FakeWorker.instances[0].onmessageerror?.();
    await rejected;
  });

  it("rejects a failed postMessage instead of leaving a pending promise", async () => {
    vi.spyOn(FakeWorker.prototype, "postMessage").mockImplementationOnce(() => { throw new Error("clone failed"); });
    const { solveLp } = await import("../src/modeler/solvers/highs/worker-client.js");
    await expect(solveLp("model", { useWorker: true })).rejects.toThrow("clone failed");
  });

  it("defaults to calling-thread execution across all browser origins and opts into Workers only with useWorker: true", async () => {
    for (const winStub of [
      // Standard HTTPS origin
      { origin: "https://example.com", location: { origin: "https://example.com", protocol: "https:" } },
      // Same-origin about:blank iframe inherits window.origin from parent
      { origin: "https://example.com", location: { origin: "null", protocol: "about:" } },
      // URL-loaded <iframe sandbox="allow-scripts" src="https://example.com/embed.html">
      { origin: "null", location: { origin: "https://example.com", protocol: "https:" } },
      // Local file:// page in Chromium
      { origin: "null", location: { origin: "file://", protocol: "file:" } },
      // Fallback path when synthetic environment omits window.origin on file:
      { location: { origin: "file://", protocol: "file:" } },
    ]) {
      vi.resetModules();
      FakeWorker.instances = [];
      vi.stubGlobal("window", winStub);
      vi.stubGlobal("Worker", FakeWorker);

      const loader = await import("../src/modeler/solvers/highs/loader.js");
      vi.spyOn(loader, "resolveBrowserWasmUrl").mockResolvedValue("https://cdn.example.com/highs.wasm");
      vi.spyOn(loader, "getHighs").mockResolvedValue({} as any);
      const isCachedSpy = vi.spyOn(loader, "isHighsCached").mockResolvedValue(true);
      const mainThreadSpy = vi
        .spyOn(loader, "solveLpWithHighs")
        .mockResolvedValue({ result: { Status: "Optimal", ObjectiveValue: 42, Columns: {}, Rows: [] }, runTime: 0.01 });

      const workerClient = await import("../src/modeler/solvers/highs/worker-client.js");
      const highsIndex = await import("../src/modeler/solvers/highs/index.js");
      expect("shouldUseWorker" in workerClient).toBe(false);
      expect("shouldUseWorker" in highsIndex).toBe(false);

      const { solveLp, warmupHighs, isHighsWarmed } = workerClient;

      await expect(isHighsWarmed()).resolves.toBe(true);
      expect(isCachedSpy).toHaveBeenCalledOnce();
      await expect(warmupHighs()).resolves.toEqual({ cached: true });

      const defaultRes = await solveLp("Maximize\n obj: x\nEnd");
      expect(defaultRes.result.Status).toBe("Optimal");
      expect(FakeWorker.instances).toHaveLength(0);
      expect(mainThreadSpy).toHaveBeenCalledOnce();

      await expect(isHighsWarmed({ useWorker: true })).resolves.toBe(false);
      const explicitWorkerPromise = solveLp("Maximize\n obj: x\nEnd", { useWorker: true });
      await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1));
      const worker = FakeWorker.instances[0];
      const reqId = worker.messages[0].id;
      worker.onmessage?.({
        data: { type: "SOLVE_SUCCESS", id: reqId, result: { Status: "Optimal" }, runTime: 0.01 },
      });
      await expect(explicitWorkerPromise).resolves.toMatchObject({ result: { Status: "Optimal" } });
    }
  });

  it("warms up the HiGHS worker once per active worker instance when useWorker: true and resets cache on worker failure", async () => {
    vi.resetModules();
    FakeWorker.instances = [];
    vi.stubGlobal("window", { origin: "https://example.com", location: { origin: "https://example.com", protocol: "https:" } });
    vi.stubGlobal("Worker", FakeWorker);

    const loader = await import("../src/modeler/solvers/highs/loader.js");
    vi.spyOn(loader, "resolveBrowserWasmUrl").mockResolvedValue("https://cdn.example.com/highs.wasm");

    const { isHighsWarmed, warmupHighs } = await import(
      "../src/modeler/solvers/highs/worker-client.js"
    );
    await expect(isHighsWarmed({ useWorker: true })).resolves.toBe(false);

    const firstWarmup = warmupHighs({ useWorker: true });
    await vi.waitFor(() => expect(FakeWorker.instances[0]?.messages).toHaveLength(1));
    const worker1 = FakeWorker.instances[0];
    expect(worker1.messages[0].type).toBe("WARMUP");
    worker1.onmessage?.({ data: { type: "WARMUP_SUCCESS", id: worker1.messages[0].id } });
    await expect(firstWarmup).resolves.toEqual({ cached: false });
    await expect(isHighsWarmed({ useWorker: true })).resolves.toBe(true);

    // Second warmup on the same healthy worker must short-circuit without posting
    await expect(warmupHighs({ useWorker: true })).resolves.toEqual({ cached: true });
    expect(worker1.messages).toHaveLength(1);

    // Worker crash clears warmed state so retry warms a fresh worker
    worker1.onerror?.({ message: "worker crashed" });
    await expect(isHighsWarmed({ useWorker: true })).resolves.toBe(false);
    const retryWarmup = warmupHighs({ useWorker: true });
    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
    const worker2 = FakeWorker.instances[1];
    expect(worker2.messages[0].type).toBe("WARMUP");
    worker2.onmessage?.({ data: { type: "WARMUP_SUCCESS", id: worker2.messages[0].id } });
    await expect(retryWarmup).resolves.toEqual({ cached: false });
  });

  it("terminates active worker, settles warmup, and redispatches queued requests when warmupHighs is aborted", async () => {
    vi.resetModules();
    FakeWorker.instances = [];
    vi.stubGlobal("window", { origin: "https://example.com", location: { origin: "https://example.com", protocol: "https:" } });
    vi.stubGlobal("Worker", FakeWorker);

    const loader = await import("../src/modeler/solvers/highs/loader.js");
    vi.spyOn(loader, "resolveBrowserWasmUrl").mockResolvedValue("https://cdn.example.com/highs.wasm");

    const { isHighsWarmed, warmupHighs, solveLp } = await import(
      "../src/modeler/solvers/highs/worker-client.js"
    );

    const ac = new AbortController();
    const warmupPromise = warmupHighs({ useWorker: true, signal: ac.signal });
    await vi.waitFor(() => expect(FakeWorker.instances[0]?.messages).toHaveLength(1));
    const worker1 = FakeWorker.instances[0];
    expect(worker1.messages[0].type).toBe("WARMUP");

    const queuedSolve = solveLp("Maximize\n obj: x\nEnd", { useWorker: true });
    ac.abort();

    await expect(warmupPromise).resolves.toEqual({ cached: false });
    expect(worker1.terminate).toHaveBeenCalledOnce();
    await expect(isHighsWarmed({ useWorker: true })).resolves.toBe(false);

    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(2));
    const worker2 = FakeWorker.instances[1];
    expect(worker2.messages).toHaveLength(1);
    expect(worker2.messages[0].type).toBe("SOLVE");
    worker2.onmessage?.({
      data: { type: "SOLVE_SUCCESS", id: worker2.messages[0].id, result: { Status: "Optimal" }, runTime: 0.01 },
    });
    await expect(queuedSolve).resolves.toMatchObject({ result: { Status: "Optimal" } });
    await expect(isHighsWarmed({ useWorker: true })).resolves.toBe(true);
  });

  it("propagates synchronous Worker creation errors when useWorker: true instead of falling back to main-thread WASM", async () => {
    vi.resetModules();
    vi.stubGlobal("window", {
      origin: "https://example.com",
      location: { origin: "https://example.com", protocol: "https:" },
    });
    vi.stubGlobal("Worker", class ThrowingWorker {
      constructor() {
        throw new Error("Worker blocked by CSP");
      }
    });

    const loader = await import("../src/modeler/solvers/highs/loader.js");
    vi.spyOn(loader, "resolveBrowserWasmUrl").mockResolvedValue("https://cdn.example.com/highs.wasm");
    const mainThreadSpy = vi.spyOn(loader, "solveLpWithHighs");
    const getHighsSpy = vi.spyOn(loader, "getHighs");

    const { solveLp, warmupHighs } = await import("../src/modeler/solvers/highs/worker-client.js");

    await expect(solveLp("Maximize\n obj: x\nEnd", { useWorker: true })).rejects.toThrow("Worker blocked by CSP");
    await expect(warmupHighs({ useWorker: true })).rejects.toThrow("Worker blocked by CSP");
    expect(mainThreadSpy).not.toHaveBeenCalled();
    expect(getHighsSpy).not.toHaveBeenCalled();
  });

  it("rejects explicitly when useWorker: true is requested and browser Web Workers are unavailable", async () => {
    // 1. Node.js / Worker undefined
    vi.resetModules();
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("Worker", undefined);

    let loader = await import("../src/modeler/solvers/highs/loader.js");
    let mainThreadSpy = vi.spyOn(loader, "solveLpWithHighs");
    let getHighsSpy = vi.spyOn(loader, "getHighs");
    let workerClient = await import("../src/modeler/solvers/highs/worker-client.js");

    await expect(
      workerClient.solveLp("Maximize\n obj: x\nEnd", { useWorker: true })
    ).rejects.toThrow(/Web Worker.*unavailable|useWorker/i);
    await expect(workerClient.warmupHighs({ useWorker: true })).rejects.toThrow(
      /Web Worker.*unavailable|useWorker/i
    );
    expect(mainThreadSpy).not.toHaveBeenCalled();
    expect(getHighsSpy).not.toHaveBeenCalled();

    // 2. Browser opaque origin with Node-style polyfilled Worker (unref on prototype)
    vi.resetModules();
    vi.stubGlobal("window", { origin: "null", location: { origin: "file://", protocol: "file:" } });
    vi.stubGlobal(
      "Worker",
      class NodePolyfillWorker {
        unref() {}
      }
    );

    loader = await import("../src/modeler/solvers/highs/loader.js");
    mainThreadSpy = vi.spyOn(loader, "solveLpWithHighs");
    workerClient = await import("../src/modeler/solvers/highs/worker-client.js");

    await expect(
      workerClient.solveLp("Maximize\n obj: x\nEnd", { useWorker: true })
    ).rejects.toThrow(/Web Worker.*unavailable|useWorker/i);
    await expect(workerClient.warmupHighs({ useWorker: true })).rejects.toThrow(
      /Web Worker.*unavailable|useWorker/i
    );
    await expect(workerClient.isHighsWarmed({ useWorker: true })).resolves.toBe(false);
    await expect(workerClient.isHighsWarmed({ useWorker: "true" as any })).rejects.toThrow(
      /Invalid HiGHS option "useWorker"/i
    );
    const { peekLatchedDefaultWasmSource } = await import(
      "../src/modeler/solvers/embedded-wasm.js"
    );
    expect(peekLatchedDefaultWasmSource("highs")).toBeNull();
    expect(mainThreadSpy).not.toHaveBeenCalled();
  });

  it("rejects unknown function options in worker serialization instead of silently dropping them", async () => {
    vi.resetModules();
    FakeWorker.instances = [];
    vi.stubGlobal("window", {
      origin: "https://example.com",
      location: { origin: "https://example.com", protocol: "https:" },
    });
    vi.stubGlobal("Worker", FakeWorker);

    const loader = await import("../src/modeler/solvers/highs/loader.js");
    vi.spyOn(loader, "resolveBrowserWasmUrl").mockResolvedValue("https://cdn.example.com/highs.wasm");

    const { solveLp } = await import("../src/modeler/solvers/highs/worker-client.js");

    await expect(
      solveLp("Maximize\n obj: x\nEnd", {
        useWorker: true,
        customCallback: () => {},
      } as any)
    ).rejects.toThrow(/customCallback|function/i);
    expect(FakeWorker.instances).toHaveLength(0);
  });

  it("rejects queued worker requests cleanly if worker recreation throws after abort", async () => {
    vi.resetModules();
    let creations = 0;
    class FailOnSecondWorker extends FakeWorker {
      constructor() {
        super();
        creations++;
        if (creations === 2) {
          throw new Error("Recreation failed");
        }
      }
    }
    FakeWorker.instances = [];
    vi.stubGlobal("window", {
      origin: "https://example.com",
      location: { origin: "https://example.com", protocol: "https:" },
    });
    vi.stubGlobal("Worker", FailOnSecondWorker);

    const loader = await import("../src/modeler/solvers/highs/loader.js");
    vi.spyOn(loader, "resolveBrowserWasmUrl").mockResolvedValue("https://cdn.example.com/highs.wasm");

    const { solveLp } = await import("../src/modeler/solvers/highs/worker-client.js");
    const ac = new AbortController();
    const first = solveLp("Maximize\n obj: x\nEnd", { useWorker: true, signal: ac.signal });
    const queued = solveLp("Maximize\n obj: x\nEnd", { useWorker: true });

    await vi.waitFor(() => expect(FakeWorker.instances).toHaveLength(1));
    ac.abort();

    await expect(first).resolves.toMatchObject({ result: { Status: "Interrupted" } });
    await expect(queued).rejects.toThrow("Recreation failed");
  });

  it("recognizes browser WorkerGlobalScope in isBrowserWebWorkerAvailable() while returning false in Node.js", async () => {
    const { isBrowserWebWorkerAvailable } = await import(
      "../src/modeler/solvers/browser-worker.js"
    );
    const origProto = Object.getPrototypeOf(globalThis);
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("Worker", undefined);
    expect(isBrowserWebWorkerAvailable()).toBe(false);

    const FakeWorkerGlobalScope = function () {};
    vi.stubGlobal("WorkerGlobalScope", FakeWorkerGlobalScope);
    vi.stubGlobal("Worker", FakeWorker);
    Object.setPrototypeOf(globalThis, FakeWorkerGlobalScope.prototype);
    try {
      expect(isBrowserWebWorkerAvailable()).toBe(true);
    } finally {
      Object.setPrototypeOf(globalThis, origProto);
      vi.unstubAllGlobals();
    }
  });

  it("wraps cross-origin SecurityError during Worker creation with actionable guidance while preserving generic errors", async () => {
    class CrossOriginWorker {
      constructor() {
        throw new DOMException(
          "Failed to construct 'Worker': Script at 'https://cdn.example/solvers/highs-worker.js' cannot be accessed from origin 'https://app.example'.",
          "SecurityError"
        );
      }
    }
    vi.resetModules();
    vi.stubGlobal("window", { origin: "https://app.example", location: { origin: "https://app.example", protocol: "https:" } });
    vi.stubGlobal("Worker", CrossOriginWorker);

    const { solveLp } = await import("../src/modeler/solvers/highs/worker-client.js");
    await expect(solveLp("Maximize\n obj: x\nEnd", { useWorker: true })).rejects.toThrow(
      /cross-origin[\s\S]*useWorker: false[\s\S]*washi\.min\.js/i
    );

    class GenericWorker {
      constructor() {
        throw new Error("boom-worker-init");
      }
    }
    vi.resetModules();
    vi.stubGlobal("window", { origin: "https://app.example", location: { origin: "https://app.example", protocol: "https:" } });
    vi.stubGlobal("Worker", GenericWorker);
    const { solveLp: solveLpGeneric } = await import("../src/modeler/solvers/highs/worker-client.js");
    await expect(solveLpGeneric("Maximize\n obj: x\nEnd", { useWorker: true })).rejects.toThrow(
      "boom-worker-init"
    );
  });
});
