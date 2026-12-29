import { describe, it, expect } from "vitest";
import { Model, expr, maximize, minimize, solveBenders } from "../src/index.js";
import "../src/modeler/solvers/glpk.js";

describe("Benders Decomposition", () => {
  it("solves a Two-Stage Capacitated Facility Location Problem with optimality cuts", async () => {
    // Problem parameters:
    // 2 candidate facilities with fixed costs and capacities:
    const facilities = [
      { id: "F1", fixedCost: 100, capacity: 50 },
      { id: "F2", fixedCost: 120, capacity: 60 },
    ];
    // 3 customers with demands:
    const customers = [
      { id: "C1", demand: 30 },
      { id: "C2", demand: 25 },
      { id: "C3", demand: 20 },
    ];
    // Transportation costs c_{ij}:
    const transCost: Record<string, Record<string, number>> = {
      F1: { C1: 2, C2: 5, C3: 3 },
      F2: { C1: 4, C2: 2, C3: 4 },
    };

    // 1. Solve via Monolithic Full Model to get the exact independent reference value
    let referenceObjective: number;
    {
      const mono = new Model("MonolithicFacilityLocation");
      const y = {
        F1: mono.binary("y_F1"),
        F2: mono.binary("y_F2"),
      };
      const x: Record<string, Record<string, any>> = {
        F1: {
          C1: mono.continuous("x_F1_C1", { lb: 0 }),
          C2: mono.continuous("x_F1_C2", { lb: 0 }),
          C3: mono.continuous("x_F1_C3", { lb: 0 }),
        },
        F2: {
          C1: mono.continuous("x_F2_C1", { lb: 0 }),
          C2: mono.continuous("x_F2_C2", { lb: 0 }),
          C3: mono.continuous("x_F2_C3", { lb: 0 }),
        },
      };

      // Total cost: fixed + transport
      let objExpr = expr`100 * ${y.F1} + 120 * ${y.F2}`;
      for (const f of ["F1", "F2"]) {
        for (const c of ["C1", "C2", "C3"]) {
          objExpr = objExpr.add(x[f][c].mul(transCost[f][c]));
        }
      }
      mono.objective(minimize(objExpr));

      // Customer demand fulfillment: sum_i x_ij == d_j
      for (const c of customers) {
        mono.constraint(
          expr`${x.F1[c.id]} + ${x.F2[c.id]} == ${c.demand}`,
          `demand_${c.id}`
        );
      }

      // Facility capacity: sum_j x_ij <= K_i * y_i
      for (const f of facilities) {
        mono.constraint(
          expr`${x[f.id].C1} + ${x[f.id].C2} + ${x[f.id].C3} - ${f.capacity} * ${y[f.id as "F1" | "F2"]} <= 0`,
          `cap_${f.id}`
        );
      }

      const monoStatus = await mono.solve();
      expect(monoStatus).toBe("Optimal");
      referenceObjective = mono.objectiveValue!;
      expect(referenceObjective).toBeGreaterThan(0);
    }

    // 2. Solve using Benders Decomposition
    const master = new Model("BendersMaster");
    const y_F1 = master.binary("y_F1");
    const y_F2 = master.binary("y_F2");
    // Auxiliary variable theta representing subproblem operational cost (lower bounded by 0)
    const theta = master.continuous("theta", { lb: 0 });

    // Objective: Minimize fixed investment + theta
    master.objective(minimize(expr`100 * ${y_F1} + 120 * ${y_F2} + ${theta}`));

    // Base master constraint: total capacity of open facilities must meet total customer demand (75)
    master.constraint(expr`50 * ${y_F1} + 60 * ${y_F2} >= 75`, "master_capacity");

    let cutCounter = 0;
    const result = await solveBenders({
      master,
      maxIterations: 50,
      gapTolerance: 1e-4,
      subproblem: async ({ getMasterValue }) => {
        const val_y1 = getMasterValue(y_F1);
        const val_y2 = getMasterValue(y_F2);
        const currentTheta = getMasterValue(theta);

        // Subproblem: Given fixed facility decisions, minimize transportation cost
        const sub = new Model("TransportationSubproblem");
        const x_sub: Record<string, Record<string, any>> = {
          F1: {
            C1: sub.continuous("x11", { lb: 0 }),
            C2: sub.continuous("x12", { lb: 0 }),
            C3: sub.continuous("x13", { lb: 0 }),
          },
          F2: {
            C1: sub.continuous("x21", { lb: 0 }),
            C2: sub.continuous("x22", { lb: 0 }),
            C3: sub.continuous("x23", { lb: 0 }),
          },
        };

        let transportObj = expr`0`;
        for (const f of ["F1", "F2"]) {
          for (const c of ["C1", "C2", "C3"]) {
            transportObj = transportObj.add(x_sub[f][c].mul(transCost[f][c]));
          }
        }
        sub.objective(minimize(transportObj));

        // Demand constraints
        for (const c of customers) {
          sub.constraint(
            expr`${x_sub.F1[c.id]} + ${x_sub.F2[c.id]} >= ${c.demand}`,
            `dem_${c.id}`
          );
        }

        // Capacity constraints given master decisions: sum_j x_ij <= K_i * y_i^*
        const cap1 = 50 * val_y1;
        const cap2 = 60 * val_y2;
        sub.constraint(
          expr`${x_sub.F1.C1} + ${x_sub.F1.C2} + ${x_sub.F1.C3} <= ${cap1}`,
          "sub_cap_F1"
        );
        sub.constraint(
          expr`${x_sub.F2.C1} + ${x_sub.F2.C2} + ${x_sub.F2.C3} <= ${cap2}`,
          "sub_cap_F2"
        );

        const subStatus = await sub.solve();
        if (subStatus !== "Optimal") return null;

        const subCost = sub.objectiveValue!;

        // Check if current theta underestimates subproblem cost
        if (currentTheta < subCost - 1e-4) {
          cutCounter++;
          // Extract dual values:
          // For dem_j (>=): dual >= 0
          // For sub_cap_i (<=): dual <= 0 in standard LP or dual >= 0 depending on convention
          const d_C1 = sub.solution?.duals["dem_C1"] ?? 0;
          const d_C2 = sub.solution?.duals["dem_C2"] ?? 0;
          const d_C3 = sub.solution?.duals["dem_C3"] ?? 0;
          const d_F1 = sub.solution?.duals["sub_cap_F1"] ?? 0;
          const d_F2 = sub.solution?.duals["sub_cap_F2"] ?? 0;

          // By strong duality:
          // subCost = 30*d_C1 + 25*d_C2 + 20*d_C3 + (50*val_y1)*d_F1 + (60*val_y2)*d_F2
          // Optimality cut: theta >= sum(demand_j * d_j) + 50*d_F1*y_F1 + 60*d_F2*y_F2
          const demandPart = 30 * d_C1 + 25 * d_C2 + 20 * d_C3;
          const cutExpr = expr`${theta} - ${50 * d_F1} * ${y_F1} - ${60 * d_F2} * ${y_F2} >= ${demandPart}`;

          return {
            kind: "optimality" as const,
            constraint: cutExpr,
            name: `benders_cut_${cutCounter}`,
            subproblemObjective: 100 * val_y1 + 120 * val_y2 + subCost,
          };
        }

        return null; // Converged
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.objectiveValue).toBeCloseTo(referenceObjective, 1e-4);
    expect(result.cutsAdded).toBeGreaterThanOrEqual(1);
    expect(master.constraints.get("benders_cut_1")).toBeDefined();

    // Both facilities must be open in the optimal solution
    expect(Math.round(result.values["y_F1"] ?? 0)).toBe(1);
    expect(Math.round(result.values["y_F2"] ?? 0)).toBe(1);
  });

  it("terminates immediately when subproblem returns null or empty cuts", async () => {
    const master = new Model("BendersImmediateConvergence");
    const x = master.continuous("x", { lb: 0 });
    master.objective(minimize(x));
    master.constraint(expr`${x} >= 10`, "base_bound");

    const iterationsLog: number[] = [];
    const result = await solveBenders({
      master,
      onIteration: (info) => {
        iterationsLog.push(info.iteration);
      },
      subproblem: () => null, // No cuts needed
    });

    expect(result.status).toBe("Optimal");
    expect(result.iterations).toBe(1);
    expect(result.cutsAdded).toBe(0);
    expect(result.objectiveValue).toBe(10);
    expect(iterationsLog).toEqual([1]);
  });

  it("returns the incumbent decisions and objective associated with the best converged bound", async () => {
    // Minimizing 9.9999 * y + theta for binary y
    // Subproblem recourse: when y=0, cost is 10; when y=1, cost is 100
    // Total cost:
    // y=0: 9.9999*0 + 10 = 10
    // y=1: 9.9999*1 + 100 = 109.9999
    // True optimal solution is y=0 with objective 10.
    const master = new Model("IncumbentTrackingTest");
    const y = master.binary("y");
    const theta = master.continuous("theta", { lb: 0 });
    master.objective(minimize(expr`9.9999 * ${y} + ${theta}`));

    const result = await solveBenders({
      master,
      gapTolerance: 1e-4,
      subproblem: ({ getMasterValue }) => {
        const valY = Math.round(getMasterValue(y));
        if (valY === 0) {
          // Subproblem cost is 10, cut: theta >= 10 - 10*y
          const cut = expr`${theta} + 10 * ${y} >= 10`;
          return {
            kind: "optimality",
            constraint: cut,
            subproblemObjective: 10,
          };
        } else {
          // When y=1, cost is 100, cut: theta >= 100*y
          const cut = expr`${theta} - 100 * ${y} >= 0`;
          return {
            kind: "optimality",
            constraint: cut,
            subproblemObjective: 109.9999,
          };
        }
      },
    });

    expect(result.status).toBe("Optimal");
    // Must return the true incumbent y=0 with objective 10, NOT the bad candidate y=1
    expect(result.objectiveValue).toBeCloseTo(10, 3);
    expect(Math.round(result.values.y)).toBe(0);

    // Verify master solution state remains internally consistent
    expect(master.verify().valid).toBe(true);
    expect(master.values.get("y")).toBe(y.value);
    expect(master.solution?.values.y).toBe(y.value);
  });

  it("solves Two-Stage Capacitated Facility Location using simplified master.solveBenders with auto-cut generation and linking constraints", async () => {
    const master = new Model("SimpleBendersMaster");
    const y_F1 = master.binary("y_F1");
    const y_F2 = master.binary("y_F2");
    master.objective(minimize(expr`100 * ${y_F1} + 120 * ${y_F2}`));
    master.constraint(expr`50 * ${y_F1} + 60 * ${y_F2} >= 75`, "master_cap");

    const result = await master.solveBenders({
      subproblem: () => {
        const sub = new Model("TransportSub");
        const x11 = sub.continuous("x11", { lb: 0 });
        const x12 = sub.continuous("x12", { lb: 0 });
        const x13 = sub.continuous("x13", { lb: 0 });
        const x21 = sub.continuous("x21", { lb: 0 });
        const x22 = sub.continuous("x22", { lb: 0 });
        const x23 = sub.continuous("x23", { lb: 0 });

        sub.objective(
          minimize(
            expr`2 * ${x11} + 5 * ${x12} + 3 * ${x13} + 4 * ${x21} + 2 * ${x22} + 4 * ${x23}`
          )
        );

        // Demand constraints
        sub.constraint(expr`${x11} + ${x21} >= 30`, "dem_C1");
        sub.constraint(expr`${x12} + ${x22} >= 25`, "dem_C2");
        sub.constraint(expr`${x13} + ${x23} >= 20`, "dem_C3");

        // Linking constraints referencing master variables
        sub.link(expr`${x11} + ${x12} + ${x13} <= 50 * ${y_F1}`);
        sub.link(expr`${x21} + ${x22} + ${x23} <= 60 * ${y_F2}`);

        return sub;
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.objectiveValue).toBeCloseTo(390, 1e-4);
    expect(result.cutsAdded).toBeGreaterThanOrEqual(1);
    expect(master.decomposition).toBe(result);
    expect(Math.round(result.values.y_F1)).toBe(1);
    expect(Math.round(result.values.y_F2)).toBe(1);
  });

  it("supports sub.link for linking constraints in Benders decomposition", async () => {
    const master = new Model("LinkMaster");
    const y = master.binary("y");
    master.objective(minimize(expr`50 * ${y}`));
    master.constraint(expr`${y} >= 1`);

    const result = await master.solveBenders({
      subproblem: () => {
        const sub = new Model("LinkSub");
        const x = sub.continuous("x", { lb: 0 });
        sub.objective(minimize(expr`2 * ${x}`));
        sub.constraint(expr`${x} >= 10`, "demand");

        // Use link
        sub.link(expr`${x} <= 20 * ${y}`);
        expect(sub.linkingConstraints.length).toBe(1);

        return sub;
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.objectiveValue).toBeCloseTo(70, 1e-4); // 50 * 1 + 2 * 10 = 70
  });

  it("throws a descriptive error when sub.link receives an unconstrained expression", () => {
    const sub = new Model("InvalidLinkSub");
    const x = sub.continuous("x", { lb: 0 });
    expect(() => {
      sub.link(expr`2 * ${x}`);
    }).toThrow("Linking constraint must contain a comparison operator (<=, >=, ==)");
  });

  it("automatically generates feasibility cuts in sub.link() mode without manual master capacity guards", async () => {
    // Same Capacitated Facility Location as above, but WITHOUT `50*y_F1 + 60*y_F2 >= 75` in master!
    // Iteration 1 chooses y_F1 = 0, y_F2 = 0 -> subproblem is Infeasible -> auto Phase-I feasibility cut
    const master = new Model("AutoFeasCutFacilityMaster");
    const y_F1 = master.binary("y_F1");
    const y_F2 = master.binary("y_F2");
    master.objective(minimize(expr`100 * ${y_F1} + 120 * ${y_F2}`));

    const cutKinds: string[] = [];
    const result = await master.solveBenders({
      onIteration: (info) => {
        for (const c of info.proposedCuts) {
          cutKinds.push(c.kind);
        }
      },
      subproblem: () => {
        const sub = new Model("TransportSubNoMasterGuard");
        const x11 = sub.continuous("x11", { lb: 0 });
        const x12 = sub.continuous("x12", { lb: 0 });
        const x13 = sub.continuous("x13", { lb: 0 });
        const x21 = sub.continuous("x21", { lb: 0 });
        const x22 = sub.continuous("x22", { lb: 0 });
        const x23 = sub.continuous("x23", { lb: 0 });

        sub.objective(
          minimize(
            expr`2 * ${x11} + 5 * ${x12} + 3 * ${x13} + 4 * ${x21} + 2 * ${x22} + 4 * ${x23}`
          )
        );
        sub.constraint(expr`${x11} + ${x21} >= 30`, "dem_C1");
        sub.constraint(expr`${x12} + ${x22} >= 25`, "dem_C2");
        sub.constraint(expr`${x13} + ${x23} >= 20`, "dem_C3");

        sub.link(expr`${x11} + ${x12} + ${x13} <= 50 * ${y_F1}`);
        sub.link(expr`${x21} + ${x22} + ${x23} <= 60 * ${y_F2}`);
        return sub;
      },
    });

    expect(result.status).toBe("Optimal");
    expect(result.objectiveValue).toBeCloseTo(390, 1e-4);
    expect(cutKinds).toContain("feasibility");
    expect(cutKinds).toContain("optimality");
    expect(Math.round(result.values.y_F1)).toBe(1);
    expect(Math.round(result.values.y_F2)).toBe(1);
  });

  it("reports Infeasible honestly via automatic feasibility cut when an auto-cut subproblem is always infeasible, and throws on Unbounded subproblem", async () => {
    const master = new Model("InfeasibleSubBenders");
    const y = master.binary("y");
    master.objective(minimize(expr`10 * ${y}`));

    const res = await master.solveBenders({
      subproblem: () => {
        const sub = new Model("AlwaysInfeasibleSub");
        const x = sub.continuous("x", { lb: 0, ub: 5 });
        sub.objective(minimize(x));
        sub.constraint(expr`${x} >= 10`, "impossible_demand");
        sub.link(expr`${x} <= 5 * ${y} + 100`);
        return sub;
      },
    });

    expect(res.status).toBe("Infeasible");
    expect(res.objectiveValue).toBeNull();
    expect(res.values).toEqual({});
    expect(res.cutsAdded).toBeGreaterThanOrEqual(1);

    // Unbounded subproblem cannot produce a finite Benders cut and must still throw descriptively
    const unbMaster = new Model("UnboundedSubBenders");
    const yu = unbMaster.binary("yu");
    unbMaster.objective(minimize(expr`10 * ${yu}`));

    await expect(
      unbMaster.solveBenders({
        subproblem: () => {
          const sub = new Model("UnboundedSub");
          const x = sub.continuous("x", { lb: 0 });
          sub.objective(minimize(expr`-1 * ${x}`));
          sub.link(expr`${x} >= ${yu}`);
          return sub;
        },
      })
    ).rejects.toThrow(/Unbounded/i);
  });

  it("handles active subproblem variable upper bounds and Maximize auto-cut (feasibility + optimality) accurately", async () => {
    // 1. Minimize with active subproblem variable upper bound (ub: 5)
    // y=0 -> x <= 2 -> min -20*x = -40 (total = -40)
    // y=1 -> x <= min(5, 7) = 5 -> min -20*x = -100 (total = 10 - 100 = -90)
    const minMaster = new Model("BoundedSubMinMaster");
    const ym = minMaster.binary("ym");
    const thetaMin = minMaster.continuous("theta", { lb: -200 });
    minMaster.objective(minimize(expr`10 * ${ym} + ${thetaMin}`));

    const minRes = await minMaster.solveBenders({
      theta: thetaMin,
      subproblem: () => {
        const sub = new Model("BoundedSubMin");
        const x = sub.continuous("x", { lb: 0, ub: 5 });
        sub.objective(minimize(expr`-20 * ${x}`));
        sub.link(expr`${x} <= 5 * ${ym} + 2`);
        return sub;
      },
    });
    expect(minRes.status).toBe("Optimal");
    expect(minRes.objectiveValue).toBeCloseTo(-90, 4);
    expect(Math.round(minRes.values.ym)).toBe(1);

    // 2. Maximize with explicit upper-bounded theta, feasibility cut, and optimality cut
    // Master: max -10*y + theta (y in {0, 1}, theta <= 500)
    // Subproblem: max 20*x s.t. x >= 3, x <= 5*y + 1 (infeasible when y=0 since 3 > 1; feasible when y=1 with x*=5 -> sub=100, total=90)
    const maxMaster = new Model("MaxAutoCutMaster");
    const yMax = maxMaster.binary("y");
    const thetaMax = maxMaster.continuous("theta", { ub: 500 });
    maxMaster.objective(maximize(expr`-10 * ${yMax} + ${thetaMax}`));

    const maxCutKinds: string[] = [];
    const maxRes = await maxMaster.solveBenders({
      theta: thetaMax,
      onIteration: (info) => {
        for (const c of info.proposedCuts) maxCutKinds.push(c.kind);
      },
      subproblem: () => {
        const sub = new Model("MaxAutoCutSub");
        const x = sub.continuous("x", { lb: 0, ub: 5 });
        sub.objective(maximize(expr`20 * ${x}`));
        sub.constraint(expr`${x} >= 3`, "min_prod");
        sub.link(expr`${x} <= 5 * ${yMax} + 1`);
        return sub;
      },
    });
    expect(maxRes.status).toBe("Optimal");
    expect(maxRes.objectiveValue).toBeCloseTo(90, 4);
    expect(Math.round(maxRes.values.y)).toBe(1);
    expect(maxCutKinds).toContain("feasibility");
    expect(maxCutKinds).toContain("optimality");
  });

  it("supports explicit stage2Objective and totalObjective on manual BendersCut and exposes masterDirectObjective", async () => {
    // Master: min 40*y + theta; subproblem cost is 100 when y=0, 30 when y=1 -> optimal total is 70 at y=1
    const master = new Model("Stage2ObjectiveMaster");
    const y = master.binary("y");
    const theta = master.continuous("theta", { lb: 0 });
    master.objective(minimize(expr`40 * ${y} + ${theta}`));

    const seenDirectObjectives: Array<number | null> = [];
    const res = await master.solveBenders({
      theta,
      gapTolerance: 1e-4,
      subproblem: ({ getMasterValue, masterDirectObjective }) => {
        seenDirectObjectives.push(masterDirectObjective);
        const yVal = getMasterValue(y);
        const estTheta = getMasterValue(theta);
        const actualStage2 = 100 - 70 * yVal;
        if (estTheta < actualStage2 - 1e-4) {
          return {
            kind: "optimality",
            constraint: expr`${theta} >= 100 - 70 * ${y}`,
            stage2Objective: actualStage2,
          };
        }
        return null;
      },
    });

    expect(res.status).toBe("Optimal");
    expect(res.objectiveValue).toBeCloseTo(70, 4);
    expect(Math.round(res.values.y)).toBe(1);
    expect(seenDirectObjectives[0]).toBeCloseTo(0, 6);
    expect(seenDirectObjectives.some((v) => v !== null && Math.abs(v - 40) < 1e-4)).toBe(true);

    // Explicit totalObjective works identically
    const master2 = new Model("TotalObjectiveMaster");
    const y2 = master2.binary("y");
    const theta2 = master2.continuous("theta", { lb: 0 });
    master2.objective(minimize(expr`40 * ${y2} + ${theta2}`));

    const res2 = await master2.solveBenders({
      theta: theta2,
      subproblem: ({ getMasterValue, masterDirectObjective }) => {
        const yVal = getMasterValue(y2);
        const estTheta = getMasterValue(theta2);
        const actualStage2 = 100 - 70 * yVal;
        if (estTheta < actualStage2 - 1e-4) {
          return {
            kind: "optimality",
            constraint: expr`${theta2} >= 100 - 70 * ${y2}`,
            totalObjective: (masterDirectObjective ?? 0) + actualStage2,
          };
        }
        return null;
      },
    });
    expect(res2.status).toBe("Optimal");
    expect(res2.objectiveValue).toBeCloseTo(70, 4);

    // Passing conflicting objective fields simultaneously throws a clear error
    const master3 = new Model("AmbiguousObjectiveCutMaster");
    const y3 = master3.binary("y");
    const theta3 = master3.continuous("theta", { lb: 0 });
    master3.objective(minimize(expr`40 * ${y3} + ${theta3}`));
    await expect(
      master3.solveBenders({
        theta: theta3,
        subproblem: () => ({
          kind: "optimality",
          constraint: expr`${theta3} >= 10`,
          stage2Objective: 10,
          totalObjective: 50,
        }),
      })
    ).rejects.toThrow(/stage2Objective.*totalObjective|mutually exclusive/i);
  });

  it("requires explicit theta for Maximize master models and rejects negative subproblem costs with auto-created lb:0 theta", async () => {
    // 1. Maximize without explicit theta must throw
    const maxMaster = new Model("MaxBendersNoTheta");
    const ym = maxMaster.binary("ym");
    maxMaster.objective(maximize(expr`10 * ${ym}`));

    await expect(
      maxMaster.solveBenders({
        subproblem: () => {
          const sub = new Model("MaxSub");
          const x = sub.continuous("x", { lb: 0, ub: 5 });
          sub.objective(maximize(x));
          sub.link(expr`${x} <= 5 * ${ym}`);
          return sub;
        },
      })
    ).rejects.toThrow(/theta/i);

    // 2. Minimize with negative subproblem cost on iteration 1 using auto-created lb:0 theta must throw
    const minMaster = new Model("NegSubCostBenders");
    const y = minMaster.binary("y");
    minMaster.objective(minimize(expr`10 * ${y}`));

    await expect(
      minMaster.solveBenders({
        subproblem: () => {
          const sub = new Model("NegativeCostSub");
          const x = sub.continuous("x", { lb: 0, ub: 5 });
          sub.objective(minimize(expr`-20 * ${x}`));
          sub.link(expr`${x} <= 5 * ${y} + 2`);
          return sub;
        },
      })
    ).rejects.toThrow(/negative.*theta|options\.theta/i);

    // 3. Explicit theta with negative lower bound allows negative subproblem cost to converge accurately
    const explicitMaster = new Model("ExplicitNegThetaMaster");
    const ye = explicitMaster.binary("ye");
    const theta = explicitMaster.continuous("theta", { lb: -200 });
    explicitMaster.objective(minimize(expr`10 * ${ye} + ${theta}`));

    const res = await explicitMaster.solveBenders({
      theta,
      subproblem: () => {
        const sub = new Model("NegativeCostSubExplicit");
        const x = sub.continuous("x", { lb: 0 });
        sub.objective(minimize(expr`-20 * ${x}`));
        sub.link(expr`${x} <= 5 * ${ye} + 2`);
        return sub;
      },
    });
    // ye=1 => x<=7 => sub=-140, total = 10 - 140 = -130 (vs ye=0 => x<=2 => sub=-40, total=-40)
    expect(res.status).toBe("Optimal");
    expect(res.objectiveValue).toBeCloseTo(-130, 4);
    expect(Math.round(res.values.ye)).toBe(1);

    // 4. Caller-defined __benders_theta with negative lb detected automatically must NOT be rejected as auto-created lb:0
    const predefMaster = new Model("PredefinedBendersThetaMaster");
    const predefTheta = predefMaster.continuous("__benders_theta", { lb: -200 });
    predefMaster.objective(minimize(predefTheta));

    const predefRes = await predefMaster.solveBenders({
      subproblem: () => {
        const sub = new Model("PredefSub");
        const x = sub.continuous("x", { lb: 0 });
        sub.constraint(expr`${x} <= 5`, "cap");
        sub.objective(minimize(expr`-20 * ${x}`));
        return sub;
      },
    });
    expect(predefRes.status).toBe("Optimal");
    expect(predefRes.objectiveValue).toBeCloseTo(-100, 4);
  });

  it("does not fall back to final master state as an incumbent when master fails (Infeasible)", async () => {
    const master = new Model("InfeasibleMasterBenders");
    const x = master.continuous("x", { lb: 10, ub: 20 });
    // Pre-populate stale value on variable to verify it is NOT leaked when master is infeasible
    x.value = 15;
    master.constraint(expr`${x} <= 5`, "contradictory");
    master.objective(minimize(x));

    const res = await solveBenders({
      master,
      subproblem: () => null,
    });

    expect(res.status).toBe("Infeasible");
    expect(res.objectiveValue).toBeNull();
    expect(res.values).toEqual({});
  });

  it("achieves HiGHS/GLPK backend parity for automatic Phase-I feasibility and optimality cuts", async () => {
    const master = new Model("GlpkAutoFeasCutMaster");
    const y1 = master.binary("y1");
    const y2 = master.binary("y2");
    master.objective(minimize(expr`100 * ${y1} + 120 * ${y2}`));

    const cutKinds: string[] = [];
    const res = await master.solveBenders({
      solver: "glpk",
      onIteration: (info) => {
        for (const c of info.proposedCuts) cutKinds.push(c.kind);
      },
      subproblem: () => {
        const sub = new Model("GlpkTransportSub");
        const x11 = sub.continuous("x11", { lb: 0 });
        const x12 = sub.continuous("x12", { lb: 0 });
        const x13 = sub.continuous("x13", { lb: 0 });
        const x21 = sub.continuous("x21", { lb: 0 });
        const x22 = sub.continuous("x22", { lb: 0 });
        const x23 = sub.continuous("x23", { lb: 0 });
        sub.objective(
          minimize(
            expr`2 * ${x11} + 5 * ${x12} + 3 * ${x13} + 4 * ${x21} + 2 * ${x22} + 4 * ${x23}`
          )
        );
        sub.constraint(expr`${x11} + ${x21} >= 30`, "dem_C1");
        sub.constraint(expr`${x12} + ${x22} >= 25`, "dem_C2");
        sub.constraint(expr`${x13} + ${x23} >= 20`, "dem_C3");
        sub.link(expr`${x11} + ${x12} + ${x13} <= 50 * ${y1}`);
        sub.link(expr`${x21} + ${x22} + ${x23} <= 60 * ${y2}`);
        return sub;
      },
    });

    expect(res.status).toBe("Optimal");
    expect(res.objectiveValue).toBeCloseTo(390, 4);
    expect(cutKinds).toContain("feasibility");
    expect(cutKinds).toContain("optimality");
    expect(Math.round(res.values.y1)).toBe(1);
    expect(Math.round(res.values.y2)).toBe(1);
  });
});
