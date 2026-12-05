import { describe, it, expect, vi, afterEach } from "vitest";
import { Model, expr, maximize, not, setDefaultSolver } from "../src/index.js";
import {
  createPlaygroundModelSnapshot,
  executeModelCode,
} from "../examples/web-demo/src/ui/runner.js";

class MockWebWorker {
  static instances: MockWebWorker[] = [];
  onmessage: ((event: MessageEvent<any>) => void) | null = null;
  onerror: ((event: ErrorEvent) => void) | null = null;
  postedMessages: any[] = [];
  terminated = false;

  constructor(
    public readonly url: URL | string,
    public readonly options?: WorkerOptions
  ) {
    MockWebWorker.instances.push(this);
  }

  postMessage(data: any): void {
    this.postedMessages.push(data);
  }

  terminate(): void {
    this.terminated = true;
  }

  emitMessage(data: any): void {
    this.onmessage?.({ data } as MessageEvent<any>);
  }

  emitError(message: string): void {
    this.onerror?.({ message } as ErrorEvent);
  }
}

describe("Worker-isolated runner clients & Playground model snapshots", () => {
  afterEach(() => {
    MockWebWorker.instances = [];
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.resetModules();
  });

  describe("createPlaygroundModelSnapshot", () => {
    it("serializes Optimal numeric and Boolean variables, LP string, and objective value", async () => {
      const m = new Model("SnapshotOpt");
      const x = m.integer("x", { lb: 0, ub: 5 });
      const b = m.bool("b");
      m.constraint(expr`${x} <= 3`, "cap");
      m.constraint(b, "flag");
      m.objective(maximize(x));
      await m.solve();

      const snap = createPlaygroundModelSnapshot(m);
      expect(snap.status).toBe("Optimal");
      expect(snap.hasPrimalSolution).toBe(true);
      expect(snap.objectiveValue).toBe(3);
      expect(snap.lpError).toBeNull();
      expect(snap.lpString).toContain("Maximize");
      expect(snap.variables).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "x", type: "Integer", value: 3, lb: 0, ub: 5 }),
          expect.objectContaining({ name: "b", type: "Boolean", value: true }),
        ])
      );
      expect(() => structuredClone(snap)).not.toThrow();
    });

    it("serializes Unsat / unsatCore and NotSolved models cleanly without Functions or Maps", async () => {
      const unsat = new Model("SnapshotUnsat");
      const a = unsat.bool("a");
      unsat.constraint(a, "rule_a");
      unsat.constraint(not(a), "rule_not_a");
      await unsat.check("pumpkin");

      const unsatSnap = createPlaygroundModelSnapshot(unsat);
      expect(unsatSnap.status).toBe("Unsat");
      expect(unsatSnap.hasPrimalSolution).toBe(false);
      expect(unsatSnap.unsatCore).toEqual(expect.arrayContaining(["rule_a", "rule_not_a"]));

      const idle = new Model("SnapshotNotSolved");
      idle.continuous("z", { lb: 0, ub: 10 });
      const idleSnap = createPlaygroundModelSnapshot(idle);
      expect(idleSnap.status).toBe("NotSolved");
      expect(idleSnap.hasPrimalSolution).toBe(false);
      expect(idleSnap.objectiveValue).toBeNull();
    });
  });

  describe("runWashiExerciseInWorker", () => {
    it("executes via Lazy Web Worker, recovers on timeout, and resets on crash", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("Worker", MockWebWorker);
      const { runWashiExerciseInWorker } = await import(
        "../examples/web-demo/exercises/src/runner/washi-worker-client.js"
      );

      // 1. Normal completion reuses the same lazy Worker
      const p1 = runWashiExerciseInWorker("export async function solve() {}", [{ a: 1 }]);
      expect(MockWebWorker.instances).toHaveLength(1);
      const w1 = MockWebWorker.instances[0];
      expect(w1.options).toEqual({ type: "module" });
      expect(w1.postedMessages[0]).toMatchObject({
        requestId: 1,
        code: "export async function solve() {}",
        inputs: [{ a: 1 }],
      });
      w1.emitMessage({
        type: "result",
        requestId: 1,
        result: {
          ok: true,
          logs: ["done"],
          outputs: [{ sum: 1 }],
          metrics: [{ varCount: 1, constraintCount: 0, solveTimeMs: 2, solverStatus: "Optimal" }],
          lpPreview: "Maximize",
          runTimeMs: 5,
        },
      });
      await expect(p1).resolves.toMatchObject({ ok: true, outputs: [{ sum: 1 }] });

      // 2. Timeout terminates hung Worker and next call spawns a fresh one
      const pTimeout = runWashiExerciseInWorker("while(true){}", [], { timeoutMs: 1000 });
      expect(MockWebWorker.instances).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1000);
      await expect(pTimeout).resolves.toMatchObject({
        ok: false,
        error: expect.stringMatching(/timed out/i),
      });
      expect(w1.terminated).toBe(true);

      // 3. Worker crash resets cleanly on new worker
      const pCrash = runWashiExerciseInWorker("throw 1", []);
      expect(MockWebWorker.instances).toHaveLength(2);
      const w2 = MockWebWorker.instances[1];
      w2.emitError("Simulated worker crash");
      await expect(pCrash).resolves.toMatchObject({
        ok: false,
        error: "Simulated worker crash",
      });
      expect(w2.terminated).toBe(true);
    });
  });

  describe("executeModelCodeInWorker", () => {
    it("posts code + assetUrls to Module Worker and resolves serializable modelSnapshot", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("Worker", MockWebWorker);
      const { executeModelCodeInWorker } = await import(
        "../examples/web-demo/src/ui/playground-worker-client.js"
      );

      const assets = {
        highsWasmUrl: "https://washi.ohtaman.dev/solvers/highs.wasm",
        pumpkinWasmUrl: "https://washi.ohtaman.dev/solvers/pumpkin.wasm",
        z3JsUrl: "https://washi.ohtaman.dev/solvers/z3-built.js",
        z3WasmUrl: "https://washi.ohtaman.dev/solvers/z3-built.wasm",
      };

      const p1 = executeModelCodeInWorker("const m = new Model();", assets, {
        defaultSolver: "pumpkin",
      });
      expect(MockWebWorker.instances).toHaveLength(1);
      const w1 = MockWebWorker.instances[0];
      expect(w1.options).toEqual({ type: "module" });
      expect(w1.postedMessages[0]).toMatchObject({
        requestId: 1,
        code: "const m = new Model();",
        assetUrls: assets,
        defaultSolver: "pumpkin",
      });

      w1.emitMessage({
        type: "result",
        requestId: 1,
        result: {
          success: true,
          logs: ["ok"],
          modelSnapshot: {
            status: "Optimal",
            hasPrimalSolution: true,
            objectiveValue: 42,
            conflicts: [],
            unsatCore: [],
            lpString: "Maximize",
            lpError: null,
            variables: [],
          },
          runTime: 0.01,
        },
      });
      await expect(p1).resolves.toMatchObject({
        success: true,
        modelSnapshot: { status: "Optimal", objectiveValue: 42 },
      });

      const pTimeout = executeModelCodeInWorker("while(true){}", assets, { timeoutMs: 500 });
      await vi.advanceTimersByTimeAsync(500);
      await expect(pTimeout).resolves.toMatchObject({
        success: false,
        error: expect.stringMatching(/timed out/i),
      });
      expect(w1.terminated).toBe(true);
    });

    it("applies defaultSolver in executeModelCode when snippet omits solver while preserving explicit overrides", async () => {
      const { PumpkinSolver } = await import("../src/modeler/solvers/pumpkin.js");
      const pumpkinCheckSpy = vi.spyOn(PumpkinSolver.prototype, "check");
      try {
        setDefaultSolver("highs");
        const pumpkinDefaultRes = await executeModelCode(
          `
            const m = new Model("DefaultPumpkinCheck");
            const a = m.bool("a");
            m.constraint(a, "c1");
            await m.check();
          `,
          { defaultSolver: "pumpkin" }
        );
        expect(pumpkinDefaultRes.success).toBe(true);
        expect(pumpkinDefaultRes.modelSnapshot?.status).toBe("Sat");
        expect(pumpkinCheckSpy).toHaveBeenCalledTimes(1);

        const explicitHighsRes = await executeModelCode(
          `
            const m = new Model("ExplicitHighs", { solver: "highs" });
            const x = m.integer("x", { lb: 0, ub: 4 });
            m.objective(maximize(x));
            await m.solve();
          `,
          { defaultSolver: "pumpkin" }
        );
        expect(explicitHighsRes.success).toBe(true);
        expect(explicitHighsRes.modelSnapshot?.status).toBe("Optimal");
        expect(explicitHighsRes.modelSnapshot?.objectiveValue).toBe(4);
        expect(pumpkinCheckSpy).toHaveBeenCalledTimes(1);
      } finally {
        setDefaultSolver("highs");
      }
    });
  });

  describe("runWashiSnippetInWorker", () => {
    it("forwards loading/running phases, forwards assetOrigin, and recovers from timeout/crash", async () => {
      vi.useFakeTimers();
      vi.stubGlobal("Worker", MockWebWorker);
      vi.stubGlobal("window", { location: { origin: "https://washi.ohtaman.dev" } });
      const { runWashiSnippetInWorker } = await import(
        "../docs/.vitepress/theme/utils/snippet-worker-client.js"
      );

      const phases: string[] = [];
      const p1 = runWashiSnippetInWorker("await m.solve()", {
        onPhase: (phase) => phases.push(phase),
      });
      expect(MockWebWorker.instances).toHaveLength(1);
      const w1 = MockWebWorker.instances[0];
      expect(w1.options).toEqual({ type: "module" });
      expect(w1.postedMessages[0]).toMatchObject({
        requestId: 1,
        rawCode: "await m.solve()",
        assetOrigin: "https://washi.ohtaman.dev",
      });

      w1.emitMessage({ type: "phase", requestId: 1, phase: "loading" });
      w1.emitMessage({ type: "phase", requestId: 1, phase: "running" });
      w1.emitMessage({
        type: "result",
        requestId: 1,
        result: {
          logs: ["Optimal"],
          errorMsg: null,
          loadTimeMs: 12,
          solveTimeMs: 3,
          runTimeMs: 15,
          wasCached: false,
        },
      });

      await expect(p1).resolves.toMatchObject({ logs: ["Optimal"], errorMsg: null });
      expect(phases).toEqual(["loading", "running"]);

      const pTimeout = runWashiSnippetInWorker("while(true){}", { timeoutMs: 500 });
      await vi.advanceTimersByTimeAsync(500);
      await expect(pTimeout).resolves.toMatchObject({
        errorMsg: expect.stringMatching(/timed out/i),
      });
      expect(w1.terminated).toBe(true);
    });
  });
});
