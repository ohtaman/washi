import fs from "node:fs";
import path from "node:path";
import { describe, it, expect } from "vitest";
import {
  Model,
  LinExpr,
  QuadExpr,
  expr,
  abs,
  max,
  min,
  at,
  minimize,
  maximize,
  type SolveProgressEvent,
} from "../src/index.js";
import { isProvablyIntegerExpr } from "../src/modeler/model.js";
import "../src/modeler/solvers/glpk.js";
import "../src/modeler/solvers/pumpkin.js";
import { PROBLEMS } from "../examples/web-demo/exercises/src/problems/registry.js";
import { runWashiExerciseCode } from "../examples/web-demo/exercises/src/runner/washi-runner.js";

describe("Provably-integer objectiveValue normalization (Issue #408)", () => {
  describe("isProvablyIntegerExpr", () => {
    it("returns true for pure Integer/Binary LinExpr, empty LinExpr, and -0 constant", () => {
      const m = new Model("IntLin");
      const x = m.integer("x", { lb: 0, ub: 10 });
      const b = m.binary("b");

      expect(isProvablyIntegerExpr(new LinExpr())).toBe(true);
      expect(isProvablyIntegerExpr(new LinExpr(new Map([[x, 3], [b, -2]]), -0))).toBe(true);
      expect(isProvablyIntegerExpr(expr`4 * ${x} - 5 * ${b} + 7`)).toBe(true);
    });

    it("returns true for pure Integer/Binary QuadExpr", () => {
      const m = new Model("IntQuad");
      const x = m.integer("x", { lb: 0, ub: 10 });
      const b = m.binary("b");

      expect(isProvablyIntegerExpr(expr`${x}^2 + 2 * ${x} * ${b} - 3 * ${b} + 1`)).toBe(true);
    });

    it("returns true for recursive integer nonlinear atoms (abs, max, min, at)", () => {
      const m = new Model("IntNL");
      const x = m.integer("x", { lb: -5, ub: 5 });
      const y = m.integer("y", { lb: 0, ub: 5 });
      const idx = m.integer("idx", { lb: 0, ub: 1 });

      const e = expr`2 * ${abs(expr`${x} - ${y}`)} + ${max(x, expr`${y} + 1`)} - ${min(expr`${x} + 2`, 4)} + ${at([x, y], idx)}`;
      expect(isProvablyIntegerExpr(e)).toBe(true);
    });

    it("skips zero-coefficient Continuous or fractional terms", () => {
      const m = new Model("ZeroCoeffSkip");
      const x = m.integer("x", { lb: 0, ub: 10 });
      const c = m.continuous("c", { lb: 0, ub: 10 });

      const e = new LinExpr(
        new Map([
          [x, 2],
          [c, 0],
        ]),
        3,
        [{ atom: { kind: "abs", arg: expr`${c}` }, coeff: 0 }]
      );
      expect(isProvablyIntegerExpr(e)).toBe(true);

      const q = new QuadExpr(
        new Map([
          [x, 1],
          [c, 0],
        ]),
        new Map([["c:x", { var1: c, var2: x, coeff: 0 }]]),
        0
      );
      expect(isProvablyIntegerExpr(q)).toBe(true);
    });

    it("returns false for Continuous terms, non-integer constants/coeffs, NaN/Infinity, or non-integer atoms", () => {
      const m = new Model("NonInt");
      const x = m.integer("x", { lb: 0, ub: 10 });
      const y = m.integer("y", { lb: 0, ub: 10 });
      const c = m.continuous("c", { lb: 0, ub: 10 });
      const idx = m.integer("idx", { lb: 0, ub: 1 });

      expect(isProvablyIntegerExpr(expr`${x} + ${c}`)).toBe(false);
      expect(isProvablyIntegerExpr(expr`${x} + 0.5`)).toBe(false);
      expect(isProvablyIntegerExpr(new LinExpr(new Map([[x, 1]]), Number.NaN))).toBe(false);
      expect(isProvablyIntegerExpr(new LinExpr(new Map([[x, 1]]), Number.POSITIVE_INFINITY))).toBe(false);
      expect(isProvablyIntegerExpr(expr`0.5 * ${x}`)).toBe(false);
      expect(isProvablyIntegerExpr(expr`${x}^2 + 0.5 * ${x} * ${y}`)).toBe(false);
      expect(isProvablyIntegerExpr(expr`${x} * ${c}`)).toBe(false);
      expect(isProvablyIntegerExpr(expr`0.5 * ${abs(x)}`)).toBe(false);
      expect(isProvablyIntegerExpr(expr`${abs(c)}`)).toBe(false);
      expect(isProvablyIntegerExpr(expr`${max(x, c)}`)).toBe(false);
      expect(isProvablyIntegerExpr(expr`${min(x, 0.5)}`)).toBe(false);
      expect(isProvablyIntegerExpr(expr`${at([x, c], idx)}`)).toBe(false);
    });
  });

  describe("Model.solve() normalization", () => {
    it("normalizes solver float noise and -0 to exact integers on provably-integer linear objectives", async () => {
      const m = new Model("IntSolve");
      const x = m.integer("x", { lb: -10, ub: 10 });
      const b = m.binary("b");
      const objExpr = expr`3 * ${x} + 2 * ${b}`;
      m.objective(minimize(objExpr));

      const mockWith = (objectiveValue: number, xVal: number, bVal: number) => ({
        name: "NoisyIntSolver",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue,
            values: { x: xVal, b: bVal },
          };
        },
      });

      await m.solve(mockWith(7.999999999999999, 2, 1));
      expect(m.objectiveValue).toBe(8);
      expect(m.solution?.objectiveValue).toBe(8);
      expect(m.objectiveValue).toBe(objExpr.value);

      await m.solve(mockWith(8.000000000000002, 2, 1));
      expect(m.objectiveValue).toBe(8);

      await m.solve(mockWith(-0, 0, 0));
      expect(m.objectiveValue).toBe(0);
      expect(Object.is(m.objectiveValue, 0)).toBe(true);
      expect(Object.is(m.solution?.objectiveValue, 0)).toBe(true);

      await m.solve(mockWith(-1e-12, 0, 0));
      expect(m.objectiveValue).toBe(0);
      expect(Object.is(m.objectiveValue, 0)).toBe(true);

      await m.solve(mockWith(-5.0000001, -1, -1));
      expect(m.objectiveValue).toBe(-5);
    });

    it("normalizes provably-integer QuadExpr and nonlinear objectives", async () => {
      const mq = new Model("IntQuadSolve");
      const xq = mq.integer("x", { lb: 0, ub: 10 });
      const bq = mq.binary("b");
      mq.objective(minimize(expr`${xq}^2 + 2 * ${bq}`));
      await mq.solve({
        name: "NoisyQuadSolver",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 11.000000000000002,
            values: { x: 3, b: 1 },
          };
        },
      });
      expect(mq.objectiveValue).toBe(11);
      expect(mq.solution?.objectiveValue).toBe(11);

      const mnl = new Model("IntNLSolve");
      const xnl = mnl.integer("x", { lb: 0, ub: 10 });
      const ynl = mnl.integer("y", { lb: 0, ub: 10 });
      mnl.objective(minimize(expr`${max(xnl, ynl)} + ${abs(expr`${xnl} - ${ynl}`)}`));
      await mnl.solve({
        name: "NoisyNLSolver",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 5.999999999999999,
            values: { x: 4, y: 2 },
          };
        },
      });
      expect(mnl.objectiveValue).toBe(6);
    });

    it("normalizes across real HiGHS, Pumpkin, and GLPK solvers including -0 and exact integer objectives", async () => {
      for (const solverName of ["highs", "pumpkin", "glpk"] as const) {
        const m = new Model(`RealCoin_${solverName}`);
        const c1 = m.integer("c1", { lb: 0, ub: 20 });
        const c5 = m.integer("c5", { lb: 0, ub: 20 });
        m.objective(minimize(expr`${c1} + ${c5}`));
        m.constraint(expr`${c1} + 5 * ${c5} == 13`);

        const status = await m.solve(solverName);
        expect(status).toBe("Optimal");
        expect(m.objectiveValue).toBe(5);
        expect(Number.isInteger(m.objectiveValue)).toBe(true);
        expect(Object.is(m.objectiveValue, -0)).toBe(false);

        const mZero = new Model(`RealZero_${solverName}`);
        const z = mZero.binary("z");
        mZero.objective(maximize(expr`-1 * ${z}`));
        mZero.constraint(expr`${z} >= 0`);
        await mZero.solve(solverName);
        expect(mZero.objectiveValue).toBe(0);
        expect(Object.is(mZero.objectiveValue, 0)).toBe(true);
      }
    });

    it("never rounds when relax is true, objective has Continuous vars or fractional coeffs/constants, difference exceeds 1e-5, outside safe integer range, or non-primal", async () => {
      // 1. m.relax()
      const mRelax = new Model("Relax");
      const xr = mRelax.integer("x", { lb: 0, ub: 10 });
      mRelax.objective(minimize(expr`${xr}`));
      await mRelax.relax({
        name: "RelaxMock",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 7.9999998,
            values: { x: 7.9999998 },
          };
        },
      });
      expect(mRelax.objectiveValue).toBe(7.9999998);

      // 2. Solver-instance { options: { relax: true } }
      await mRelax.solve({
        name: "InstanceRelaxMock",
        options: { relax: true },
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 7.9999998,
            values: { x: 7.9999998 },
          };
        },
      });
      expect(mRelax.objectiveValue).toBe(7.9999998);

      // 3. Continuous variable in objective
      const mCont = new Model("Cont");
      const xi = mCont.integer("x", { lb: 0, ub: 10 });
      const c = mCont.continuous("c", { lb: 0, ub: 10 });
      mCont.objective(minimize(expr`${xi} + ${c}`));
      await mCont.solve({
        name: "ContMock",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 7.999999999999999,
            values: { x: 3, c: 4.999999999999999 },
          };
        },
      });
      expect(mCont.objectiveValue).toBe(7.999999999999999);

      // 4. Fractional coefficient or constant
      const mFrac = new Model("Frac");
      const xf = mFrac.integer("x", { lb: 0, ub: 10 });
      mFrac.objective(minimize(expr`0.5 * ${xf} + 0.5`));
      await mFrac.solve({
        name: "FracMock",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 7.999999999999999,
            values: { x: 15 },
          };
        },
      });
      expect(mFrac.objectiveValue).toBe(7.999999999999999);

      // 5. Beyond 1e-5 tolerance
      const mTol = new Model("Tol");
      const xt = mTol.integer("x", { lb: 0, ub: 10 });
      mTol.objective(minimize(expr`${xt}`));
      await mTol.solve({
        name: "TolMock",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 7.99998,
            values: { x: 8 },
          };
        },
      });
      expect(mTol.objectiveValue).toBe(7.99998);

      // 6. Beyond Number.MAX_SAFE_INTEGER
      const mBig = new Model("Big");
      const xb = mBig.integer("x", { lb: 0 });
      mBig.objective(minimize(expr`${xb}`));
      const unsafeVal = Number.MAX_SAFE_INTEGER + 2; // 9007199254740993 rounds/loses parity in IEEE-754
      await mBig.solve({
        name: "BigMock",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 1e20,
            values: { x: 1e20 },
          };
        },
      });
      expect(Number.isSafeInteger(mBig.objectiveValue)).toBe(false);
      expect(mBig.objectiveValue).toBe(1e20);

      await mBig.solve({
        name: "BigMock2",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: unsafeVal,
            values: { x: unsafeVal },
          };
        },
      });
      expect(mBig.objectiveValue).toBe(unsafeVal);

      // 7. Non-primal status
      await mTol.solve({
        name: "InfeasMock",
        async solve() {
          return {
            status: "Infeasible" as const,
            hasPrimalSolution: false,
            objectiveValue: null,
            values: {},
          };
        },
      });
      expect(mTol.objectiveValue).toBeNull();
    });
  });

  describe("Gap & bound consistency", () => {
    it("normalizes Optimal noisy objectiveValue and matching objectiveBound without stale non-zero gaps", async () => {
      const m = new Model("GapOpt");
      const x = m.integer("x", { lb: 0, ub: 20 });
      m.objective(minimize(expr`${x}`));

      // Case 1: Optimal both noisy 7.999999999999999
      await m.solve({
        name: "GapOptMock1",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 7.999999999999999,
            objectiveBound: 7.999999999999999,
            absoluteGap: 0,
            relativeGap: 0,
            values: { x: 8 },
          };
        },
      });
      expect(m.objectiveValue).toBe(8);
      expect(m.objectiveBound).toBe(8);
      expect(m.absoluteGap).toBe(0);
      expect(m.relativeGap).toBe(0);

      // Case 2: Optimal -0 for both objectiveValue and objectiveBound -> +0
      await m.solve({
        name: "GapOptNegZero",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: -0,
            objectiveBound: -0,
            absoluteGap: 0,
            relativeGap: 0,
            values: { x: 0 },
          };
        },
      });
      expect(Object.is(m.objectiveValue, 0)).toBe(true);
      expect(Object.is(m.objectiveBound, 0)).toBe(true);
      expect(m.absoluteGap).toBe(0);
      expect(m.relativeGap).toBe(0);

      // Case 3: Optimal noisy objectiveValue with exact bound 8 and tiny solver gaps
      await m.solve({
        name: "GapOptMock2",
        async solve() {
          return {
            status: "Optimal" as const,
            hasPrimalSolution: true,
            objectiveValue: 7.999999999999999,
            objectiveBound: 8,
            absoluteGap: 1e-15,
            relativeGap: 1.25e-16,
            values: { x: 8 },
          };
        },
      });
      expect(m.objectiveValue).toBe(8);
      expect(m.objectiveBound).toBe(8);
      expect(m.absoluteGap).toBe(0);
      expect(m.relativeGap).toBe(0);
    });

    it("preserves non-Optimal Feasible dual bound and recomputes absoluteGap and relativeGap consistently", async () => {
      const m = new Model("GapFeasible");
      const x = m.integer("x", { lb: 0, ub: 20 });
      m.objective(minimize(expr`${x}`));

      // Feasible with fractional bound 6.5 -> bound preserved, gaps updated for normalized obj=8
      await m.solve({
        name: "FeasMock1",
        async solve() {
          return {
            status: "Feasible" as const,
            hasPrimalSolution: true,
            objectiveValue: 7.9999999,
            objectiveBound: 6.5,
            absoluteGap: 1.4999999,
            relativeGap: 1.4999999 / 7.9999999,
            values: { x: 8 },
          };
        },
      });
      expect(m.objectiveValue).toBe(8);
      expect(m.objectiveBound).toBe(6.5);
      expect(m.absoluteGap).toBe(1.5);
      expect(m.relativeGap).toBe(1.5 / 8);

      // Feasible with noisy bound 7.9999999 -> must NOT silently round unproved Feasible bound
      await m.solve({
        name: "FeasMock2",
        async solve() {
          return {
            status: "Feasible" as const,
            hasPrimalSolution: true,
            objectiveValue: 7.9999999,
            objectiveBound: 7.9999999,
            absoluteGap: 0,
            relativeGap: 0,
            values: { x: 8 },
          };
        },
      });
      expect(m.objectiveValue).toBe(8);
      expect(m.objectiveBound).toBe(7.9999999);
      expect(m.absoluteGap).toBeCloseTo(Math.abs(8 - 7.9999999), 12);

      // Zero-normalized objectiveValue avoids Infinity relativeGap
      await m.solve({
        name: "FeasMockZero",
        async solve() {
          return {
            status: "Feasible" as const,
            hasPrimalSolution: true,
            objectiveValue: -1e-12,
            objectiveBound: -2,
            absoluteGap: 2 - 1e-12,
            relativeGap: 1e12,
            values: { x: 0 },
          };
        },
      });
      expect(m.objectiveValue).toBe(0);
      expect(Object.is(m.objectiveValue, 0)).toBe(true);
      expect(m.objectiveBound).toBe(-2);
      expect(m.absoluteGap).toBe(2);
      expect(m.relativeGap).toBeUndefined();
      expect(m.solution?.relativeGap).toBeUndefined();
    });
  });

  describe("onProgress and check() symmetry", () => {
    it("normalizes onProgress objectiveValue without mutating caller/solver event objects", async () => {
      const m = new Model("ProgressNorm");
      const x = m.integer("x", { lb: 0, ub: 20 });
      m.objective(minimize(expr`${x}`));

      const rawEv1: SolveProgressEvent = {
        elapsedMs: 5,
        objectiveValue: 7.9999999,
        objectiveBound: 6.5,
        absoluteGap: 1.4999999,
        relativeGap: 1.4999999 / 7.9999999,
      };
      const rawEv2: SolveProgressEvent = {
        elapsedMs: 10,
        objectiveValue: -0,
        objectiveBound: 0,
        absoluteGap: 0,
        relativeGap: 0,
      };

      const received: SolveProgressEvent[] = [];
      await m.solve(
        {
          name: "ProgressMock",
          async solve(_data, options) {
            options?.onProgress?.(rawEv1);
            options?.onProgress?.(rawEv2);
            return {
              status: "Optimal" as const,
              hasPrimalSolution: true,
              objectiveValue: 0,
              values: { x: 0 },
            };
          },
        },
        {
          onProgress: (ev) => received.push(ev),
        }
      );

      expect(received).toHaveLength(2);
      expect(received[0].objectiveValue).toBe(8);
      expect(received[0].absoluteGap).toBe(1.5);
      expect(received[0].relativeGap).toBe(1.5 / 8);
      // Original solver event object is NOT mutated
      expect(rawEv1.objectiveValue).toBe(7.9999999);

      expect(Object.is(received[1].objectiveValue, 0)).toBe(true);
      expect(Object.is(rawEv2.objectiveValue, -0)).toBe(true);
    });

    it("does NOT normalize check() elastic-relaxation onProgress objectiveValue even when model objective is provably integer", async () => {
      const m = new Model("CheckNoNorm");
      const x = m.integer("x", { lb: 0, ub: 10 });
      m.objective(minimize(expr`${x}`));
      m.constraint(expr`${x} >= 1`);

      const checkEvents: SolveProgressEvent[] = [];
      await m.check(
        {
          name: "CheckProgressMock",
          async solve(_data, options) {
            // Elastic check slack sum objective near zero (continuous slack)
            options?.onProgress?.({ elapsedMs: 1, objectiveValue: 1e-7 });
            return {
              status: "Optimal" as const,
              hasPrimalSolution: true,
              objectiveValue: 0,
              values: { x: 1 },
            };
          },
        },
        {
          onProgress: (ev) => checkEvents.push(ev),
        }
      );

      expect(m.objectiveValue).toBeNull();
      expect(checkEvents).toHaveLength(1);
      expect(checkEvents[0].objectiveValue).toBe(1e-7);
    });
  });

  describe("Exercises alignment with WaSHI auto-normalization (Issue #408 Part 2)", () => {
    const EXERCISES_ROOT = path.resolve(process.cwd(), "examples/web-demo/exercises");

    it("produces exact integer outputs (no float noise, no -0) directly in representative WaSHI exercises", async () => {
      const targetIds = ["003", "031", "092", "095"];

      for (const id of targetIds) {
        const prob = PROBLEMS.find((p) => p.meta.id === id);
        expect(prob, `Missing exercise ${id}`).toBeDefined();
        const run = await runWashiExerciseCode(
          prob!.washiSolution,
          prob!.cases.map((c) => structuredClone(c.input))
        );
        expect(run.ok, `${id} failed: ${run.error}`).toBe(true);
        for (let i = 0; i < prob!.cases.length; i++) {
          const out = run.outputs[i] as Record<string, unknown>;
          const verdict = prob!.judge(prob!.cases[i].input, out, prob!.cases[i].expectedOptimal, "en");
          expect(verdict.ok, `${id} case[${i}]: ${verdict.message}`).toBe(true);
          expect(verdict.status).toBe("AC");

          // Verify every numeric value in integer-only outputs is an exact safe integer and not -0
          const checkExactInts = (val: unknown, label: string) => {
            if (typeof val === "number") {
              expect(Number.isInteger(val), `${label} should be integer, got ${val}`).toBe(true);
              expect(Object.is(val, -0), `${label} should not be -0`).toBe(false);
            } else if (Array.isArray(val)) {
              val.forEach((v, idx) => checkExactInts(v, `${label}[${idx}]`));
            }
          };
          for (const [k, v] of Object.entries(out)) {
            if (k === "lpBound") continue; // LP relaxation bound is continuous
            checkExactInts(v, `${id}.case[${i}].${k}`);
          }
        }
      }
    }, 30_000);

    it("keeps exercises AGENTS.md, washi/{solution,starter}.ts, and EN/JA/ZH docs free of redundant Math.round() on Integer/Binary variables", async () => {
      // 1. Exercises AGENTS.md accurately documents automatic normalization
      const agentsMd = fs.readFileSync(path.join(EXERCISES_ROOT, "AGENTS.md"), "utf-8");
      expect(agentsMd).not.toMatch(/normalize integer\/binary solutions cleanly with `Math\.round\(v\.value!\)`/);
      expect(agentsMd).toMatch(/automatically normalizes/i);

      // 2. Only continuous variables known to be integral by structure (McCormick pairProducts) may use Math.round in washi/*.ts
      const allowedContinuousRounding = new Set(["026", "030"]);

      const redundantWashiFiles: string[] = [];
      for (const prob of PROBLEMS) {
        const files: Array<{ label: string; src: string }> = [
          { label: `${prob.meta.id}/washi/solution.ts`, src: prob.washiSolution },
          { label: `${prob.meta.id}/washi/starter.ts`, src: prob.washiStarter },
        ];
        for (const { label, src } of files) {
          const lines = src.split("\n").filter((l) => l.includes("Math.round"));
          if (lines.length === 0) continue;
          if (allowedContinuousRounding.has(prob.meta.id) && label.endsWith("solution.ts")) {
            // Only pairProducts (Continuous [0, 1]) should use Math.round
            const bad = lines.filter((l) => !l.includes("pairProducts"));
            if (bad.length > 0) redundantWashiFiles.push(`${label}: ${bad.join(" | ")}`);
          } else {
            redundantWashiFiles.push(`${label}: ${lines.join(" | ")}`);
          }
        }
      }
      expect(redundantWashiFiles, "Redundant Math.round() found in WaSHI exercise code").toEqual([]);

      // 3. No exercise markdown/editorial instructs Math.round() on WaSHI Integer/Binary vars
      const redundantDocs: string[] = [];
      for (const prob of PROBLEMS) {
        if (prob.meta.id === "051") continue; // Explains continuous TU flow needs no Math.round
        for (const locale of ["en", "ja", "zh"] as const) {
          const problemMd = await prob.loadMarkdown(locale);
          if (problemMd.includes("Math.round")) {
            redundantDocs.push(`${prob.meta.id}/locales/${locale}.md`);
          }
          const editorialMd = prob.loadEditorial ? await prob.loadEditorial(locale) : "";
          if (editorialMd.includes("Math.round")) {
            redundantDocs.push(`${prob.meta.id}/editorial/locales/${locale}.md`);
          }
        }
      }
      expect(redundantDocs, "Redundant Math.round() found in exercise docs/editorials").toEqual([]);
    });
  });
});
