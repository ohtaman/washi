import { describe, it, expect, beforeAll, afterEach, vi } from "vitest";
import {
  Model,
  LinExpr,
  sum,
  maximize,
  minimize,
  and,
  or,
  not,
  implies,
  getSolver,
} from "../src/index.js";
import { Z3Solver, registerZ3Solver, killZ3Threads } from "../src/modeler/solvers/z3.js";
import * as z3Loader from "../src/modeler/solvers/z3/loader.js";

describe("Z3Solver (SMT & SAT & MIP)", () => {
  beforeAll(async () => {
    registerZ3Solver();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    registerZ3Solver();
  });

  it("has correct capabilities for SMT, SAT, and MIP", () => {
    const solver = new Z3Solver();
    expect(solver.name).toBe("z3");
    expect(solver.capabilities.supportsSMT).toBe(true);
    expect(solver.capabilities.supportsUnsatCore).toBe(true);
    expect(solver.capabilities.supportsMIP).toBe(true);
  });

  it("solves pure SAT / propositional logic problems via check()", async () => {
    const m = new Model("LogicPuzzle");
    const isAdult = m.bool("isAdult");
    const hasLicense = m.bool("hasLicense");
    const canDrive = m.bool("canDrive");

    // canDrive => (isAdult AND hasLicense)
    m.constraint(canDrive.implies(isAdult.and(hasLicense)), "license_rule");
    // canDrive is true
    m.constraint(canDrive, "must_drive");

    const result = await m.check({ solver: "z3" });

    expect(result.status).toBe("Sat");
    expect(m.values.get("canDrive")).toBe(true);
    expect(m.values.get("isAdult")).toBe(true);
    expect(m.values.get("hasLicense")).toBe(true);
  });

  it("solves mixed arithmetic and logical constraints (SMT)", async () => {
    const m = new Model("MixedSMT");
    const x = m.integer("x", { lb: 0 });
    const y = m.integer("y", { lb: 0 });
    const isHoliday = m.bool("isHoliday");

    // (x + y >= 10) OR isHoliday
    m.constraint(sum([x, y]).ge(10).or(isHoliday), "c1");
    // isHoliday => (x <= 2)
    m.constraint(isHoliday.implies(x.le(2)), "c2");
    // Not(isHoliday)
    m.constraint(not(isHoliday), "c3");

    const result = await m.check({ solver: "z3" });

    expect(result.status).toBe("Sat");
    expect(m.values.get("isHoliday")).toBe(false);
    const xVal = m.values.get("x") as number;
    const yVal = m.values.get("y") as number;
    expect(xVal + yVal).toBeGreaterThanOrEqual(10);
  });

  it("identifies conflicting constraints with unsatCore", async () => {
    const m = new Model("ConflictingConstraints");
    const x = m.continuous("x", { lb: 0 });
    const y = m.continuous("y", { lb: 0 });

    // Conflicting constraints
    m.constraint(x.ge(10), "x_must_be_large");
    m.constraint(x.le(5), "x_must_be_small");
    // Harmless constraint
    m.constraint(y.ge(0), "y_positive");

    const result = await m.check({ solver: "z3" });

    expect(result.status).toBe("Unsat");
    expect(result.unsatCore).toBeDefined();
    expect(result.unsatCore).toContain("x_must_be_large");
    expect(result.unsatCore).toContain("x_must_be_small");
    expect(result.unsatCore).not.toContain("y_positive");
    expect(m.unsatCore).toEqual(result.unsatCore);
  });

  it("solves MIP optimization problems with objective function", async () => {
    const m = new Model("MIP_Production");
    const x = m.integer("x", { lb: 0, ub: 8 });
    const y = m.integer("y", { lb: 0, ub: 6 });

    // x + y <= 10
    m.constraint(sum([x, y]).le(10), "resource");
    // Maximize 3x + 5y -> at x=4, y=6 => 12 + 30 = 42
    m.objective(maximize(sum([x.mul(3), y.mul(5)])));

    const status = await m.solve({ solver: "z3" });

    expect(status).toBe("Optimal");
    expect(m.objectiveValue).toBe(42);
    expect(m.values.get("x")).toBe(4);
    expect(m.values.get("y")).toBe(6);
  });

  it("enables hybrid pipeline: Z3 check() validation before HiGHS solve()", async () => {
    const m = new Model("HybridPipeline");
    const x = m.integer("x", { lb: 0, ub: 10 });
    const y = m.integer("y", { lb: 0, ub: 10 });

    m.constraint(sum([x, y]).ge(5), "min_total");
    m.objective(maximize(sum([x.mul(10), y.mul(20)])));

    // Phase 1: Check feasibility & validate constraints using Z3
    const checkRes = await m.check({ solver: "z3" });
    expect(checkRes.status).toBe("Sat");

    // Phase 2: Solve large MIP optimization using HiGHS
    const optStatus = await m.solve({ solver: "highs" });
    expect(optStatus).toBe("Optimal");
    expect(m.objectiveValue).toBe(300); // x=10, y=10 => 100 + 200 = 300
    expect(m.values.get("x")).toBe(10);
    expect(m.values.get("y")).toBe(10);
  });

  it("halts hybrid pipeline when policy check() is Unsat (verifying status === 'Sat')", async () => {
    const policy = new Model({ solver: "z3" });
    const budgetTierHigh = policy.bool("budgetTierHigh");
    policy.constraint(budgetTierHigh, "budget_must_be_high");
    policy.constraint(budgetTierHigh.not(), "budget_must_be_low");

    const policyCheck = await policy.check();
    // SolverCheckResult is an object and truthy, so checking Boolean(policyCheck) would be a bug (Issue #28)
    expect(Boolean(policyCheck)).toBe(true);
    expect(policyCheck.status).toBe("Unsat");

    let mipExecuted = false;
    // Only proceed to HiGHS when explicitly Sat
    if (policyCheck.status === "Sat") {
      const mip = new Model("ShouldNotRun");
      const x = mip.continuous("x", { lb: 0 });
      mip.constraint(x.ge(10));
      await mip.solve({ solver: "highs" });
      mipExecuted = true;
    }

    expect(mipExecuted).toBe(false);
  });

  it("correctly reports Unsat when an Integer variable is constrained to a non-integer value (x == 0.5)", async () => {
    const m = new Model("IntegerHalf");
    const x = m.integer("integer_x", {
      lb: 0,
      ub: 1,
    });
    m.constraint(x.eq(0.5), "half_integer");

    const result = await m.check({ solver: "z3" });
    expect(result.status).toBe("Unsat");
    expect(result.values).toEqual({});
    expect(result.unsatCore).toContain("half_integer");
  });

  it("handles mixed Integer and Continuous arithmetic regardless of term order and non-integer coefficients", async () => {
    // 1. Integer x + Continuous y <= 1 (Int first, then Real)
    const m1 = new Model("MixedIntFirst");
    const x1 = m1.integer("x", { lb: 0, ub: 1 });
    const y1 = m1.continuous("y", { lb: 0, ub: 1 });
    m1.constraint(x1.add(y1).le(1), "int_plus_real");
    const res1 = await m1.check({ solver: "z3" });
    expect(res1.status).toBe("Sat");

    // 2. Continuous y + Integer x <= 1 (Real first, then Int)
    const m2 = new Model("MixedRealFirst");
    const x2 = m2.integer("x", { lb: 0, ub: 1 });
    const y2 = m2.continuous("y", { lb: 0, ub: 1 });
    m2.constraint(y2.add(x2).le(1), "real_plus_int");
    const res2 = await m2.check({ solver: "z3" });
    expect(res2.status).toBe("Sat");

    // 3. Non-integer coefficient on Integer variable: 0.5 * x == 0.5 -> x = 1 (Sat)
    const m3 = new Model("FractionalCoeffOnInt");
    const x3 = m3.integer("x", { lb: 0, ub: 1 });
    m3.constraint(x3.mul(0.5).eq(0.5), "half_coeff");
    const res3 = await m3.check({ solver: "z3" });
    expect(res3.status).toBe("Sat");
    expect(res3.values.x).toBe(1);
  });

  it("throws an explicit error instead of falling back when Z3 fails to load or in a mocked browser without Z3", async () => {
    const { vi } = await import("vitest");
    const { resetZ3LoaderCache } = await import("../src/modeler/solvers/z3.js");

    vi.doMock("z3-solver", () => ({
      init: vi.fn().mockRejectedValue(new Error("z3-solver unavailable")),
    }));
    resetZ3LoaderCache();

    try {
      const m = new Model("MissingZ3");
      const x = m.integer("integer_x", { lb: 0, ub: 1 });
      m.constraint(x.eq(0.5), "half_integer");

      await expect(m.check({ solver: "z3" })).rejects.toThrow(/Failed to load z3-solver/);
    } finally {
      vi.doUnmock("z3-solver");
      resetZ3LoaderCache();
    }
  });

  it("releases internal locks and recovers on subsequent check() after worker error", async () => {
    const { loadZ3, notifyZ3WorkerError, killZ3Threads } = await import("../src/modeler/solvers/z3.js");
    await loadZ3();

    const m1 = new Model("ErrorModel");
    const a1 = m1.bool("a1");
    m1.constraint(a1);

    const checkPromise1 = m1.check({ solver: "z3" });
    // Let solver begin execution before worker error occurs
    await new Promise((r) => setTimeout(r, 1));
    notifyZ3WorkerError(new Error("Simulated worker error during check"));

    await expect(checkPromise1).rejects.toThrow(/Simulated worker error/);

    // Verify recovery: subsequent check() must not deadlock on asyncMutex and must solve correctly
    const m2 = new Model("RecoveryModel");
    const a2 = m2.bool("a2");
    m2.constraint(a2);

    const res2 = await m2.check({ solver: "z3" });
    expect(res2.status).toBe("Sat");
    expect(res2.values.a2).toBe(true);

    await killZ3Threads();
  });

  it("cleans up tracking and avoids unhandledRejection on synchronous failure and killZ3Threads", async () => {
    const { loadZ3, killZ3Threads } = await import("../src/modeler/solvers/z3.js");
    const instance = await loadZ3();

    const unhandled: any[] = [];
    const listener = (reason: any) => unhandled.push(reason);
    process.on("unhandledRejection", listener);

    try {
      // Force em.async_call to throw synchronously
      instance.em.async_call = () => {
        throw new Error("Synchronous worker init exception");
      };

      const m = new Model("SyncFailModel");
      const a = m.bool("a");
      m.constraint(a);

      await expect(m.check({ solver: "z3" })).rejects.toThrow(/Synchronous worker init exception/);

      // Subsequent killZ3Threads should complete cleanly without unhandledRejection
      await killZ3Threads();
      expect(unhandled).toHaveLength(0);

      // Verify recovery: a fresh model solves after sync failure
      const mRecover = new Model("SyncRecoverModel");
      const b = mRecover.bool("b");
      mRecover.constraint(b);
      const res = await mRecover.check({ solver: "z3" });
      expect(res.status).toBe("Sat");
      expect(res.values.b).toBe(true);

      await killZ3Threads();
    } finally {
      process.off("unhandledRejection", listener);
    }
  });

  it("clears BoolVar and Var values when re-running check() transitioning from Sat to Unsat", async () => {
    const m = new Model({ solver: "z3" });
    const b = m.bool("b");
    const x = m.integer("x", { lb: 0, ub: 10 });
    m.constraint(b);
    m.constraint(x.ge(5));

    const res1 = await m.check();
    expect(res1.status).toBe("Sat");
    expect(b.value).toBe(true);
    expect(x.value).toBe(5);
    expect(m.values.get("b")).toBe(true);
    expect(m.values.get("x")).toBe(5);

    // Add contradicting constraint to make model Unsat
    m.constraint(b.not());
    const res2 = await m.check();
    expect(res2.status).toBe("Unsat");
    expect(b.value).toBe(null);
    expect(x.value).toBe(null);
    expect(m.values.size).toBe(0);

    await killZ3Threads();
  });

  it("clears BoolVar and Var values when re-running solve() transitioning from Optimal to Infeasible", async () => {
    const m = new Model({ solver: "z3" });
    const b = m.bool("b");
    const x = m.integer("x", { lb: 0, ub: 10 });
    m.constraint(b);
    m.constraint(x.ge(5));
    m.objective(maximize(x));

    const status1 = await m.solve();
    expect(status1).toBe("Optimal");
    expect(b.value).toBe(true);
    expect(x.value).toBe(10);
    expect(m.values.get("b")).toBe(1);
    expect(m.values.get("x")).toBe(10);

    // Add contradicting constraint to make model Infeasible
    m.constraint(b.not());
    const status2 = await m.solve();
    expect(status2).toBe("Infeasible");
    expect(b.value).toBe(null);
    expect(x.value).toBe(null);
    expect(m.values.size).toBe(0);

    await killZ3Threads();
  });

  it("reports positive finite runTime excluding WASM load on both check() and solve()", async () => {
    const mCheck = new Model({ solver: "z3" });
    const a = mCheck.bool("a");
    mCheck.constraint(a);
    const checkRes = await mCheck.check();
    expect(checkRes.status).toBe("Sat");
    expect(typeof checkRes.runTime).toBe("number");
    expect(checkRes.runTime).toBeGreaterThan(0);
    expect(mCheck.runTime).toBe(checkRes.runTime);

    const mSolve = new Model({ solver: "z3" });
    const x = mSolve.integer("x", { lb: 0, ub: 5 });
    mSolve.objective(maximize(x));
    const status = await mSolve.solve();
    expect(status).toBe("Optimal");
    expect(mSolve.runTime).toBeGreaterThan(0);

    await killZ3Threads();
  });

  it("preserves constructor options in registerSolver('z3') and handles unconstrained variables via model completion", async () => {
    const solver = getSolver("z3", { z3JsUrl: "https://example.test/z3-built.js" }) as Z3Solver;
    expect(solver.options).toEqual({ z3JsUrl: "https://example.test/z3-built.js" });

    const mFree = new Model("Z3Unconstrained");
    const freeX = mFree.continuous("freeX");
    const freeB = mFree.bool("freeB");
    const boundedY = mFree.integer("boundedY", { lb: 0, ub: 5 });
    mFree.objective(maximize(boundedY));

    const checkRes = await mFree.check("z3");
    expect(checkRes.status).toBe("Sat");
    expect(typeof checkRes.values.freeX).toBe("number");
    expect(Number.isFinite(checkRes.values.freeX as number)).toBe(true);
    expect(typeof checkRes.values.freeB).toBe("boolean");

    const solveStatus = await mFree.solve("z3");
    expect(solveStatus).toBe("Optimal");
    expect(freeX.value).not.toBeNull();
    expect(boundedY.value).toBe(5);

    await killZ3Threads();
  });

  it("rejects unsupported SolveOptions in both check() and solve() with clear errors naming Z3", async () => {
    const m = new Model("Z3OptionValidation");
    const x = m.integer("x", { lb: 0, ub: 5 });
    m.constraint(x.ge(1), "lb");
    m.objective(minimize(x));

    const unsupportedCases: Array<[Record<string, unknown>, RegExp]> = [
      [{ relax: true }, /z3.*relax/i],
      [{ timeLimit: 5 }, /z3.*timeLimit/i],
      [{ presolve: "on" }, /z3.*presolve/i],
      [{ relativeGap: 0.01 }, /z3.*relativeGap/i],
      [{ absoluteGap: 1 }, /z3.*absoluteGap/i],
      [{ threads: 2 }, /z3.*threads/i],
      [{ verbose: true }, /z3.*verbose/i],
      [{ outputFlag: true }, /z3.*outputFlag/i],
      [{ useWorker: true }, /z3.*useWorker/i],
      [{ unknownZ3Flag: 123 }, /z3.*unknownZ3Flag/i],
    ];

    for (const [opts, pattern] of unsupportedCases) {
      await expect(m.check("z3", opts as any)).rejects.toThrow(pattern);
      await expect(m.solve("z3", opts as any)).rejects.toThrow(pattern);
    }
    await expect(m.relax("z3")).rejects.toThrow(/z3.*relax/i);
  });

  it("rejects invalid sense via normalizeSense and throws on non-finite constants or RHS", async () => {
    const z3 = new Z3Solver();
    const m = new Model("Z3BadInputs");
    const x = m.integer("x", { lb: 0, ub: 5 });

    await expect(
      z3.solve({
        name: "InvalidSense",
        sense: "bogus" as any,
        objective: x.mul(1),
        constraints: [],
        variables: [x],
      })
    ).rejects.toThrow(/Invalid optimization sense/);

    await expect(
      z3.solve({
        name: "NaNConst",
        sense: "Minimize",
        objective: new LinExpr(new Map([[x, 1]]), Number.NaN),
        constraints: [],
        variables: [x],
      })
    ).rejects.toThrow(/non-finite/i);

    await expect(
      z3.check({
        name: "NaNRhs",
        variables: [x],
        constraints: [{ name: "bad_rhs", lhs: x.mul(1), sense: "<=", rhs: Number.POSITIVE_INFINITY } as any],
      })
    ).rejects.toThrow(/non-finite/i);
  });

  it("throws instead of misreporting Optimal when Optimize bound inspection throws or is missing, and throws on missing AST values", async () => {
    const z3 = new Z3Solver();
    const m = new Model("Z3BrokenOptimize");
    const x = m.continuous("x", { lb: 0 });
    m.objective(maximize(x));

    const makeMockAst = () => {
      const node: any = {
        ge: () => node,
        le: () => node,
        eq: () => node,
        add: () => node,
        sub: () => node,
        mul: () => node,
      };
      return node;
    };

    const makeMockContext = (opts: { getUpper?: any; evalReturn?: any }) =>
      class MockContext {
        Real = {
          const: () => makeMockAst(),
          val: () => makeMockAst(),
        };
        Int = {
          const: () => makeMockAst(),
          val: () => makeMockAst(),
        };
        Bool = {
          const: () => makeMockAst(),
          val: () => makeMockAst(),
        };
        isInt = () => false;
        ToReal = (a: any) => a;
        Optimize = class {
          add() {}
          maximize() {
            return {};
          }
          minimize() {
            return {};
          }
          async check() {
            return { toString: () => "sat" };
          }
          model() {
            return {
              eval: () =>
                opts.evalReturn !== undefined
                  ? opts.evalReturn
                  : { asNumber: () => 5, toString: () => "5" },
            };
          }
          getUpper = opts.getUpper;
          getLower = () => ({ toString: () => "0" });
        };
      };

    // 1. Missing getUpper must throw instead of reporting Optimal
    vi.spyOn(z3Loader, "loadZ3").mockResolvedValueOnce({
      Context: makeMockContext({ getUpper: undefined }),
    });
    await expect(
      z3.solve({
        name: m.name,
        sense: "Maximize",
        objective: m.objective(),
        constraints: [],
        variables: [x],
      })
    ).rejects.toThrow(/getUpper/i);

    // 2. Throwing getUpper must propagate instead of being swallowed
    vi.spyOn(z3Loader, "loadZ3").mockResolvedValueOnce({
      Context: makeMockContext({
        getUpper: () => {
          throw new Error("bound inspection failed");
        },
      }),
    });
    await expect(
      z3.solve({
        name: m.name,
        sense: "Maximize",
        objective: m.objective(),
        constraints: [],
        variables: [x],
      })
    ).rejects.toThrow("bound inspection failed");

    // 3. Missing AST value in model.eval must throw instead of coercing to 0
    vi.spyOn(z3Loader, "loadZ3").mockResolvedValueOnce({
      Context: makeMockContext({
        getUpper: () => ({ toString: () => "5" }),
        evalReturn: null,
      }),
    });
    await expect(
      z3.solve({
        name: m.name,
        sense: "Maximize",
        objective: m.objective(),
        constraints: [],
        variables: [x],
      })
    ).rejects.toThrow(/missing|AST/i);

    // 4. Non-numeric AST string in model.eval must throw instead of coercing to 0
    vi.spyOn(z3Loader, "loadZ3").mockResolvedValueOnce({
      Context: makeMockContext({
        getUpper: () => ({ toString: () => "5" }),
        evalReturn: { toString: () => "unassigned_symbol" },
      }),
    });
    await expect(
      z3.solve({
        name: m.name,
        sense: "Maximize",
        objective: m.objective(),
        constraints: [],
        variables: [x],
      })
    ).rejects.toThrow(/non-numeric|invalid|AST/i);
  });

  it("configures Z3 default options via registerZ3Solver(), merges per-call overrides without clobbering, and resets cache only when asset URLs change", async () => {
    expect(() => registerZ3Solver({ z3JsUrl: "" })).toThrow(/z3JsUrl/);
    expect(() => registerZ3Solver({ useWorker: true } as any)).toThrow(/useWorker/);

    const defaultJs = "https://cdn.example/v1/z3-built.js";
    const defaultWasm = "https://cdn.example/v1/z3-built.wasm";
    registerZ3Solver({ z3JsUrl: defaultJs, z3WasmUrl: defaultWasm });

    const solverDefault = getSolver("z3") as Z3Solver;
    expect(solverDefault.options).toEqual({
      z3JsUrl: defaultJs,
      z3WasmUrl: defaultWasm,
    });

    const ac = new AbortController();
    const solverWithSignalAndUndefined = getSolver("z3", {
      signal: ac.signal,
      z3JsUrl: undefined,
    }) as Z3Solver;
    expect(solverWithSignalAndUndefined.options).toEqual({
      z3JsUrl: defaultJs,
      z3WasmUrl: defaultWasm,
      signal: ac.signal,
    });

    const overrideJs = "https://cdn.example/override/z3-built.js";
    const solverWithOverride = getSolver("z3", { z3JsUrl: overrideJs }) as Z3Solver;
    expect(solverWithOverride.options).toEqual({
      z3JsUrl: overrideJs,
      z3WasmUrl: defaultWasm,
    });

    // Per-call check()/solve() overrides preserve unspecified registered defaults
    const capturedCheckOpts: unknown[] = [];
    const loadSpy = vi.spyOn(z3Loader, "loadZ3").mockImplementation(async (opts) => {
      capturedCheckOpts.push(opts);
      throw new Error("stop-after-loadZ3");
    });

    const m = new Model("Z3DefaultsMerge");
    const a = m.bool("a");
    const x = m.integer("x", { lb: 0, ub: 5 });
    m.constraint(a, "a_true");
    m.objective(maximize(x));

    await expect(m.check("z3", { z3JsUrl: overrideJs })).rejects.toThrow("stop-after-loadZ3");
    await expect(m.solve("z3", { z3JsUrl: overrideJs, z3WasmUrl: undefined })).rejects.toThrow(
      "stop-after-loadZ3"
    );
    expect(capturedCheckOpts[0]).toMatchObject({
      z3JsUrl: overrideJs,
      z3WasmUrl: defaultWasm,
    });
    expect(capturedCheckOpts[1]).toMatchObject({
      z3JsUrl: overrideJs,
      z3WasmUrl: defaultWasm,
    });
    loadSpy.mockRestore();

    // Idempotent when re-registered with identical URLs; resets cache when URLs change
    const resetSpy = vi.spyOn(z3Loader, "resetZ3LoaderCache");
    registerZ3Solver({ z3JsUrl: defaultJs, z3WasmUrl: defaultWasm });
    expect(resetSpy).not.toHaveBeenCalled();

    registerZ3Solver({
      z3JsUrl: "https://cdn.example/v2/z3-built.js",
      z3WasmUrl: defaultWasm,
    });
    expect(resetSpy).toHaveBeenCalledTimes(1);

    // Explicitly passing zero options clears defaults and resets cache
    registerZ3Solver();
    expect(resetSpy).toHaveBeenCalledTimes(2);
    expect((getSolver("z3") as Z3Solver).options).toEqual({});
  });
});


