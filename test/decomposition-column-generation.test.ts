import { describe, it, expect } from "vitest";
import { Model, Constraint, expr, minimize, maximize, solveColumnGeneration } from "../src/index.js";
import "../src/modeler/solvers/glpk.js";

describe("Column Generation (Dantzig-Wolfe Decomposition)", () => {
  it("solves the classical Cutting Stock Problem (CSP) via dynamic pattern pricing", async () => {
    // Problem parameters:
    // Standard stock roll width = 100
    // Item demands:
    // - Item A: width 45, demand 10
    // - Item B: width 36, demand 14
    // - Item C: width 16, demand 20
    const rollWidth = 100;
    const items = [
      { id: "A", width: 45, demand: 10 },
      { id: "B", width: 36, demand: 14 },
      { id: "C", width: 16, demand: 20 },
    ];

    // Master Problem (Restricted Master Problem, RMP):
    // Minimize total stock rolls used subject to fulfilling demand for each item.
    const master = new Model("CuttingStockMaster");
    master.objective(minimize(0));

    // Create demand constraints
    for (const item of items) {
      master.constraint(expr`0 >= ${item.demand}`, `demand_${item.id}`);
    }

    // Add naive initial single-item patterns:
    // Pattern A: 2 of A (45*2 = 90 <= 100)
    master.column({
      name: "init_pattern_A",
      type: "Integer",
      cost: 1,
      coefficients: { demand_A: 2 },
    });

    // Pattern B: 2 of B (36*2 = 72 <= 100)
    master.column({
      name: "init_pattern_B",
      type: "Integer",
      cost: 1,
      coefficients: { demand_B: 2 },
    });

    // Pattern C: 6 of C (16*6 = 96 <= 100)
    master.column({
      name: "init_pattern_C",
      type: "Integer",
      cost: 1,
      coefficients: { demand_C: 6 },
    });

    // Solve via Column Generation
    let patternCounter = 0;
    const result = await solveColumnGeneration({
      master,
      maxIterations: 50,
      reducedCostTolerance: 1e-5,
      finalizeAsMIP: true,
      pricing: async ({ getDual }) => {
        // Pricing Subproblem: Bounded Knapsack Problem
        // Maximize sum(pi_i * a_i) subject to sum(width_i * a_i) <= rollWidth
        const sub = new Model("KnapsackPricing");
        const a_A = sub.integer("a_A", { lb: 0, ub: Math.floor(rollWidth / 45) });
        const a_B = sub.integer("a_B", { lb: 0, ub: Math.floor(rollWidth / 36) });
        const a_C = sub.integer("a_C", { lb: 0, ub: Math.floor(rollWidth / 16) });

        const dualA = getDual("demand_A");
        const dualB = getDual("demand_B");
        const dualC = getDual("demand_C");

        sub.objective(maximize(expr`${dualA} * ${a_A} + ${dualB} * ${a_B} + ${dualC} * ${a_C}`));
        sub.constraint(expr`45 * ${a_A} + 36 * ${a_B} + 16 * ${a_C} <= ${rollWidth}`, "knapsack");

        const subStatus = await sub.solve();
        if (subStatus !== "Optimal") return null;

        const maxDualValue = sub.objectiveValue ?? 0;
        const reducedCost = 1 - maxDualValue;

        // If reduced cost is negative, the pattern improves the master objective
        if (reducedCost < -1e-5) {
          patternCounter++;
          const valA = Math.round(a_A.value ?? 0);
          const valB = Math.round(a_B.value ?? 0);
          const valC = Math.round(a_C.value ?? 0);

          return {
            name: `gen_pattern_${patternCounter}`,
            type: "Integer",
            cost: 1,
            coefficients: {
              demand_A: valA,
              demand_B: valB,
              demand_C: valC,
            },
            reducedCost,
            meta: { pattern: [valA, valB, valC] },
          };
        }

        return null; // Optimal LP relaxation reached
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.iterations).toBeGreaterThan(1);
    expect(result.columnsAdded).toBeGreaterThan(0);
    expect(result.relaxationObjectiveValue).toBeGreaterThan(0);
    expect(result.objectiveValue).toBeGreaterThanOrEqual(result.relaxationObjectiveValue!);

    // Total required item width: 45*10 + 36*14 + 16*20 = 450 + 504 + 320 = 1274
    // Theoretical lower bound with 100-width rolls is ceil(1274 / 100) = 13 rolls.
    // The exact integer optimum for this classic instance is 14 rolls.
    expect(result.objectiveValue).toBeCloseTo(14, 1e-4);

    // Verify all demands are fully fulfilled
    const sol = result.values;
    let fulfilledA = 0;
    let fulfilledB = 0;
    let fulfilledC = 0;

    for (const { variable, proposal } of result.generatedColumns) {
      const count = sol[variable.name] ?? 0;
      const coeffs = proposal.coefficients as Record<string, number>;
      fulfilledA += count * (coeffs.demand_A ?? 0);
      fulfilledB += count * (coeffs.demand_B ?? 0);
      fulfilledC += count * (coeffs.demand_C ?? 0);
    }
    // Include initial patterns
    fulfilledA += 2 * (sol["init_pattern_A"] ?? 0);
    fulfilledB += 2 * (sol["init_pattern_B"] ?? 0);
    fulfilledC += 6 * (sol["init_pattern_C"] ?? 0);

    expect(fulfilledA).toBeGreaterThanOrEqual(10 - 1e-5);
    expect(fulfilledB).toBeGreaterThanOrEqual(14 - 1e-5);
    expect(fulfilledC).toBeGreaterThanOrEqual(20 - 1e-5);
  });

  it("terminates immediately when pricing callback returns null and respects finalizeAsMIP: false", async () => {
    const master = new Model("ImmediateTermMaster");
    const x = master.continuous("x", { lb: 0 });
    master.objective(minimize(x));
    master.constraint(expr`${x} >= 5`, "min_x");

    let iterationsCount = 0;
    const progressLog: number[] = [];

    const result = await solveColumnGeneration({
      master,
      finalizeAsMIP: false,
      onIteration: (info) => {
        progressLog.push(info.iteration);
      },
      pricing: ({ iteration }) => {
        iterationsCount = iteration;
        return null; // No new columns
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.iterations).toBe(1);
    expect(result.columnsAdded).toBe(0);
    expect(result.objectiveValue).toBe(5);
    expect(result.relaxationObjectiveValue).toBe(5);
    expect(iterationsCount).toBe(1);
    expect(progressLog).toEqual([1]);
  });

  it("solves Cutting Stock Problem using master.solveColumnGeneration with natural initial variables", async () => {
    const rollWidth = 100;
    const items = [
      { id: "A", width: 45, demand: 10 },
      { id: "B", width: 36, demand: 14 },
      { id: "C", width: 16, demand: 20 },
    ];

    const master = new Model("SimpleCuttingStockMaster");

    // Initial naive single-cut patterns using natural master variables
    const initA = master.integer("init_A", { lb: 0 });
    const initB = master.integer("init_B", { lb: 0 });
    const initC = master.integer("init_C", { lb: 0 });

    master.objective(minimize(expr`${initA} + ${initB} + ${initC}`));
    master.constraint(expr`2 * ${initA} >= ${items[0].demand}`, `demand_${items[0].id}`);
    master.constraint(expr`2 * ${initB} >= ${items[1].demand}`, `demand_${items[1].id}`);
    master.constraint(expr`6 * ${initC} >= ${items[2].demand}`, `demand_${items[2].id}`);

    // Subproblem knapsack model
    const sub = new Model("KnapsackSub");
    const a_A = sub.integer("a_A", { lb: 0, ub: 2 });
    const a_B = sub.integer("a_B", { lb: 0, ub: 2 });
    const a_C = sub.integer("a_C", { lb: 0, ub: 6 });
    sub.constraint(expr`45 * ${a_A} + 36 * ${a_B} + 16 * ${a_C} <= ${rollWidth}`);

    const result = await master.solveColumnGeneration({
      finalizeAsMIP: true,
      pricing: async ({ getDual }) => {
        const dualA = getDual("demand_A");
        const dualB = getDual("demand_B");
        const dualC = getDual("demand_C");

        sub.objective(maximize(expr`${dualA} * ${a_A} + ${dualB} * ${a_B} + ${dualC} * ${a_C}`));
        const status = await sub.solve();
        if (status !== "Optimal") return null;

        return {
          cost: 1,
          type: "Integer",
          coefficients: {
            demand_A: Math.round(a_A.value ?? 0),
            demand_B: Math.round(a_B.value ?? 0),
            demand_C: Math.round(a_C.value ?? 0),
          },
        };
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.objectiveValue).toBe(14);
    expect(result.columnsAdded).toBeGreaterThanOrEqual(1);
    expect(master.decomposition).toBe(result);
  });

  it("preserves positive reduced cost for master maximization with custom pricing", async () => {
    // Maximize master objective: max x with initial column x <= 1 (cost 1)
    const master = new Model("MaxMaster");
    master.constraint(expr`0 <= 1`, "cap");
    // Initial column with cost 1, coeff 1
    const initCol = master.column({ cost: 1, type: "Continuous", coefficients: { cap: 1 } });
    master.objective(maximize(initCol));

    // Pricing subproblem provides an improving column with cost 2 and coeff 1
    const result = await master.solveColumnGeneration({
      finalizeAsMIP: true,
      pricing: async ({ getDual }) => {
        const dual = getDual("cap");
        return {
          cost: 2,
          type: "Continuous",
          coefficients: { cap: 1 },
          reducedCost: 2 - dual,
        };
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.objectiveValue).toBe(2);
    expect(result.columnsAdded).toBe(1);
  });

  it("supports pricing callback using constraint duals and returning column proposals with Constraint references", async () => {
    const rollWidth = 100;
    const items = [
      { id: "A", width: 45, demand: 10 },
      { id: "B", width: 36, demand: 14 },
      { id: "C", width: 16, demand: 20 },
    ];

    const master = new Model("ConstraintRefCuttingStock");
    master.objective(minimize(0));

    for (const item of items) {
      master.constraint(expr`0 >= ${item.demand}`, `demand_${item.id}`);
    }

    const cA = master.constraints.get("demand_A") as Constraint;
    const cB = master.constraints.get("demand_B") as Constraint;
    const cC = master.constraints.get("demand_C") as Constraint;

    // Initial naive columns
    master.column({ cost: 1, type: "Integer", coefficients: { demand_A: 2 } });
    master.column({ cost: 1, type: "Integer", coefficients: { demand_B: 2 } });
    master.column({ cost: 1, type: "Integer", coefficients: { demand_C: 6 } });

    // Solve using pricing callback referencing constraints directly
    const result = await master.solveColumnGeneration({
      finalizeAsMIP: true,
      pricing: async ({ getDual }) => {
        const sub = new Model("KnapsackSubDirect");
        const a_A = sub.integer("a_A", { lb: 0, ub: 2 });
        const a_B = sub.integer("a_B", { lb: 0, ub: 2 });
        const a_C = sub.integer("a_C", { lb: 0, ub: 6 });

        const dualA = getDual(cA);
        const dualB = getDual(cB);
        const dualC = getDual(cC);

        sub.objective(maximize(expr`${dualA} * ${a_A} + ${dualB} * ${a_B} + ${dualC} * ${a_C}`));
        sub.constraint(expr`45 * ${a_A} + 36 * ${a_B} + 16 * ${a_C} <= ${rollWidth}`);

        await sub.solve();

        return {
          cost: 1,
          type: "Integer",
          coefficients: [
            [cA, Math.round(a_A.value ?? 0)],
            [cB, Math.round(a_B.value ?? 0)],
            [cC, Math.round(a_C.value ?? 0)],
          ],
        };
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.objectiveValue).toBe(14);
    expect(result.columnsAdded).toBeGreaterThanOrEqual(1);
  });

  it("throws a descriptive error when pricing callback is omitted", async () => {
    const master = new Model("MissingPricingMaster");
    master.constraint(expr`0 >= 5`, "demand");
    master.column({ cost: 1, type: "Integer", coefficients: { demand: 1 } });

    await expect(
      master.solveColumnGeneration({} as any)
    ).rejects.toThrow("The 'pricing' callback must be provided in ColumnGenerationOptions");
  });

  it("bootstraps Cutting Stock from an empty RMP without manual initial columns via automatic Phase-I", async () => {
    const rollWidth = 100;
    const master = new Model("EmptyRmpCuttingStock");
    master.objective(minimize(0));
    const demandA = master.constraint(expr`0 >= 10`, "demand_A");
    const demandB = master.constraint(expr`0 >= 14`, "demand_B");
    const demandC = master.constraint(expr`0 >= 20`, "demand_C");

    const result = await master.solveColumnGeneration({
      finalizeAsMIP: true,
      maxIterations: 50,
      pricing: async ({ getDual }) => {
        const sub = new Model("KnapsackPricingEmptyRmp");
        const aA = sub.integer("a_A", { lb: 0, ub: 2 });
        const aB = sub.integer("a_B", { lb: 0, ub: 2 });
        const aC = sub.integer("a_C", { lb: 0, ub: 6 });

        const dA = getDual(demandA);
        const dB = getDual(demandB);
        const dC = getDual(demandC);
        sub.objective(maximize(expr`${dA} * ${aA} + ${dB} * ${aB} + ${dC} * ${aC}`));
        sub.constraint(expr`45 * ${aA} + 36 * ${aB} + 16 * ${aC} <= ${rollWidth}`);

        const status = await sub.solve();
        if (status !== "Optimal") return null;

        const maxDual = sub.objectiveValue ?? 0;
        if (1 - maxDual < -1e-6) {
          return {
            cost: 1,
            type: "Integer",
            coefficients: {
              demand_A: Math.round(aA.value ?? 0),
              demand_B: Math.round(aB.value ?? 0),
              demand_C: Math.round(aC.value ?? 0),
            },
          };
        }
        return null;
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.objectiveValue).toBeCloseTo(14, 1e-4);
    expect(result.relaxationObjectiveValue).toBeGreaterThan(12.7);
    expect(result.columnsAdded).toBeGreaterThan(0);

    // No artificial Phase-I variables may remain in master or result values
    for (const name of master.variables.keys()) {
      expect(name).not.toMatch(/__cg_artificial/);
    }
    for (const name of Object.keys(result.values)) {
      expect(name).not.toMatch(/__cg_artificial/);
    }

    // Verify all demands are genuinely met by generated columns
    let gotA = 0;
    let gotB = 0;
    let gotC = 0;
    for (const { variable, proposal } of result.generatedColumns) {
      const count = result.values[variable.name] ?? 0;
      const coeffs = proposal.coefficients as Record<string, number>;
      gotA += count * (coeffs.demand_A ?? 0);
      gotB += count * (coeffs.demand_B ?? 0);
      gotC += count * (coeffs.demand_C ?? 0);
    }
    expect(gotA).toBeGreaterThanOrEqual(10 - 1e-5);
    expect(gotB).toBeGreaterThanOrEqual(14 - 1e-5);
    expect(gotC).toBeGreaterThanOrEqual(20 - 1e-5);
  });

  it("bootstraps empty Maximize RMP with equality constraint via automatic Phase-I", async () => {
    // Maximize profit subject to exact_prod == 5 and cap <= 3
    // Available columns from pricing:
    //   c1: profit 4, prod 1, cap 1
    //   c2: profit 11, prod 3, cap 1
    // Iter 1 adds c2 (highest Phase-I rc) -> LP uses c2 = 5/3 (obj 55/3, dProd = 11/3)
    // Iter 2 adds c1 (rc = 4 - 11/3 = +1/3 > 0) -> LP & MIP optimum is c1 = 2, c2 = 1 (prod=5, cap=3, obj=19)
    const master = new Model("EmptyMaxEqRmp");
    master.objective(maximize(0));
    master.constraint(expr`0 == 5`, "exact_prod");
    master.constraint(expr`0 <= 3`, "cap");

    const catalog = [
      { name: "c1", cost: 4, prod: 1, cap: 1 },
      { name: "c2", cost: 11, prod: 3, cap: 1 },
    ];
    const added = new Set<string>();

    const result = await master.solveColumnGeneration({
      finalizeAsMIP: true,
      pricing: ({ getDual }) => {
        const dProd = getDual("exact_prod");
        const dCap = getDual("cap");
        let best: (typeof catalog)[number] | null = null;
        let bestRc = 1e-6;
        for (const item of catalog) {
          if (added.has(item.name)) continue;
          const rc = item.cost - (dProd * item.prod + dCap * item.cap);
          if (rc > bestRc) {
            bestRc = rc;
            best = item;
          }
        }
        if (!best) return null;
        added.add(best.name);
        return {
          name: best.name,
          cost: best.cost,
          type: "Integer",
          coefficients: { exact_prod: best.prod, cap: best.cap },
        };
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.relaxationObjectiveValue).toBeCloseTo(19, 4);
    expect(result.objectiveValue).toBeCloseTo(19, 4);
    expect(Math.round(result.values.c1)).toBe(2);
    expect(Math.round(result.values.c2)).toBe(1);
    for (const name of master.variables.keys()) {
      expect(name).not.toMatch(/__cg_artificial/);
    }
  });

  it("honestly reports Infeasible when pricing cannot cover master demands and cleans up artificial variables", async () => {
    const master = new Model("InfeasibleEmptyRmp");
    master.objective(minimize(0));
    master.constraint(expr`0 >= 10`, "demand_A");
    master.constraint(expr`0 >= 5`, "demand_impossible");

    const result = await master.solveColumnGeneration({
      finalizeAsMIP: true,
      pricing: ({ getDual }) => {
        // Only columns covering demand_A exist; nothing can ever cover demand_impossible
        const dA = getDual("demand_A");
        if (1 - 2 * dA < -1e-6 && !master.variables.has("only_A")) {
          return {
            name: "only_A",
            cost: 1,
            type: "Integer",
            coefficients: { demand_A: 2 },
          };
        }
        return null;
      },
    });

    expect(result.status).toBe("Infeasible");
    expect(result.objectiveValue).toBeNull();
    expect(result.relaxationObjectiveValue).toBeNull();
    expect(result.values).toEqual({});
    for (const name of master.variables.keys()) {
      expect(name).not.toMatch(/__cg_artificial/);
    }
  });

  it("reports Infeasible during MIP finalization when LP relaxation is feasible but integer master is infeasible", async () => {
    const master = new Model("LpFeasibleMipInfeasibleRmp");
    master.objective(minimize(0));
    master.constraint(expr`0 == 3`, "exact_odd");

    const result = await master.solveColumnGeneration({
      finalizeAsMIP: true,
      pricing: ({ getDual }) => {
        // Only even-step integer column (2 * x == 3 is LP-feasible at x=1.5, MIP-infeasible)
        const d = getDual("exact_odd");
        if (1 - 2 * d < -1e-6 && !master.variables.has("even_col")) {
          return {
            name: "even_col",
            cost: 1,
            type: "Integer",
            coefficients: { exact_odd: 2 },
          };
        }
        return null;
      },
    });

    expect(result.relaxationObjectiveValue).toBeCloseTo(1.5, 4);
    expect(result.status).toBe("Infeasible");
    expect(result.objectiveValue).toBeNull();
    for (const name of master.variables.keys()) {
      expect(name).not.toMatch(/__cg_artificial/);
    }
  });

  it("respects autoPhaseI: false by stopping immediately when initial RMP is infeasible", async () => {
    const master = new Model("NoPhaseIMaster");
    const dummy = master.continuous("dummy", { lb: 0, ub: 0 });
    master.objective(minimize(dummy));
    master.constraint(expr`${dummy} >= 10`, "demand");

    let pricingCalls = 0;
    const result = await master.solveColumnGeneration({
      autoPhaseI: false,
      pricing: () => {
        pricingCalls++;
        return { cost: 1, coefficients: { demand: 1 } };
      },
    });

    expect(result.status).toBe("Infeasible");
    expect(pricingCalls).toBe(0);
  });

  it("achieves HiGHS/GLPK backend parity for empty-RMP Phase-I and cleans up artificials if pricing throws", async () => {
    // 1. GLPK parity on empty RMP with >= constraints
    const glpkMaster = new Model("GlpkEmptyRmp");
    glpkMaster.objective(minimize(0));
    glpkMaster.constraint(expr`0 >= 10`, "d1");
    glpkMaster.constraint(expr`0 >= 6`, "d2");

    const patterns = [
      { name: "p1", cost: 3, d1: 2, d2: 0 },
      { name: "p2", cost: 4, d1: 2, d2: 2 },
    ];
    const added = new Set<string>();
    const glpkRes = await glpkMaster.solveColumnGeneration({
      solver: "glpk",
      finalizeAsMIP: true,
      pricing: ({ getDual }) => {
        const pi1 = getDual("d1");
        const pi2 = getDual("d2");
        let best: (typeof patterns)[number] | null = null;
        let bestRc = -1e-6;
        for (const p of patterns) {
          if (added.has(p.name)) continue;
          const rc = p.cost - (pi1 * p.d1 + pi2 * p.d2);
          if (rc < bestRc) {
            bestRc = rc;
            best = p;
          }
        }
        if (!best) return null;
        added.add(best.name);
        return {
          name: best.name,
          cost: best.cost,
          type: "Integer",
          coefficients: { d1: best.d1, d2: best.d2 },
        };
      },
    });
    // Optimal: 3 * p2 (d1=6, d2=6, cost=12) + 2 * p1 (d1=4, cost=6) = 18
    expect(glpkRes.status).toBe("Optimal");
    expect(glpkRes.objectiveValue).toBeCloseTo(18, 4);
    for (const name of glpkMaster.variables.keys()) {
      expect(name).not.toMatch(/__cg_artificial/);
    }

    // 2. Pricing exception must still remove all temporary Phase-I artificials
    const errMaster = new Model("PricingErrorCleanupMaster");
    errMaster.objective(minimize(0));
    errMaster.constraint(expr`0 >= 5`, "d");
    await expect(
      errMaster.solveColumnGeneration({
        pricing: () => {
          throw new Error("boom in pricing");
        },
      })
    ).rejects.toThrow("boom in pricing");
    expect(errMaster.variables.size).toBe(0);
  });
});
