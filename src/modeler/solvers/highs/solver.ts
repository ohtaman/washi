import type { Solver, SolverOptions, SolverResult, SolveModelData } from "../types.js";
import {
  isLpExportResult,
  type LpModelData,
  type LpExportResult,
} from "../../lp-writer.js";
import type { SolverStatus, TerminationStatus } from "../../types.js";
import { normalizeVarInitialValue, validateVarBounds } from "../../validation.js";
import { validateHighsOptions, type HighsBinaryInitialSolution } from "./loader.js";
import { buildHighsBinaryModel } from "./binary-model.js";
import { solveBinary, solveLp } from "./worker-client.js";

/**
 * Map a raw HiGHS model status string or status code to WaSHI's standardized TerminationStatus.
 */
export function mapHighsTerminationStatus(
  rawStatus: unknown,
  statusCode?: number
): TerminationStatus {
  if (typeof statusCode === "number") {
    switch (statusCode) {
      case 0:
        return "NotSolved";
      case 1:
      case 2:
      case 3:
      case 4:
      case 5:
        return "Error";
      case 6:
        return "Unknown";
      case 7:
        return "Optimal";
      case 8:
        return "Infeasible";
      case 9:
        return "InfeasibleOrUnbounded";
      case 10:
        return "Unbounded";
      case 11:
        return "ObjectiveBound";
      case 12:
        return "ObjectiveTarget";
      case 13:
        return "TimeLimit";
      case 14:
        return "IterationLimit";
      case 15:
        return "Unknown";
      case 16:
        return "SolutionLimit";
      case 17:
        return "Interrupted";
      case 18:
        return "MemoryLimit";
    }
  }

  if (typeof rawStatus !== "string") {
    return "Unknown";
  }
  const normalized = rawStatus.trim();
  if (!normalized) {
    return "Unknown";
  }

  switch (normalized) {
    case "Optimal":
      return "Optimal";
    case "Infeasible":
      return "Infeasible";
    case "Unbounded":
      return "Unbounded";
    case "Primal infeasible or unbounded":
    case "InfeasibleOrUnbounded":
      return "InfeasibleOrUnbounded";
    case "Time limit reached":
    case "TimeLimit":
      return "TimeLimit";
    case "Iteration limit reached":
    case "IterationLimit":
      return "IterationLimit";
    case "Solution limit reached":
    case "SolutionLimit":
      return "SolutionLimit";
    case "Memory limit reached":
    case "MemoryLimit":
      return "MemoryLimit";
    case "Bound on objective reached":
    case "ObjectiveBound":
      return "ObjectiveBound";
    case "Target for objective reached":
    case "ObjectiveTarget":
      return "ObjectiveTarget";
    case "Interrupted":
    case "User interrupt":
      return "Interrupted";
    case "Feasible":
      return "Feasible";
    case "Not Set":
      return "NotSolved";
    case "Load error":
    case "Model error":
    case "Presolve error":
    case "Solve error":
    case "Postsolve error":
    case "Error":
      return "Error";
    case "Empty":
    case "Unknown":
      return "Unknown";
  }

  return "Unknown";
}

/**
 * Map a raw HiGHS model status string to WaSHI's standardized SolverStatus.
 * Only verified optimality maps to "Optimal"; missing or unrecognized statuses map to "Unknown".
 */
export function mapHighsStatus(
  rawStatus: unknown,
  statusCode?: number,
  hasPrimalSolution?: boolean
): SolverStatus {
  const term = mapHighsTerminationStatus(rawStatus, statusCode);
  switch (term) {
    case "Optimal":
      return "Optimal";
    case "Infeasible":
      return "Infeasible";
    case "Unbounded":
      return "Unbounded";
    case "TimeLimit":
      return "TimeLimit";
    case "IterationLimit":
      return "IterationLimit";
    case "Feasible":
      return "Feasible";
    case "ObjectiveBound":
    case "ObjectiveTarget":
    case "SolutionLimit":
      return hasPrimalSolution === false ? "Unknown" : "Feasible";
    case "MemoryLimit":
    case "Interrupted":
      return hasPrimalSolution ? "Feasible" : "Unknown";
    case "NotSolved":
      return "NotSolved";
    case "Error":
      return "Error";
    default:
      return "Unknown";
  }
}

/**
 * HiGHS Solver adapter (WebAssembly in Browser / Node.js)
 * High-performance simplex / interior point / branch-and-cut solver.
 */
export class HighsSolver implements Solver {
  public static readonly capabilities = {
    supportsMIP: true,
    supportsQP: true,
    supportsWarmStart: true,
  };
  public readonly name = "HiGHS";
  public readonly version = "1.15.1";
  public readonly capabilities = HighsSolver.capabilities;
  public options: SolverOptions;

  constructor(options: SolverOptions = {}) {
    this.options = options;
  }

  solve(modelData: SolveModelData, options?: SolverOptions): Promise<SolverResult>;
  solve(
    modelData: LpModelData,
    lpResult: LpExportResult,
    options?: SolverOptions
  ): Promise<SolverResult>;
  async solve(
    modelData: SolveModelData,
    optionsOrLpResult: SolverOptions | LpExportResult = {},
    maybeOptions: SolverOptions = {}
  ): Promise<SolverResult> {
    const hasExplicitLp = isLpExportResult(optionsOrLpResult);
    const options: SolverOptions = hasExplicitLp ? maybeOptions : optionsOrLpResult;
    const mergedOptions: SolverOptions = { ...this.options, ...options };
    validateHighsOptions(mergedOptions);

    const rawConstant = modelData.objective?.constant ?? 0;
    if (typeof rawConstant !== "number" || !Number.isFinite(rawConstant)) {
      throw new Error(
        `Solver "${this.name}" encountered non-finite objective constant: ${String(rawConstant)}.`
      );
    }
    const offset = rawConstant === 0 ? 0 : rawConstant;

    for (const v of modelData.variables) {
      validateVarBounds(v);
    }

    const setOwnProperty = (record: Record<string, number>, key: string, value: number) => {
      Object.defineProperty(record, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    };

    const finalizeMetricsAndResult = (
      rawResult: {
        Status?: string;
        StatusCode?: number;
        HasPrimalSolution?: boolean;
        IsMip?: boolean;
        ObjectiveValue?: number;
        ObjectiveOffsetApplied?: boolean;
        MipDualBound?: number;
        MipGap?: number;
      },
      runTime: number,
      populateRecords: (
        valuesRecord: Record<string, number>,
        reducedCostsRecord: Record<string, number>,
        dualsRecord: Record<string, number>,
        slacksRecord: Record<string, number>
      ) => void
    ): SolverResult => {
      const remainingOffset = rawResult?.ObjectiveOffsetApplied ? 0 : offset;

      const terminationStatus = mapHighsTerminationStatus(rawResult?.Status, rawResult?.StatusCode);
      const isMip = mergedOptions.relax
        ? false
        : typeof rawResult?.IsMip === "boolean"
          ? rawResult.IsMip
          : modelData.variables.some((v) => v.type === "Integer" || v.type === "Binary");

      const hasPrimalSolution = rawResult?.HasPrimalSolution === true;
      const status = mapHighsStatus(rawResult?.Status, rawResult?.StatusCode, hasPrimalSolution);

      let objectiveValue: number | null = null;
      if (
        hasPrimalSolution &&
        typeof rawResult?.ObjectiveValue === "number" &&
        Number.isFinite(rawResult.ObjectiveValue)
      ) {
        objectiveValue = rawResult.ObjectiveValue + remainingOffset;
      }

      let objectiveBound: number | undefined;
      let relativeGap: number | undefined;
      let absoluteGap: number | undefined;

      if (typeof rawResult?.MipDualBound === "number" && Number.isFinite(rawResult.MipDualBound)) {
        objectiveBound = rawResult.MipDualBound + remainingOffset;
      } else if (!isMip && terminationStatus === "Optimal" && objectiveValue !== null) {
        objectiveBound = objectiveValue;
      }

      if (objectiveValue !== null && objectiveBound !== undefined && Number.isFinite(objectiveBound)) {
        absoluteGap = Math.abs(objectiveValue - objectiveBound);
      }

      if (
        remainingOffset !== 0 &&
        isMip &&
        objectiveValue !== null &&
        objectiveBound !== undefined &&
        absoluteGap !== undefined
      ) {
        if (absoluteGap === 0) {
          relativeGap = 0;
        } else if (Math.abs(objectiveValue) > 0) {
          const shiftedGap = absoluteGap / Math.abs(objectiveValue);
          relativeGap = Number.isFinite(shiftedGap) ? shiftedGap : undefined;
        } else {
          relativeGap = undefined;
        }
      } else if (typeof rawResult?.MipGap === "number" && Number.isFinite(rawResult.MipGap)) {
        relativeGap = rawResult.MipGap;
      } else if (
        isMip &&
        terminationStatus === "Optimal" &&
        hasPrimalSolution &&
        (absoluteGap === undefined || absoluteGap === 0)
      ) {
        relativeGap = 0;
      }

      if (!hasPrimalSolution) {
        return {
          status,
          terminationStatus,
          hasPrimalSolution: false,
          objectiveValue: null,
          ...(objectiveBound !== undefined ? { objectiveBound } : {}),
          ...(relativeGap !== undefined ? { relativeGap } : {}),
          ...(absoluteGap !== undefined ? { absoluteGap } : {}),
          values: {},
          reducedCosts: {},
          duals: {},
          slacks: {},
          runTime,
          raw: rawResult,
        };
      }

      const valuesRecord: Record<string, number> = {};
      const dualsRecord: Record<string, number> = {};
      const reducedCostsRecord: Record<string, number> = {};
      const slacksRecord: Record<string, number> = {};

      populateRecords(valuesRecord, reducedCostsRecord, dualsRecord, slacksRecord);

      return {
        status,
        terminationStatus,
        hasPrimalSolution: true,
        objectiveValue,
        ...(objectiveBound !== undefined ? { objectiveBound } : {}),
        ...(relativeGap !== undefined ? { relativeGap } : {}),
        ...(absoluteGap !== undefined ? { absoluteGap } : {}),
        values: valuesRecord,
        reducedCosts: reducedCostsRecord,
        duals: dualsRecord,
        slacks: slacksRecord,
        runTime,
        raw: rawResult,
      };
    };

    if (!hasExplicitLp) {
      // Direct binary path via Highs_passModel (no LP text serialization or name lookup)
      const payload = buildHighsBinaryModel(modelData, { relax: mergedOptions.relax });
      const variables = modelData.variables;
      const constraints = modelData.constraints;

      const initIdxList: number[] = [];
      const initValList: number[] = [];
      const optInit = (mergedOptions as SolverOptions & { initialValues?: Record<string, number> })
        .initialValues;

      if (optInit) {
        const varIndexByName = new Map<string, number>();
        for (let j = 0; j < variables.length; j++) {
          varIndexByName.set(variables[j].name, j);
        }
        for (const [colName, val] of Object.entries(optInit)) {
          if (val !== undefined && !varIndexByName.has(colName)) {
            throw new Error(
              `Unknown column "${colName}" in initialValues (column does not exist in the HiGHS model).`
            );
          }
          if (val !== undefined && (typeof val !== "number" || !Number.isFinite(val))) {
            throw new Error(
              `Invalid initial value for column "${colName}": ${String(val)} (must be a finite number).`
            );
          }
        }
      }

      for (let j = 0; j < variables.length; j++) {
        const v = variables[j];
        let initVal = normalizeVarInitialValue(v);
        if (optInit && Object.prototype.hasOwnProperty.call(optInit, v.name)) {
          const override = optInit[v.name];
          if (override !== undefined) {
            initVal = override;
          }
        }
        if (initVal !== undefined) {
          initIdxList.push(j);
          initValList.push(initVal);
        }
      }

      const initialSolution: HighsBinaryInitialSolution | null =
        initIdxList.length > 0
          ? {
              indices: Int32Array.from(initIdxList),
              values: Float64Array.from(initValList),
            }
          : null;

      // Strip name-based initialValues from options passed to binary solver (already converted to index arrays)
      let effectiveOptions: SolverOptions = mergedOptions;
      if ((mergedOptions as Record<string, unknown>).initialValues !== undefined) {
        const { initialValues: _drop, ...rest } = mergedOptions as SolverOptions & {
          initialValues?: Record<string, number>;
        };
        effectiveOptions = rest;
      }

      const { result, runTime } = await solveBinary(payload, effectiveOptions, initialSolution);

      return finalizeMetricsAndResult(
        result,
        runTime,
        (valuesRecord, reducedCostsRecord, dualsRecord, slacksRecord) => {
          const colValue = result.colValue;
          const colDual = result.colDual;
          for (let j = 0; j < variables.length; j++) {
            const v = variables[j];
            if (j < colValue.length && Number.isFinite(colValue[j])) {
              let primal = Math.abs(colValue[j]) < 1e-9 ? 0 : colValue[j];
              if (
                !mergedOptions.relax &&
                (v.type === "Integer" || v.type === "Binary") &&
                Math.abs(primal - Math.round(primal)) <= 1e-5
              ) {
                primal = Math.round(primal) + 0;
              }
              setOwnProperty(valuesRecord, v.name, primal);
            }
            if (j < colDual.length && Number.isFinite(colDual[j])) {
              setOwnProperty(
                reducedCostsRecord,
                v.name,
                Math.abs(colDual[j]) < 1e-9 ? 0 : colDual[j]
              );
            }
          }

          const rowValue = result.rowValue;
          const rowDual = result.rowDual;
          for (let i = 0; i < constraints.length; i++) {
            const c = constraints[i];
            if (i < rowDual.length && Number.isFinite(rowDual[i])) {
              setOwnProperty(dualsRecord, c.name, Math.abs(rowDual[i]) < 1e-9 ? 0 : rowDual[i]);
            }
            if (i < rowValue.length && Number.isFinite(rowValue[i])) {
              const effectiveRhs = c.rhs - (c.lhs.constant || 0);
              const slack = effectiveRhs - rowValue[i];
              setOwnProperty(slacksRecord, c.name, Math.abs(slack) < 1e-9 ? 0 : slack);
            }
          }
        }
      );
    }

    // Explicit LpExportResult path (backwards compatibility & raw LP workflows)
    const lpResult: LpExportResult = optionsOrLpResult;
    const { lpString, nameToVar, nameToConstraint } = lpResult;

    const initialValues: Record<string, number> = Object.create(null);
    let hasInitialValues = false;
    const mappedVars = new Set<any>();
    for (const [colName, v] of nameToVar.entries()) {
      mappedVars.add(v);
      const normalized = normalizeVarInitialValue(v);
      if (normalized !== undefined) {
        initialValues[colName] = normalized;
        hasInitialValues = true;
      }
    }
    for (const v of modelData.variables) {
      if (!mappedVars.has(v)) {
        throw new Error(
          `LP export symbol map (nameToVar) is missing model variable "${v.name}".`
        );
      }
    }

    let effectiveOptions: SolverOptions = mergedOptions;
    if (offset !== 0 || hasInitialValues || effectiveOptions.initialValues !== undefined) {
      effectiveOptions = {
        ...effectiveOptions,
        ...(offset !== 0 ? { objectiveOffset: offset } : {}),
        ...(hasInitialValues ? { initialValues } : {}),
      };
    }

    const { result, runTime } = await solveLp(lpString, effectiveOptions);

    return finalizeMetricsAndResult(
      result,
      runTime,
      (valuesRecord, reducedCostsRecord, dualsRecord, slacksRecord) => {
        if (result.Columns) {
          for (const [colName, colData] of Object.entries(result.Columns)) {
            const v = nameToVar.get(colName);
            if (v) {
              if (typeof colData.Primal === "number" && Number.isFinite(colData.Primal)) {
                let primal = Math.abs(colData.Primal) < 1e-9 ? 0 : colData.Primal;
                if (
                  !mergedOptions.relax &&
                  (v.type === "Integer" || v.type === "Binary") &&
                  Math.abs(primal - Math.round(primal)) <= 1e-5
                ) {
                  primal = Math.round(primal) + 0;
                }
                setOwnProperty(valuesRecord, v.name, primal);
              }
              if (typeof colData.Dual === "number" && Number.isFinite(colData.Dual)) {
                setOwnProperty(
                  reducedCostsRecord,
                  v.name,
                  Math.abs(colData.Dual) < 1e-9 ? 0 : colData.Dual
                );
              }
            }
          }
        }

        if (result.Rows) {
          const rowsList: any[] = Array.isArray(result.Rows)
            ? result.Rows
            : Object.values(result.Rows);
          for (const rowData of rowsList) {
            const rowName = rowData.Name;
            const c = rowName ? nameToConstraint.get(rowName) : undefined;
            if (c) {
              if (typeof rowData.Dual === "number" && Number.isFinite(rowData.Dual)) {
                setOwnProperty(dualsRecord, c.name, Math.abs(rowData.Dual) < 1e-9 ? 0 : rowData.Dual);
              }
              if (typeof rowData.Primal === "number" && Number.isFinite(rowData.Primal)) {
                const slack = c.rhs - rowData.Primal;
                setOwnProperty(slacksRecord, c.name, Math.abs(slack) < 1e-9 ? 0 : slack);
              }
            }
          }
        }
      }
    );
  }
}

/**
 * Short alias for HighsSolver
 */
export const HiGHS = HighsSolver;

import { registerSolver, setDefaultSolver } from "../registry.js";
export function registerHighsSolver(): void {
  registerSolver("highs", (opts) => new HighsSolver(opts));
  setDefaultSolver((opts) => new HighsSolver(opts));
}
registerHighsSolver();
