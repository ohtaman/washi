import { afterAll, describe, expect, it } from "vitest";
import { Model } from "../src/modeler/model.js";
import { PROBLEMS } from "../examples/web-demo/exercises/src/problems/registry.js";
import { runWashiExerciseCode } from "../examples/web-demo/exercises/src/runner/washi-runner.js";
import { applySolverStatusToVerdict } from "../examples/web-demo/exercises/src/problems/judge-helpers.js";
import { UI_STRINGS } from "../examples/web-demo/exercises/src/i18n/ui-strings.js";
import { killZ3Threads } from "../src/modeler/solvers/z3.js";

function groupKey(name: string): string {
  return name.replace(/(?:_\d+)+$/g, "").replace(/_\d+_/g, "_");
}

function flattenNums(v: unknown): number[] {
  if (typeof v === "number") return [v];
  if (Array.isArray(v)) return v.flatMap(flattenNums);
  if (v && typeof v === "object") return Object.values(v).flatMap(flattenNums);
  return [];
}

afterAll(() => {
  killZ3Threads();
});

describe("Exercises test-case validity & discriminative coverage audit (#407)", () => {
  it("has zero unintended always-zero variable groups, zero never-tight named inequalities, and zero all-zero outputs across #000-#100", async () => {
    const origSolve = Model.prototype.solve;

    // Documented expected always-zero variable groups:
    // - #095 "init": single-day seed columns for column-generation RMP feasibility are dominated by generated multi-day patterns.
    const allowedAlwaysZero = new Set(["095:init"]);

    // Documented expected non-tight named inequalities:
    // - #095 "nonempty": pricing legality guard sum(a) >= 1; with baseCost > 0, optimal pricing gain is always >= baseCost > 0,
    //   so tightness (sum(a) = 1) only occurs via solver tie-breaking on degenerate rc = 0 terminating iterations.
    const allowedNeverTight = new Set(["095:nonempty"]);

    const zeroVarViolations: string[] = [];
    const neverTightViolations: string[] = [];
    const zeroOutputViolations: string[] = [];

    for (const prob of PROBLEMS) {
      const varStats = new Map<string, { min: number; max: number; count: number; types: Set<string> }>();
      const conMinSlack = new Map<string, { minSlack: number; count: number; sense: string }>();

      Model.prototype.solve = async function (this: Model, ...args: Parameters<Model["solve"]>) {
        const status = await origSolve.apply(this, args);
        const opts =
          args[1] ??
          (typeof args[0] === "object" && args[0] !== null && !("solve" in args[0]) ? args[0] : undefined);
        const isRelax = Boolean((opts as { relax?: boolean } | undefined)?.relax);

        if (!isRelax && (status === "Optimal" || status === "Feasible")) {
          for (const v of this.variables.values()) {
            if (v.value === null) continue;
            const g = groupKey(v.name);
            let st = varStats.get(g);
            if (!st) {
              st = { min: Infinity, max: -Infinity, count: 0, types: new Set() };
              varStats.set(g, st);
            }
            st.min = Math.min(st.min, v.value);
            st.max = Math.max(st.max, v.value);
            st.count++;
            st.types.add(v.type);
          }

          for (const c of this.constraints.values()) {
            if (c.kind !== "constraint") continue;
            if (!c.hasExplicitName) continue;
            if (c.sense !== "<=" && c.sense !== ">=") continue;
            const lhsVal = c.lhs.value;
            if (lhsVal === null || !Number.isFinite(lhsVal)) continue;
            const slack = c.sense === "<=" ? c.rhs - lhsVal : lhsVal - c.rhs;
            const g = groupKey(c.name);
            let cst = conMinSlack.get(g);
            if (!cst) {
              cst = { minSlack: Infinity, count: 0, sense: c.sense };
              conMinSlack.set(g, cst);
            }
            cst.minSlack = Math.min(cst.minSlack, slack);
            cst.count++;
          }
        }
        return status;
      };

      try {
        const run = await runWashiExerciseCode(
          prob.washiSolution,
          prob.cases.map((c) => structuredClone(c.input))
        );
        expect(run.ok, `#${prob.meta.id} reference solution failed: ${run.error}`).toBe(true);

        for (const [g, st] of varStats.entries()) {
          if (st.count >= prob.cases.length && Math.abs(st.min) < 1e-7 && Math.abs(st.max) < 1e-7) {
            if (!allowedAlwaysZero.has(`${prob.meta.id}:${g}`)) {
              zeroVarViolations.push(`#${prob.meta.id} (${prob.meta.slug}): var group "${g}" always 0`);
            }
          }
        }

        for (const [g, cst] of conMinSlack.entries()) {
          if (cst.minSlack > 1e-3 && !allowedNeverTight.has(`${prob.meta.id}:${g}`)) {
            neverTightViolations.push(
              `#${prob.meta.id} (${prob.meta.slug}): named constraint "${g}" (${cst.sense}) minSlack=${cst.minSlack.toFixed(4)}`
            );
          }
        }

        const keys = Object.keys((run.outputs[0] as Record<string, unknown>) ?? {});
        for (const k of keys) {
          const vals = run.outputs.map((o) => (o as Record<string, unknown>)[k]);
          const nums = vals.flatMap(flattenNums);
          if (nums.length > 0 && nums.every((x) => Math.abs(x) < 1e-7)) {
            zeroOutputViolations.push(`#${prob.meta.id} (${prob.meta.slug}): output.${k} always 0`);
          }
        }
      } finally {
        Model.prototype.solve = origSolve;
      }
    }

    expect(zeroVarViolations).toEqual([]);
    expect(neverTightViolations).toEqual([]);
    expect(zeroOutputViolations).toEqual([]);
  }, 120_000);

  it("discriminates elastic shortfall, Bertsimas-Sim robustness, and Stage-2 switching in #090", async () => {
    const prob = PROBLEMS.find((p) => p.meta.id === "090")!;
    const statusMsgs = UI_STRINGS.en.results.solverStatus;

    // 1. Reference solution activates positive shortfall in >= 2 cases and positive recovery switching
    const refRun = await runWashiExerciseCode(
      prob.washiSolution,
      prob.cases.map((c) => structuredClone(c.input))
    );
    expect(refRun.ok).toBe(true);
    let casesWithPositiveShortfall = 0;
    let casesWithSwitching = 0;
    for (let i = 0; i < prob.cases.length; i++) {
      const inp = prob.cases[i].input as { capacities: number[]; demands: number[] };
      const out = refRun.outputs[i] as { committed: number[]; recovered: number[][] };
      const verdict = applySolverStatusToVerdict(
        prob.judge(inp, out, prob.cases[i].expectedOptimal, "en"),
        refRun.metrics[i]?.solverStatus,
        statusMsgs
      );
      expect(verdict.status, `#090 case[${i}]: ${verdict.message}`).toBe("AC");

      const hasShortfall = inp.demands.some((dem, s) => {
        const cap = out.recovered[s].reduce((acc, bit, j) => acc + bit * inp.capacities[j], 0);
        return dem - cap > 1e-6;
      });
      if (hasShortfall) casesWithPositiveShortfall++;

      const hasSwitch = out.recovered.some((row) => row.some((bit, j) => bit !== out.committed[j]));
      if (hasSwitch) casesWithSwitching++;
    }
    expect(casesWithPositiveShortfall).toBeGreaterThanOrEqual(2);
    expect(casesWithSwitching).toBeGreaterThanOrEqual(3);

    // 2. Hard-demand ablation (u = 0, omitting elastic shortfall) must fail: SUBOPTIMAL on Case 3 and INFEASIBLE on Case 4
    const hardDemandCode = prob.washiSolution.replace(
      'const shortfall = m.continuous(S, { lb: 0, prefix: "u" });',
      'const shortfall = m.continuous(S, { lb: 0, ub: 0, prefix: "u" });'
    );
    const hardRun = await runWashiExerciseCode(
      hardDemandCode,
      prob.cases.map((c) => structuredClone(c.input))
    );
    expect(hardRun.ok).toBe(true);
    const v3 = applySolverStatusToVerdict(
      prob.judge(prob.cases[3].input, hardRun.outputs[3], prob.cases[3].expectedOptimal, "en"),
      hardRun.metrics[3]?.solverStatus,
      statusMsgs
    );
    expect(v3.status).toBe("SUBOPTIMAL");
    const v4 = applySolverStatusToVerdict(
      prob.judge(prob.cases[4].input, hardRun.outputs[4], prob.cases[4].expectedOptimal, "en"),
      hardRun.metrics[4]?.solverStatus,
      statusMsgs
    );
    expect(v4.status).toBe("INFEASIBLE");

    // 3. No-robustness ablation (gamma = 0) must fail with VIOLATION on at least one case
    const noRobustRun = await runWashiExerciseCode(
      prob.washiSolution,
      prob.cases.map((c) => ({ ...structuredClone(c.input), gamma: 0 }))
    );
    expect(noRobustRun.ok).toBe(true);
    const robustViolations = prob.cases.filter(
      (c, i) => prob.judge(c.input, noRobustRun.outputs[i], c.expectedOptimal, "en").status === "VIOLATION"
    );
    expect(robustViolations.length).toBeGreaterThanOrEqual(1);

    // 4. Zero-switching-cost ablation (ignoring disruptionCost) must fail with SUBOPTIMAL or VIOLATION
    const noSwitchRun = await runWashiExerciseCode(
      prob.washiSolution,
      prob.cases.map((c) => ({ ...structuredClone(c.input), disruptionCost: 0 }))
    );
    expect(noSwitchRun.ok).toBe(true);
    const switchFailures = prob.cases.filter(
      (c, i) => !prob.judge(c.input, noSwitchRun.outputs[i], c.expectedOptimal, "en").ok
    );
    expect(switchFailures.length).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("discriminates bidirectional reverse connectivity flow in #055", async () => {
    const prob = PROBLEMS.find((p) => p.meta.id === "055")!;
    const directedOnlyCode = prob.washiSolution.replace(
      'const fRev = m.continuous(mEdges, { lb: 0, ub: n - 1, prefix: "fr" });',
      'const fRev = m.continuous(mEdges, { lb: 0, ub: 0, prefix: "fr" });'
    );
    const dirRun = await runWashiExerciseCode(
      directedOnlyCode,
      prob.cases.map((c) => structuredClone(c.input))
    );
    expect(dirRun.ok).toBe(true);
    const failures = prob.cases.filter(
      (c, i) => !prob.judge(c.input, dirRun.outputs[i], c.expectedOptimal, "en").ok
    );
    expect(failures.length).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it("discriminates integer binary variables from LP relaxation and boundary radius in #017", async () => {
    const prob = PROBLEMS.find((p) => p.meta.id === "017")!;
    const origSolve = Model.prototype.solve;

    // 1. LP relaxation must fail judge (fractional open values / gap on Case 2)
    Model.prototype.solve = async function (this: Model, ...args: Parameters<Model["solve"]>) {
      const first = args[0];
      if (typeof first === "string" || (typeof first === "object" && first !== null && "solve" in first)) {
        return origSolve.call(this, first as never, { ...(args[1] ?? {}), relax: true });
      }
      return origSolve.call(this, { ...((first as Record<string, unknown> | undefined) ?? {}), relax: true } as never);
    };
    try {
      const lpRun = await runWashiExerciseCode(
        prob.washiSolution,
        prob.cases.map((c) => structuredClone(c.input))
      );
      expect(lpRun.ok).toBe(true);
      const v2 = prob.judge(prob.cases[2].input, lpRun.outputs[2], prob.cases[2].expectedOptimal, "en");
      expect(v2.ok).toBe(false);
    } finally {
      Model.prototype.solve = origSolve;
    }

    // 2. Strict `< coverageRadius` instead of `<= coverageRadius` must fail Case 2
    const strictLtCode = prob.washiSolution.replace("<= input.coverageRadius", "< input.coverageRadius");
    const ltRun = await runWashiExerciseCode(strictLtCode, [structuredClone(prob.cases[2].input)]);
    expect(ltRun.ok).toBe(true);
    const vStrict = prob.judge(prob.cases[2].input, ltRun.outputs[0], prob.cases[2].expectedOptimal, "en");
    expect(vStrict.ok).toBe(false);
  }, 30_000);
});
