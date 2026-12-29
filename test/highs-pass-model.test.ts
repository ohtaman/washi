import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Model,
  expr,
  minimize,
  maximize,
  generateLpString,
} from "../src/index.js";
import {
  HighsSolver,
  HIGHS_CONSTANTS,
  buildHighsBinaryModel,
  collectHighsBinaryTransferables,
  getHighs,
  solveBinary,
  solveLpWithHighs,
} from "../src/modeler/solvers/highs/index.js";

describe("HiGHS Direct Binary PassModel & Incremental/Diagnostic C APIs (Issue #515)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("1. Direct Highs_passModel parity vs LP-string Highs_readModel", () => {
    it("matches LP-string solve on LP with <=, >=, ==, free vars, duals, reduced costs, slacks, and offset", async () => {
      const m = new Model("LpParity");
      const x = m.continuous("x", { lb: 0, ub: 10 });
      const y = m.continuous("y", { lb: -Infinity, ub: Infinity });
      const z = m.continuous("z", { lb: 1, ub: 5 });
      const obj = expr`3 * ${x} - 2 * ${y} + 4 * ${z} + 12.5`;
      m.objective(minimize(obj));
      const c1 = m.constraint(expr`${x} + ${y} <= 6`, "cap");
      const c2 = m.constraint(expr`${x} + ${z} >= 3`, "min_req");
      const c3 = m.constraint(expr`${y} + ${z} == 4`, "balance");

      const modelData = {
        name: m.name,
        sense: "Minimize" as const,
        objective: obj,
        constraints: [c1, c2, c3],
        variables: [x, y, z],
      };

      const solver = new HighsSolver();
      const binRes = await solver.solve(modelData);
      const lpExport = generateLpString(modelData);
      const lpRes = await solver.solve(modelData, lpExport);

      expect(binRes.status).toBe("Optimal");
      expect(lpRes.status).toBe("Optimal");
      expect(binRes.objectiveValue).toBeCloseTo(lpRes.objectiveValue!, 9);
      for (const v of [x, y, z]) {
        expect(binRes.values[v.name]).toBeCloseTo(lpRes.values[v.name], 9);
        expect(binRes.reducedCosts[v.name]).toBeCloseTo(lpRes.reducedCosts[v.name], 9);
      }
      for (const c of [c1, c2, c3]) {
        expect(binRes.duals[c.name]).toBeCloseTo(lpRes.duals[c.name], 9);
        expect(binRes.slacks[c.name]).toBeCloseTo(lpRes.slacks[c.name], 9);
      }
    });

    it("matches LP-string solve on MIP (Binary + Integer + Continuous), relax: true, and warm starts", async () => {
      const m = new Model("MipParity");
      const b = m.binary("b", { initialValue: 1 });
      const k = m.integer("k", { lb: 0, ub: 5, initialValue: 2 });
      const c = m.continuous("c", { lb: 0, ub: 10 });
      const obj = expr`7 * ${b} + 5 * ${k} + 1.5 * ${c} - 3`;
      m.objective(maximize(obj));
      const c1 = m.constraint(expr`2 * ${b} + 3 * ${k} + ${c} <= 11`, "budget");
      const c2 = m.constraint(expr`${k} <= 3 * ${b} + 1`, "link");

      const status = await m.solve("highs");
      expect(status).toBe("Optimal");
      const binObj = m.objectiveValue!;
      expect(m.verify().valid).toBe(true);

      // Compare against explicit LP path
      const solver = new HighsSolver();
      const modelData = {
        name: m.name,
        sense: "Maximize" as const,
        objective: obj,
        constraints: [c1, c2],
        variables: [b, k, c],
      };
      const lpRes = await solver.solve(modelData, generateLpString(modelData));
      expect(binObj).toBeCloseTo(lpRes.objectiveValue!, 9);

      // LP relaxation via binary path
      const relaxStatus = await m.relax("highs");
      expect(relaxStatus).toBe("Optimal");
      const relaxLpRes = await solver.solve(
        modelData,
        generateLpString(modelData, { relax: true }),
        { relax: true }
      );
      expect(m.objectiveValue).toBeCloseTo(relaxLpRes.objectiveValue!, 9);
    });

    it("matches LP-string solve on convex QP (minimize PSD and maximize NSD with diagonal & off-diagonal Hessian)", async () => {
      // Minimize x^2 + 2*y^2 + x*y - 4*x - 6*y + 10 subject to x + y >= 2, x,y >= 0
      const mMin = new Model("MinQP");
      const x = mMin.continuous("x", { lb: 0 });
      const y = mMin.continuous("y", { lb: 0 });
      const minObj = expr`${x}^2 + 2 * ${y}^2 + ${x} * ${y} - 4 * ${x} - 6 * ${y} + 10`;
      mMin.objective(minimize(minObj));
      const c1 = mMin.constraint(expr`${x} + ${y} >= 2`, "sum_lb");

      const minData = {
        name: mMin.name,
        sense: "Minimize" as const,
        objective: minObj,
        constraints: [c1],
        variables: [x, y],
      };
      const solver = new HighsSolver();
      const binMin = await solver.solve(minData);
      const lpMin = await solver.solve(minData, generateLpString(minData));
      expect(binMin.status).toBe("Optimal");
      expect(binMin.objectiveValue).toBeCloseTo(lpMin.objectiveValue!, 7);
      expect(binMin.values.x).toBeCloseTo(lpMin.values.x, 6);
      expect(binMin.values.y).toBeCloseTo(lpMin.values.y, 6);

      // Maximize -x^2 - y^2 - 0.5*x*y + 6*x + 4*y + 5 subject to x + y <= 4, x,y >= 0
      const mMax = new Model("MaxQP");
      const u = mMax.continuous("u", { lb: 0 });
      const v = mMax.continuous("v", { lb: 0 });
      const maxObj = expr`-${u}^2 - ${v}^2 - 0.5 * ${u} * ${v} + 6 * ${u} + 4 * ${v} + 5`;
      mMax.objective(maximize(maxObj));
      const c2 = mMax.constraint(expr`${u} + ${v} <= 4`, "sum_ub");

      const maxData = {
        name: mMax.name,
        sense: "Maximize" as const,
        objective: maxObj,
        constraints: [c2],
        variables: [u, v],
      };
      const binMax = await solver.solve(maxData);
      const lpMax = await solver.solve(maxData, generateLpString(maxData));
      expect(binMax.status).toBe("Optimal");
      expect(binMax.objectiveValue).toBeCloseTo(lpMax.objectiveValue!, 7);
      expect(binMax.values.u).toBeCloseTo(lpMax.values.u, 6);
      expect(binMax.values.v).toBeCloseTo(lpMax.values.v, 6);
    });

    it("preserves full IEEE-754 double precision and special-character / __proto__ names without LP escaping", async () => {
      const m = new Model("PrecisionAndNames");
      const coeff = 1 / 3 + 1e-12;
      const vProto = m.continuous("__proto__", { lb: 0, ub: 3 });
      const vSpecial = m.continuous("x[0, 1] (USD/h) 日本語", { lb: 0, ub: 2 });
      m.objective(maximize(expr`${coeff} * ${vProto} + ${Math.PI} * ${vSpecial}`));
      const cSpecial = m.constraint(expr`${vProto} + ${vSpecial} <= 4`, "制約[A/B] __proto__");

      const status = await m.solve("highs");
      expect(status).toBe("Optimal");
      expect(vSpecial.value).toBeCloseTo(2, 9);
      expect(vProto.value).toBeCloseTo(2, 9);
      expect(m.objectiveValue).toBeCloseTo(2 * coeff + 2 * Math.PI, 12);
      expect(cSpecial.dual).toBeCloseTo(coeff, 10);
      expect(cSpecial.slack).toBeCloseTo(0, 9);
    });

    it("keeps toLpString() and raw solveLpWithHighs() intact", async () => {
      const m = new Model("LegacyLp");
      const x = m.continuous("x", { lb: 0, ub: 5 });
      m.objective(maximize(expr`2 * ${x}`));
      const lpStr = m.toLpString();
      expect(lpStr).toContain("Maximize");
      const { result } = await solveLpWithHighs(lpStr);
      expect(result.Status).toBe("Optimal");
      expect(result.ObjectiveValue).toBeCloseTo(10, 9);
    });
  });

  describe("2. Incremental modification, basis warm-starting, and Farkas/primal rays", () => {
    it("supports in-place cost, bound, sense, coefficient, row, and column mutations + basis warm-start", async () => {
      const highs = await getHighs();

      // Initial LP: min 2*x0 + 3*x1 s.t. x0 + x1 >= 4, x0, x1 >= 0 -> opt x=(4,0), obj=8
      const basePayload = {
        numCol: 2,
        numRow: 1,
        numNz: 2,
        qNumNz: 0,
        aFormat: HIGHS_CONSTANTS.matrixFormat.rowwise,
        qFormat: 0,
        sense: HIGHS_CONSTANTS.objSense.minimize,
        offset: 0,
        colCost: new Float64Array([2, 3]),
        colLower: new Float64Array([0, 0]),
        colUpper: new Float64Array([Infinity, Infinity]),
        rowLower: new Float64Array([4]),
        rowUpper: new Float64Array([Infinity]),
        aStart: new Int32Array([0]),
        aIndex: new Int32Array([0, 1]),
        aValue: new Float64Array([1, 1]),
        qStart: new Int32Array(0),
        qIndex: new Int32Array(0),
        qValue: new Float64Array(0),
        integrality: null,
      };

      highs.withBinaryModel(
        basePayload,
        (hm) => {
          hm.run();
          expect(hm.getModelStatus()).toBe(HIGHS_CONSTANTS.modelStatus.optimal);
          expect(hm.getObjectiveValue()).toBeCloseTo(8, 9);

          // Extract basis and re-apply after modifying row bound (RHS 4 -> 6)
          const basis = hm.getBasis();
          expect(basis.colStatus).toHaveLength(2);
          expect(basis.rowStatus).toHaveLength(1);

          hm.changeRowBounds(0, 6, Infinity);
          hm.setBasis(basis.colStatus, basis.rowStatus);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(12, 9);

          // changeColCost: make x1 cheaper (cost 1) -> opt x=(0,6), obj=6
          hm.changeColCost(1, 1);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(6, 9);

          // changeColsCostBySet: swap back -> x0=1, x1=5 -> opt x=(6,0), obj=6
          hm.changeColsCostBySet([0, 1], [1, 5]);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(6, 9);

          // changeColBounds & changeColsBoundsBySet: cap x0 <= 2 -> x=(2,4), obj=2+20=22
          hm.changeColBounds(0, 0, 2);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(22, 9);

          hm.changeColsBoundsBySet([0, 1], [0, 0], [3, Infinity]);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(18, 9);

          // changeRowsBoundsBySet: row0 >= 5 -> x=(3,2), obj=3+10=13
          hm.changeRowsBoundsBySet([0], [5], [Infinity]);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(13, 9);

          // addRows: add x1 >= 3 -> x=(2,3), obj=2+15=17
          hm.addRows([3], [Infinity], [0], [1], [1]);
          expect(hm.getDimensions().numRows).toBe(2);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(17, 9);

          // addCols: add cheap column x2 with cost 0.5, coeff 1 in row 0 -> x=(0,3,2), obj=15+1=16
          hm.addCols([0.5], [0], [Infinity], [0], [0], [1]);
          expect(hm.getDimensions().numCols).toBe(3);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(16, 9);

          // changeCoeff: boost x2 coeff in row 0 from 1 to 2 -> x=(0,3,1), obj=15+0.5=15.5
          hm.changeCoeff(0, 2, 2);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(15.5, 9);

          // deleteColsBySet & deleteRowsBySet: remove x2 and row1 -> back to x0+x1>=5, x0<=3 -> x=(3,2), obj=13
          hm.deleteColsBySet([2]);
          hm.deleteRowsBySet([1]);
          expect(hm.getDimensions()).toEqual({ numCols: 2, numRows: 1 });
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(13, 9);

          // changeObjectiveSense: maximize with upper bounds x0<=3, x1<=4 -> 1*3 + 5*4 = 23
          hm.changeColBounds(1, 0, 4);
          hm.changeObjectiveSense(HIGHS_CONSTANTS.objSense.maximize);
          hm.run();
          expect(hm.getObjectiveValue()).toBeCloseTo(23, 9);
        },
        { output_flag: false }
      );
    });

    it("extracts Farkas dual ray on an infeasible LP and primal ray on an unbounded LP", async () => {
      const highs = await getHighs();

      // Infeasible LP: min x0 s.t. x0 >= 5 and x0 <= 2, x0 >= 0 (presolve off so simplex yields dual ray)
      const infeasPayload = {
        numCol: 1,
        numRow: 2,
        numNz: 2,
        qNumNz: 0,
        aFormat: HIGHS_CONSTANTS.matrixFormat.rowwise,
        qFormat: 0,
        sense: HIGHS_CONSTANTS.objSense.minimize,
        offset: 0,
        colCost: new Float64Array([1]),
        colLower: new Float64Array([0]),
        colUpper: new Float64Array([Infinity]),
        rowLower: new Float64Array([5, -Infinity]),
        rowUpper: new Float64Array([Infinity, 2]),
        aStart: new Int32Array([0, 1]),
        aIndex: new Int32Array([0, 0]),
        aValue: new Float64Array([1, 1]),
        qStart: new Int32Array(0),
        qIndex: new Int32Array(0),
        qValue: new Float64Array(0),
        integrality: null,
      };

      highs.withBinaryModel(
        infeasPayload,
        (hm) => {
          hm.run();
          expect(hm.getModelStatus()).toBe(HIGHS_CONSTANTS.modelStatus.infeasible);
          const { hasDualRay, dualRayValue } = hm.getDualRay();
          expect(hasDualRay).toBe(true);
          expect(dualRayValue).toHaveLength(2);
          // Opposite signs on row 0 (>= 5) and row 1 (<= 2) certify infeasibility
          expect(Math.abs(dualRayValue[0]) + Math.abs(dualRayValue[1])).toBeGreaterThan(0);
        },
        { output_flag: false, presolve: "off" }
      );

      // Unbounded LP: min -x0 s.t. x0 - x1 <= 1, x0, x1 >= 0 -> ray d = (1, 1) has c^T d = -1 < 0
      const unboundedPayload = {
        numCol: 2,
        numRow: 1,
        numNz: 2,
        qNumNz: 0,
        aFormat: HIGHS_CONSTANTS.matrixFormat.rowwise,
        qFormat: 0,
        sense: HIGHS_CONSTANTS.objSense.minimize,
        offset: 0,
        colCost: new Float64Array([-1, 0]),
        colLower: new Float64Array([0, 0]),
        colUpper: new Float64Array([Infinity, Infinity]),
        rowLower: new Float64Array([-Infinity]),
        rowUpper: new Float64Array([1]),
        aStart: new Int32Array([0]),
        aIndex: new Int32Array([0, 1]),
        aValue: new Float64Array([1, -1]),
        qStart: new Int32Array(0),
        qIndex: new Int32Array(0),
        qValue: new Float64Array(0),
        integrality: null,
      };

      highs.withBinaryModel(
        unboundedPayload,
        (hm) => {
          hm.run();
          expect(hm.getModelStatus()).toBe(HIGHS_CONSTANTS.modelStatus.unbounded);
          const { hasPrimalRay, primalRayValue } = hm.getPrimalRay();
          expect(hasPrimalRay).toBe(true);
          expect(primalRayValue).toHaveLength(2);
          // Recession direction d satisfies d0 >= 0, d1 >= 0, d0 - d1 <= 0, and -d0 < 0
          expect(primalRayValue[0]).toBeGreaterThan(0);
          expect(primalRayValue[1]).toBeGreaterThanOrEqual(primalRayValue[0] - 1e-6);
        },
        { output_flag: false, presolve: "off" }
      );
    });
  });

  describe("3. Zero-copy Transferable ArrayBuffer worker transport", () => {
    it("collects unique Transferable ArrayBuffers for binary model payloads and warm starts", () => {
      const m = new Model("TransferCheck");
      const x = m.binary("x");
      const y = m.continuous("y", { lb: 0, ub: 5 });
      const obj = expr`${x}^2 + 2 * ${y}`;
      m.objective(minimize(obj));
      const c1 = m.constraint(expr`${x} + ${y} >= 1`, "c1");

      const payload = buildHighsBinaryModel({
        name: m.name,
        sense: "Minimize",
        objective: obj,
        constraints: [c1],
        variables: [x, y],
      });
      const initIndices = new Int32Array([0]);
      const initValues = new Float64Array([1]);
      const transfers = collectHighsBinaryTransferables(payload, [initIndices, initValues]);

      expect(transfers.length).toBeGreaterThanOrEqual(10);
      expect(transfers).toContain(payload.colCost.buffer);
      expect(transfers).toContain(payload.aValue.buffer);
      expect(transfers).toContain(payload.qValue.buffer);
      expect(transfers).toContain(payload.integrality!.buffer);
      expect(transfers).toContain(initIndices.buffer);
      expect(transfers).toContain(initValues.buffer);
      // Every buffer appears at most once
      expect(new Set(transfers).size).toBe(transfers.length);
    });

    it("transfers ArrayBuffers when dispatching solveBinary({ useWorker: true })", async () => {
      const posted: Array<{ msg: any; transfers?: Transferable[] }> = [];

      class FakeWorker {
        onmessage: ((e: MessageEvent) => void) | null = null;
        onerror: ((e: any) => void) | null = null;
        onmessageerror: ((e: any) => void) | null = null;
        postMessage(msg: any, transfers?: Transferable[]) {
          posted.push({ msg, transfers });
          if (msg.type === "SOLVE_BINARY") {
            queueMicrotask(() => {
              this.onmessage?.({
                data: {
                  type: "SOLVE_SUCCESS",
                  id: msg.id,
                  runTime: 0.002,
                  result: {
                    Status: "Optimal",
                    StatusCode: 7,
                    HasPrimalSolution: true,
                    HasDualSolution: true,
                    IsMip: false,
                    ObjectiveValue: 10,
                    ObjectiveOffsetApplied: true,
                    colValue: new Float64Array([5]),
                    colDual: new Float64Array([0]),
                    rowValue: new Float64Array([5]),
                    rowDual: new Float64Array([2]),
                  },
                },
              } as MessageEvent);
            });
          }
        }
        terminate() {}
      }

      vi.resetModules();
      vi.doMock("../src/modeler/solvers/highs/worker-factory.js", () => ({
        createHighsWorker: () => new FakeWorker() as unknown as Worker,
      }));
      const prevWorker = (globalThis as any).Worker;
      const prevWindow = (globalThis as any).window;
      (globalThis as any).Worker = FakeWorker;
      (globalThis as any).window = {};
      try {
        const wc = await import("../src/modeler/solvers/highs/worker-client.js");
        const m = new Model("WorkerTransfer");
        const x = m.continuous("x", { lb: 0, ub: 5 });
        const obj = expr`2 * ${x}`;
        m.objective(maximize(obj));
        const c1 = m.constraint(expr`${x} <= 5`, "ub");

        const payload = buildHighsBinaryModel({
          name: m.name,
          sense: "Maximize",
          objective: obj,
          constraints: [c1],
          variables: [x],
        });

        const { result } = await wc.solveBinary(payload, { useWorker: true });
        expect(result.Status).toBe("Optimal");
        expect(result.ObjectiveValue).toBe(10);
        expect(result.colValue[0]).toBe(5);
        expect(posted).toHaveLength(1);
        expect(posted[0].msg.type).toBe("SOLVE_BINARY");
        expect(Array.isArray(posted[0].transfers)).toBe(true);
        expect(posted[0].transfers).toContain(payload.colCost.buffer);
        expect(posted[0].transfers).toContain(payload.aValue.buffer);
      } finally {
        (globalThis as any).Worker = prevWorker;
        (globalThis as any).window = prevWindow;
        vi.doUnmock("../src/modeler/solvers/highs/worker-factory.js");
        vi.resetModules();
      }
    });
  });
});
