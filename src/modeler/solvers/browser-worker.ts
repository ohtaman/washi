import type { SolveOptions } from "../types.js";
import type { Solver, SolverOptions } from "./types.js";

/**
 * Shared browser Web Worker availability and option resolution helpers for HiGHS and Pumpkin.
 */

/**
 * Returns `true` when running in a browser context with a genuine Web Worker constructor.
 */
export function isBrowserWebWorkerAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof Worker !== "undefined" &&
    // z3-built.js or Node polyfills assign node:worker_threads.Worker onto global.Worker
    // with a `.unref()` prototype method; exclude those from browser Web Worker detection.
    typeof (Worker as { prototype?: { unref?: unknown } })?.prototype?.unref !== "function"
  );
}

/**
 * Throws an actionable error when `{ useWorker: true }` is requested in an environment without browser Web Workers.
 */
export function assertBrowserWebWorkerAvailable(): void {
  if (!isBrowserWebWorkerAvailable()) {
    throw new Error(
      "[WaSHI] Web Worker execution was requested (useWorker: true), but browser Web Workers are unavailable in this environment."
    );
  }
}

function isSolverInstance(value: unknown): value is Solver {
  return (
    typeof value === "object" &&
    value !== null &&
    "solve" in value &&
    typeof (value as { solve?: unknown }).solve === "function"
  );
}

/**
 * Resolves the target solver and execution options and, when `defaultUseWorker` is `true`,
 * opts HiGHS and Pumpkin into `useWorker: true` unless `useWorker` was already configured.
 */
export function resolveSolverAndOptionsWithWorkerDefault(
  modelSolver: Solver | null | undefined,
  getSolverFn: (solverOrName?: string | Solver, options?: SolveOptions) => Solver,
  solverOrOptions:
    | Solver
    | string
    | SolveOptions
    | (new (options?: SolverOptions) => Solver)
    | undefined,
  options: SolveOptions | undefined,
  defaultUseWorker: boolean
): { activeSolver: Solver; activeOptions: SolverOptions } {
  let activeSolver: Solver;
  let activeOptions: SolverOptions;

  if (isSolverInstance(solverOrOptions)) {
    const { solver: _ignored, ...rest } = options || {};
    activeSolver = solverOrOptions;
    activeOptions = rest;
  } else if (typeof solverOrOptions === "function") {
    const { solver: _ignored, ...rest } = options || {};
    activeSolver = new solverOrOptions(rest);
    activeOptions = rest;
  } else if (typeof solverOrOptions === "string") {
    const { solver: _ignored, ...rest } = options || {};
    activeSolver = getSolverFn(solverOrOptions, rest);
    activeOptions = rest;
  } else {
    const { solver: solverChoice, ...rest } = (solverOrOptions as SolveOptions) || {};
    activeSolver = solverChoice ? getSolverFn(solverChoice, rest) : modelSolver || getSolverFn();
    activeOptions = rest;
  }

  if (defaultUseWorker) {
    const solverName = (activeSolver.name || "").toLowerCase();
    if (
      (solverName === "highs" || solverName === "pumpkin") &&
      activeOptions.useWorker === undefined &&
      activeSolver.options?.useWorker === undefined
    ) {
      activeOptions = { ...activeOptions, useWorker: true };
    }
  }

  return { activeSolver, activeOptions };
}
