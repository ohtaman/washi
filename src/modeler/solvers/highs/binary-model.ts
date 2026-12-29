import type { Var } from "../../variable.js";
import type { QuadExpr } from "../../quad-expr.js";
import type { SolveModelData } from "../types.js";
import { validateVarBounds } from "../../validation.js";
import { HIGHS_CONSTANTS, type HighsBinaryModelPayload } from "./driver.js";

const QUAD_EXPR_BRAND = Symbol.for("washi.QuadExpr");

function isQuadExpr(value: unknown): value is QuadExpr {
  if (typeof value !== "object" || value === null) return false;
  if (Reflect.get(value, QUAD_EXPR_BRAND) === true) return true;
  const candidate = value as {
    kind?: unknown;
    quadTerms?: unknown;
    linearTerms?: unknown;
  };
  return (
    candidate.kind === "quadratic" &&
    candidate.quadTerms instanceof Map &&
    candidate.linearTerms instanceof Map
  );
}

/**
 * Builds a binary CSR + triangular-CSC Hessian payload directly from `SolveModelData`
 * for `Highs_passModel`, completely bypassing CPLEX LP text serialization and parsing.
 */
export function buildHighsBinaryModel(
  modelData: SolveModelData,
  options?: { relax?: boolean }
): HighsBinaryModelPayload {
  const relax = options?.relax === true;
  const variables = modelData.variables || [];
  const constraints = modelData.constraints || [];
  const objective = modelData.objective;

  if (
    objective &&
    typeof objective.hasNonlinearTerms === "function" &&
    objective.hasNonlinearTerms()
  ) {
    throw new Error(
      "buildHighsBinaryModel() received an unlowered nonlinear objective (max/min/abs/at). Lower via linearizeModelForMip() first."
    );
  }

  const rawConstant = objective?.constant ?? 0;
  if (typeof rawConstant !== "number" || !Number.isFinite(rawConstant)) {
    throw new Error(
      `Solver "HiGHS" encountered non-finite objective constant: ${String(rawConstant)}.`
    );
  }
  const offset = rawConstant === 0 ? 0 : rawConstant;

  const numCol = variables.length;
  const numRow = constraints.length;

  const varToIdx = new Map<Var, number>();
  const colCost = new Float64Array(numCol);
  const colLower = new Float64Array(numCol);
  const colUpper = new Float64Array(numCol);

  let hasDiscrete = false;
  for (let j = 0; j < numCol; j++) {
    const v = variables[j];
    validateVarBounds(v);
    varToIdx.set(v, j);
    if (!relax && v.type === "Binary") {
      colLower[j] = Math.max(0, v.lb);
      colUpper[j] = Math.min(1, v.ub);
      hasDiscrete = true;
    } else {
      colLower[j] = v.lb;
      colUpper[j] = v.ub;
      if (!relax && v.type === "Integer") {
        hasDiscrete = true;
      }
    }
  }

  let integrality: Int32Array | null = null;
  if (hasDiscrete) {
    integrality = new Int32Array(numCol);
    for (let j = 0; j < numCol; j++) {
      const t = variables[j].type;
      integrality[j] =
        t === "Integer" || t === "Binary"
          ? HIGHS_CONSTANTS.varType.integer
          : HIGHS_CONSTANTS.varType.continuous;
    }
  }

  // Linear objective coefficients
  if (objective) {
    const linTerms = isQuadExpr(objective) ? objective.linearTerms : objective.terms;
    if (linTerms) {
      for (const [v, coeff] of linTerms) {
        if (coeff === 0) continue;
        if (typeof coeff !== "number" || !Number.isFinite(coeff)) {
          throw new Error(
            `Solver "HiGHS" encountered non-finite objective coefficient for variable "${v.name}": ${String(coeff)}.`
          );
        }
        const idx = varToIdx.get(v);
        if (idx === undefined) {
          throw new Error(
            `Objective references variable "${v.name}" which is not registered in the model.`
          );
        }
        colCost[idx] += coeff;
      }
    }
  }

  // Quadratic Hessian (lower triangular CSC: column c stores rows r >= c).
  // HiGHS optimizes c^T x + (1/2) x^T Q x, so diagonal term c*x_i^2 maps to Q_{ii} = 2*c
  // and off-diagonal term c*x_i*x_j (i != j) maps to Q_{max(i,j), min(i,j)} = c.
  let qNumNz = 0;
  let qStart = new Int32Array(0);
  let qIndex = new Int32Array(0);
  let qValue = new Float64Array(0);

  if (objective && isQuadExpr(objective) && objective.quadTerms.size > 0) {
    const colBuckets: Array<Map<number, number> | null> = new Array(numCol).fill(null);
    for (const term of objective.quadTerms.values()) {
      if (term.coeff === 0) continue;
      if (typeof term.coeff !== "number" || !Number.isFinite(term.coeff)) {
        throw new Error(
          `Solver "HiGHS" encountered non-finite quadratic coefficient: ${String(term.coeff)}.`
        );
      }
      const idx1 = varToIdx.get(term.var1);
      const idx2 = varToIdx.get(term.var2);
      if (idx1 === undefined || idx2 === undefined) {
        throw new Error(
          `Quadratic objective references a variable not registered in the model.`
        );
      }
      const col = idx1 <= idx2 ? idx1 : idx2;
      const row = idx1 <= idx2 ? idx2 : idx1;
      const scaled = col === row ? 2 * term.coeff : term.coeff;
      let bucket = colBuckets[col];
      if (!bucket) {
        bucket = new Map<number, number>();
        colBuckets[col] = bucket;
      }
      const next = (bucket.get(row) ?? 0) + scaled;
      if (next === 0) {
        bucket.delete(row);
      } else {
        bucket.set(row, next);
      }
    }

    for (let c = 0; c < numCol; c++) {
      const bucket = colBuckets[c];
      if (bucket) qNumNz += bucket.size;
    }

    if (qNumNz > 0) {
      qStart = new Int32Array(numCol);
      qIndex = new Int32Array(qNumNz);
      qValue = new Float64Array(qNumNz);
      let cursor = 0;
      for (let c = 0; c < numCol; c++) {
        qStart[c] = cursor;
        const bucket = colBuckets[c];
        if (!bucket || bucket.size === 0) continue;
        const sortedRows = Array.from(bucket.keys()).sort((a, b) => a - b);
        for (const r of sortedRows) {
          qIndex[cursor] = r;
          qValue[cursor] = bucket.get(r)!;
          cursor++;
        }
      }
    }
  }

  // Constraint matrix in CSR format (kHighsMatrixFormatRowwise = 2)
  const rowLower = new Float64Array(numRow);
  const rowUpper = new Float64Array(numRow);

  let numNz = 0;
  for (let i = 0; i < numRow; i++) {
    const c = constraints[i];
    if (c.sense === "!=" || c.lhs.hasNonlinearTerms()) {
      throw new Error(
        `buildHighsBinaryModel() received unlowered constraint "${c.name}" (${c.sense === "!=" ? "discrete !=" : "nonlinear max/min/abs/at"}). Lower via linearizeModelForMip() first.`
      );
    }
    for (const [, coeff] of c.lhs.terms) {
      if (coeff !== 0) numNz++;
    }
  }

  const aStart = new Int32Array(numRow);
  const aIndex = new Int32Array(numNz);
  const aValue = new Float64Array(numNz);

  let aCursor = 0;
  for (let i = 0; i < numRow; i++) {
    const c = constraints[i];
    const lhsConst = c.lhs.constant || 0;
    const effectiveRhs = c.rhs - lhsConst;
    if (!Number.isFinite(effectiveRhs)) {
      throw new Error(
        `Solver "HiGHS" encountered non-finite RHS on constraint "${c.name}": ${String(effectiveRhs)}.`
      );
    }
    if (c.sense === "<=") {
      rowLower[i] = -Infinity;
      rowUpper[i] = effectiveRhs;
    } else if (c.sense === ">=") {
      rowLower[i] = effectiveRhs;
      rowUpper[i] = Infinity;
    } else {
      rowLower[i] = effectiveRhs;
      rowUpper[i] = effectiveRhs;
    }

    aStart[i] = aCursor;
    const entries: Array<[number, number]> = [];
    for (const [v, coeff] of c.lhs.terms) {
      if (coeff === 0) continue;
      if (typeof coeff !== "number" || !Number.isFinite(coeff)) {
        throw new Error(
          `Solver "HiGHS" encountered non-finite coefficient on constraint "${c.name}" for variable "${v.name}": ${String(coeff)}.`
        );
      }
      const colIdx = varToIdx.get(v);
      if (colIdx === undefined) {
        throw new Error(
          `Constraint "${c.name}" references variable "${v.name}" which is not registered in the model.`
        );
      }
      entries.push([colIdx, coeff]);
    }
    if (entries.length > 1) {
      entries.sort((a, b) => a[0] - b[0]);
    }
    for (let k = 0; k < entries.length; k++) {
      aIndex[aCursor] = entries[k][0];
      aValue[aCursor] = entries[k][1];
      aCursor++;
    }
  }

  const sense =
    modelData.sense && modelData.sense.toLowerCase() === "maximize"
      ? HIGHS_CONSTANTS.objSense.maximize
      : HIGHS_CONSTANTS.objSense.minimize;

  return {
    numCol,
    numRow,
    numNz,
    qNumNz,
    aFormat: HIGHS_CONSTANTS.matrixFormat.rowwise,
    qFormat: qNumNz > 0 ? HIGHS_CONSTANTS.hessianFormat.triangular : 0,
    sense,
    offset,
    colCost,
    colLower,
    colUpper,
    rowLower,
    rowUpper,
    aStart,
    aIndex,
    aValue,
    qStart,
    qIndex,
    qValue,
    integrality,
  };
}

/**
 * Collects unique underlying `ArrayBuffer` instances from a `HighsBinaryModelPayload`
 * (and optional warm-start typed arrays) for zero-copy `Worker.postMessage(msg, transferables)`.
 */
export function collectHighsBinaryTransferables(
  payload: HighsBinaryModelPayload,
  extraArrays?: Array<ArrayBufferView | null | undefined>
): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  const add = (view: ArrayBufferView | null | undefined) => {
    if (!view || view.byteLength === 0) return;
    if (view.buffer instanceof ArrayBuffer) {
      seen.add(view.buffer);
    }
  };
  add(payload.colCost);
  add(payload.colLower);
  add(payload.colUpper);
  add(payload.rowLower);
  add(payload.rowUpper);
  add(payload.aStart);
  add(payload.aIndex);
  add(payload.aValue);
  add(payload.qStart);
  add(payload.qIndex);
  add(payload.qValue);
  add(payload.integrality);
  if (extraArrays) {
    for (const arr of extraArrays) {
      add(arr);
    }
  }
  return Array.from(seen);
}
