import type { Constraint } from "./constraint.js";

/**
 * HiGHS & Model Types
 */

export type VarType =
  | "Continuous"
  | "Integer"
  | "Binary"
  | "continuous"
  | "integer"
  | "binary"
  | "cont"
  | "int"
  | "bin";

export type OptimizationSense =
  | "Minimize"
  | "Maximize"
  | "minimize"
  | "maximize";

/**
 * Normalizes user-facing optimization sense to internal canonical form ("Maximize" | "Minimize").
 * Throws a descriptive error if an invalid sense string is provided at runtime.
 */
export function normalizeSense(sense?: OptimizationSense): "Maximize" | "Minimize" {
  if (sense === undefined) return "Minimize";
  if (typeof sense === "string") {
    const lower = sense.toLowerCase();
    if (lower === "maximize") return "Maximize";
    if (lower === "minimize") return "Minimize";
  }
  throw new Error(
    `Invalid optimization sense "${String(sense)}": expected "Maximize", "Minimize", "maximize", or "minimize".`
  );
}


export type ComparisonSense = "<=" | ">=" | "==" | "!=";

export type SolverStatus =
  | "Optimal"
  | "Feasible"
  | "Infeasible"
  | "Unbounded"
  | "TimeLimit"
  | "IterationLimit"
  | "Error"
  | "NotSolved"
  | "Sat"
  | "Unsat"
  | "Unknown";

export type TerminationStatus =
  | "Optimal"
  | "Feasible"
  | "Infeasible"
  | "Unbounded"
  | "InfeasibleOrUnbounded"
  | "TimeLimit"
  | "IterationLimit"
  | "SolutionLimit"
  | "MemoryLimit"
  | "ObjectiveBound"
  | "ObjectiveTarget"
  | "Interrupted"
  | "Error"
  | "NotSolved"
  | "Sat"
  | "Unsat"
  | "Unknown";

export interface SolveProgressEvent {
  /** Elapsed solver time in seconds */
  elapsedTime: number;
  /** Alias for elapsedTime: elapsed solver time in seconds */
  elapsedSeconds?: number;
  /** Current solver phase when known */
  phase?: "simplex" | "ipm" | "mip";
  /** Best feasible incumbent objective value when available */
  objectiveValue?: number;
  /** Best proven dual / objective bound when available */
  objectiveBound?: number;
  /** Relative MIP optimality gap when available */
  relativeGap?: number;
  /** Absolute MIP optimality gap |objectiveValue - objectiveBound| when available */
  absoluteGap?: number;
  /** Explored MIP branch-and-bound node count when available */
  nodes?: number;
  /** Solver iteration count (simplex, IPM, or MIP LP iterations) when available */
  iterations?: number;
  /** Optional raw progress message from the solver */
  message?: string;
}

export interface SolveOptions {
  timeLimit?: number; // seconds
  outputFlag?: boolean;
  presolve?: "on" | "off" | "choose";
  solver?: any;
  relativeGap?: number;
  absoluteGap?: number;
  wasmUrl?: string;
  /**
   * Browser URL to the `z3-built.js` asset from `z3-solver` (required in browser environments when
   * not already configured via `registerZ3Solver({ z3JsUrl, z3WasmUrl })`).
   */
  z3JsUrl?: string;
  /**
   * Browser URL to the `z3-built.wasm` asset from `z3-solver` (required in browser environments
   * when not already configured via `registerZ3Solver({ z3JsUrl, z3WasmUrl })`).
   */
  z3WasmUrl?: string;
  /**
   * Run HiGHS or Pumpkin inside a browser Web Worker to keep the UI responsive (default: `false`,
   * running on the calling thread). Heavy MIP/CP models block the browser UI thread unless `{ useWorker: true }` is passed.
   */
  useWorker?: boolean;
  /**
   * AbortSignal to cancel a solve:
   * - Pre-solve cancellation (`signal.aborted` before execution starts) is supported by all solvers.
   * - Preemptive mid-solve cancellation is supported in browser HiGHS and Pumpkin when `{ useWorker: true }`
   *   via Web Worker termination (and cancels queued Worker requests before they are dispatched).
   * - Calling-thread (`useWorker: false`, default) HiGHS and Pumpkin support cooperative mid-solve cancellation (`abort()`
   *   triggered synchronously inside an `onProgress` callback for HiGHS; `should_abort` solver
   *   interrupt checkpoints for Pumpkin).
   * - Single-threaded WASM solvers without interrupt hooks (GLPK, Z3) check `signal` before execution starts.
   */
  signal?: AbortSignal;
  /** Callback invoked with real solver progress metrics when available */
  onProgress?: (progress: SolveProgressEvent) => void;
  /** Solve the continuous (LP) relaxation of the model by relaxing integer and binary variables */
  relax?: boolean;
  [key: string]: any;
}

export interface SolverSolution {
  status: SolverStatus;
  /** Exact termination reason independent of whether a feasible incumbent is available */
  terminationStatus: TerminationStatus;
  /** Whether a feasible primal solution / incumbent is available */
  hasPrimalSolution: boolean;
  objectiveValue: number | null;
  /** Best proven dual/objective bound when provided by the solver */
  objectiveBound?: number;
  /** Relative MIP optimality gap when provided by the solver */
  relativeGap?: number;
  /** Absolute MIP optimality gap |objectiveValue - objectiveBound| when provided by the solver */
  absoluteGap?: number;
  values: Record<string, number>;
  duals: Record<string, number>;
  reducedCosts: Record<string, number>;
  slacks: Record<string, number>;
  runTime: number; // in seconds
  raw?: any;
}

export interface CheckResult {
  status: "Sat" | "Unsat" | "Unknown";
  values: Record<string, number | boolean>;
  unsatCore?: readonly string[];
  /** Alias for unsatCore: subset of conflicting constraints causing infeasibility */
  conflicts?: readonly string[];
  runTime?: number;
}

/**
 * Definition for dynamically adding a column (decision variable + constraint coefficients + objective cost).
 * Core primitive for Column Generation and Dantzig-Wolfe decomposition.
 */
export interface ColumnDefinition {
  name?: string;
  type?: VarType;
  lb?: number;
  ub?: number;
  /** Objective cost coefficient */
  cost?: number;
  /**
   * Constraint coefficients for this column.
   * Accepts:
   * - Record<string, number> (keyed by constraint name)
   * - Map<Constraint | string, number>
   * - Array<[Constraint | string, number]>
   * - Array<{ constraint: Constraint | string; coeff: number }>
   */
  coefficients?:
    | Record<string, number>
    | Map<Constraint | string, number>
    | Array<[Constraint | string, number]>
    | Array<{ constraint: Constraint | string; coeff: number }>;
}

