import type { SolveOptions, SolveProgressEvent } from "../../types.js";
import {
  latchDefaultWasmSource,
  peekLatchedDefaultWasmSource,
  type LatchedDefaultWasmSource,
} from "../embedded-wasm.js";
import { getBundledWasmUrl } from "./assets.js";
import { loadNodeHighs } from "./node-runtime.js";
import {
  Highs,
  HighsModel as HighsPersistentModel,
  HIGHS_STATUS_NAMES,
  HIGHS_CONSTANTS,
  HighsUnsupportedOptionError,
  type HighsBinaryModelPayload,
} from "./driver.js";

export type HighsInstance = Highs;
export {
  HIGHS_STATUS_NAMES,
  HIGHS_CONSTANTS,
  HighsUnsupportedOptionError,
  Highs,
  type HighsBinaryModelPayload,
};

const HIGHS_PASSTHROUGH_KEYS = [
  "mip_max_nodes",
  "mip_max_improving_sols",
  "mip_max_leaves",
  "simplex_iteration_limit",
  "ipm_iteration_limit",
] as const;

const HIGHS_ALLOWED_OPTION_KEYS = new Set<string>([
  "timeLimit",
  "outputFlag",
  "presolve",
  "solver",
  "relativeGap",
  "absoluteGap",
  "wasmUrl",
  "signal",
  "onProgress",
  "onIncumbent",
  "relax",
  "useWorker",
  "objectiveOffset",
  "initialValues",
  ...HIGHS_PASSTHROUGH_KEYS,
]);

/**
 * Validates SolveOptions passed to HiGHS so unsupported keys or invalid option types fail loudly.
 */
export function validateHighsOptions(options: SolveOptions & Record<string, any> = {}): void {
  if (options.threads !== undefined) {
    throw new Error(
      'Solver "HiGHS" does not support option "threads" (HiGHS WebAssembly runs single-threaded).'
    );
  }
  if (options.verbose !== undefined) {
    throw new Error(
      'Solver "HiGHS" does not support option "verbose"; use "outputFlag" instead.'
    );
  }
  for (const [key, val] of Object.entries(options)) {
    if (val === undefined) continue;
    if (!HIGHS_ALLOWED_OPTION_KEYS.has(key)) {
      throw new Error(`Solver "HiGHS" does not support option "${key}".`);
    }
  }
  if (options.useWorker !== undefined && typeof options.useWorker !== "boolean") {
    throw new Error(`Invalid HiGHS option "useWorker": expected boolean, got ${typeof options.useWorker}.`);
  }
  if (options.outputFlag !== undefined && typeof options.outputFlag !== "boolean") {
    throw new Error(`Invalid HiGHS option "outputFlag": expected boolean, got ${typeof options.outputFlag}.`);
  }
  if (options.relax !== undefined && typeof options.relax !== "boolean") {
    throw new Error(`Invalid HiGHS option "relax": expected boolean, got ${typeof options.relax}.`);
  }
  if (
    options.presolve !== undefined &&
    options.presolve !== "on" &&
    options.presolve !== "off" &&
    options.presolve !== "choose"
  ) {
    throw new Error(
      `Invalid HiGHS option "presolve" (${String(options.presolve)}): expected "on", "off", or "choose".`
    );
  }
  if (options.timeLimit !== undefined) {
    if (typeof options.timeLimit !== "number" || !Number.isFinite(options.timeLimit) || options.timeLimit < 0) {
      throw new Error(
        `Invalid HiGHS option "timeLimit" (${String(options.timeLimit)}): expected a finite non-negative number of seconds.`
      );
    }
  }
  if (options.relativeGap !== undefined) {
    if (typeof options.relativeGap !== "number" || !Number.isFinite(options.relativeGap) || options.relativeGap < 0) {
      throw new Error(
        `Invalid HiGHS option "relativeGap" (${String(options.relativeGap)}): expected a finite non-negative number.`
      );
    }
  }
  if (options.absoluteGap !== undefined) {
    if (typeof options.absoluteGap !== "number" || !Number.isFinite(options.absoluteGap) || options.absoluteGap < 0) {
      throw new Error(
        `Invalid HiGHS option "absoluteGap" (${String(options.absoluteGap)}): expected a finite non-negative number.`
      );
    }
  }
  if (options.objectiveOffset !== undefined) {
    if (typeof options.objectiveOffset !== "number" || !Number.isFinite(options.objectiveOffset)) {
      throw new Error(
        `Invalid HiGHS option "objectiveOffset" (${String(options.objectiveOffset)}): expected a finite number.`
      );
    }
  }
  if (options.wasmUrl !== undefined && options.wasmUrl !== null) {
    if (typeof options.wasmUrl !== "string" || options.wasmUrl === "") {
      throw new Error(
        `Invalid HiGHS option "wasmUrl": expected a non-empty string or null.`
      );
    }
  }
}

let cachedHighsPromise: Promise<HighsInstance> | null = null;
let cachedWasmKey: string | null = null;
let cachedHighsReadyKey: string | null = null;
let customWasmUrl: string | null = null;

export function setHighsWasmUrl(url: string | null) {
  customWasmUrl = url;
  // Invalidate cache if wasm url changes before load
  cachedHighsPromise = null;
  cachedWasmKey = null;
  cachedHighsReadyKey = null;
}

export function getHighsWasmUrl(): string | null {
  return customWasmUrl;
}

/**
 * Check if the given byte array begins with the standard WebAssembly magic header (\0asm).
 */
export function isValidWasmHeader(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  );
}

/**
 * Resolve the HiGHS WASM URL for browser / worker environments.
 * - Explicit URLs (customWasmUrl or options.wasmUrl) are strictly used (no CDN fallback).
 * - Default resolution uses the package asset, with no probe or external fallback.
 */
export async function resolveBrowserWasmUrl(explicitUrl?: string): Promise<string> {
  if (explicitUrl) {
    return explicitUrl;
  }
  if (customWasmUrl) {
    return customWasmUrl;
  }

  return getBundledWasmUrl();
}

async function computeHighsTarget(
  options: SolveOptions,
  defaultSource: LatchedDefaultWasmSource | null
): Promise<{
  isNode: boolean;
  wasmUrl: string | null;
  wasmBinary: Uint8Array | null;
  key: string;
} | null> {
  const isNode = Boolean(
    typeof process !== "undefined" &&
      process.versions?.node &&
      (process as any).type !== "renderer"
  );
  if (options.wasmUrl) {
    const wasmUrl = isNode ? null : await resolveBrowserWasmUrl(options.wasmUrl);
    return { isNode, wasmUrl, wasmBinary: null, key: wasmUrl ? `url:${wasmUrl}` : "node" };
  }
  if (customWasmUrl) {
    const wasmUrl = isNode ? null : await resolveBrowserWasmUrl();
    return { isNode, wasmUrl, wasmBinary: null, key: wasmUrl ? `url:${wasmUrl}` : "node" };
  }
  if (defaultSource === null) {
    return null;
  }
  if (defaultSource.kind === "embedded") {
    return {
      isNode,
      wasmUrl: null,
      wasmBinary: defaultSource.bytes,
      key: "__embedded__",
    };
  }
  const wasmUrl = isNode ? null : await resolveBrowserWasmUrl();
  return { isNode, wasmUrl, wasmBinary: null, key: wasmUrl ? `url:${wasmUrl}` : "node" };
}

/**
 * Returns whether the HiGHS runtime for the resolved WASM target is already initialized.
 */
export async function isHighsCached(options: SolveOptions = {}): Promise<boolean> {
  const target = await computeHighsTarget(options, peekLatchedDefaultWasmSource("highs"));
  return target !== null && cachedHighsReadyKey === target.key;
}

/**
 * Get or initialize the HiGHS WebAssembly solver instance.
 * Works seamlessly in Node.js, Web Browsers, and Web Workers.
 */
export async function getHighs(options: SolveOptions = {}): Promise<HighsInstance> {
  const target = await computeHighsTarget(options, latchDefaultWasmSource("highs"));
  if (!target) {
    throw new Error("[WaSHI] Failed to resolve HiGHS WASM target.");
  }
  const { isNode, wasmUrl, wasmBinary, key } = target;
  if (cachedHighsPromise && cachedWasmKey === key) {
    return cachedHighsPromise;
  }

  cachedWasmKey = key;
  cachedHighsReadyKey = null;
  let initializing: Promise<HighsInstance> | null = null;
  initializing = (async () => {
    // Dynamically import highs to ensure compatibility with ESM / Bundler / Node
    const loadHighs = isNode
      ? await loadNodeHighs()
      : (await import("./browser-runtime.js")).default;

    if (wasmBinary) {
      return await loadHighs({
        wasmBinary: wasmBinary.slice(),
        locateFile: (file: string) => file,
      });
    }

    if (isNode) {
      return await loadHighs();
    }

    // Browser or Web Worker environment
    return await loadHighs({
      locateFile: (file: string) => {
        if (file.endsWith(".wasm")) {
          return wasmUrl!;
        }
        return file;
      },
    });
  })()
    .then((instance) => {
      if (cachedHighsPromise === initializing) {
        cachedHighsReadyKey = key;
      }
      return instance;
    })
    .catch((error) => {
      if (cachedHighsPromise === initializing) {
        cachedHighsPromise = null;
        cachedWasmKey = null;
        cachedHighsReadyKey = null;
      }
      const message = error instanceof Error ? error.message : String(error);
      const sourceDesc = wasmBinary
        ? " from embedded inline WASM"
        : wasmUrl
          ? ` from "${wasmUrl}"`
          : "";
      throw new Error(
        `[WaSHI] Failed to initialize HiGHS${sourceDesc}. ` +
        `Deploy the package's WASM asset or explicitly set wasmUrl; no CDN fallback is attempted. ${message}`,
        { cause: error },
      );
    });
  cachedHighsPromise = initializing;
  return initializing;
}

export interface RawHighsSolveResult {
  Status: string;
  StatusCode?: number;
  PrimalSolutionStatus?: number;
  DualSolutionStatus?: number;
  HasPrimalSolution?: boolean;
  IsMip?: boolean;
  ObjectiveValue: number;
  ObjectiveOffsetApplied?: boolean;
  MipDualBound?: number;
  MipGap?: number;
  Columns: Record<string, {
    Index?: number;
    Lower?: number;
    Upper?: number;
    Type?: string;
    Primal?: number;
    Dual?: number;
    Name?: string;
  }>;
  Rows?: Record<string, {
    Index: number;
    Lower?: number;
    Upper?: number;
    Dual?: number;
    Primal?: number;
    Name?: string;
  }> | Array<{
    Index: number;
    Lower?: number;
    Upper?: number;
    Dual?: number;
    Primal?: number;
    Name?: string;
  }>;
}

export interface HighsIncumbentSnapshot {
  objectiveValue: number;
  mipDualBound?: number;
  mipGap?: number;
  columns: RawHighsSolveResult["Columns"];
}



/**
 * Solve an LP formatted model using HiGHS WASM
 */
export async function solveLpWithHighs(
  lpString: string,
  options: SolveOptions & {
    initialValues?: Record<string, number>;
    onIncumbent?: (incumbent: HighsIncumbentSnapshot) => void;
  } = {}
): Promise<{ result: RawHighsSolveResult; runTime: number }> {
  validateHighsOptions(options);

  if (options.signal?.aborted) {
    return {
      result: {
        Status: "Interrupted",
        StatusCode: 17,
        HasPrimalSolution: false,
        ObjectiveValue: NaN,
        Columns: {},
        Rows: [],
      },
      runTime: 0,
    };
  }

  const highs = await getHighs(options);
  if (options.signal?.aborted) {
    return {
      result: {
        Status: "Interrupted",
        StatusCode: 17,
        HasPrimalSolution: false,
        ObjectiveValue: NaN,
        Columns: {},
        Rows: [],
      },
      runTime: 0,
    };
  }

  const startTime = performance.now();

  const highsOptions: Record<string, any> = {
    output_flag: options.outputFlag ?? false,
  };

  if (options.timeLimit !== undefined) {
    highsOptions.time_limit = options.timeLimit;
  }
  if (options.presolve !== undefined) {
    highsOptions.presolve = options.presolve;
  }
  if (options.solver !== undefined) {
    highsOptions.solver = options.solver;
  }
  if (options.relativeGap !== undefined) {
    highsOptions.mip_rel_gap = options.relativeGap;
  }
  if (options.absoluteGap !== undefined) {
    highsOptions.mip_abs_gap = options.absoluteGap;
  }

  for (const key of HIGHS_PASSTHROUGH_KEYS) {
    if (options[key] !== undefined) {
      highsOptions[key] = options[key];
    }
  }

  const objectiveOffset = options.objectiveOffset ?? 0;

  const initialValues = options.initialValues;
  let hasInitialValues = false;
  if (initialValues) {
    for (const [colName, val] of Object.entries(initialValues)) {
      if (val !== undefined) {
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new Error(
            `Invalid initial value for column "${colName}": ${String(val)} (must be a finite number).`
          );
        }
        hasInitialValues = true;
      }
    }
  }

  if (typeof highs.withModel !== "function") {
    throw new Error(
      "[WaSHI] HiGHS runtime is missing required withModel() API (legacy highs.solve fallback has been removed)."
    );
  }

  const result = highs.withModel(
    { format: "lp", data: lpString },
    (m: HighsPersistentModel): RawHighsSolveResult => {
      let objectiveOffsetApplied = false;
      if (objectiveOffset !== 0) {
        if (typeof m.changeObjectiveOffset !== "function") {
          throw new Error(
            "[WaSHI] HiGHS runtime does not support changeObjectiveOffset() for non-zero objectiveOffset."
          );
        }
        const baseOffset = typeof m.getObjectiveOffset === "function" ? m.getObjectiveOffset() : 0;
        m.changeObjectiveOffset(baseOffset + objectiveOffset);
        objectiveOffsetApplied = true;
      }
      for (const [optName, optVal] of Object.entries(highsOptions)) {
        m.options.set(optName, optVal as any);
      }

        const dims = m.getDimensions();
        const colMeta: Array<{ name: string; type: string }> = [];
        let isMip = false;
        for (let j = 0; j < dims.numCols; j++) {
          const integ = m.getColIntegrality(j);
          if (integ !== 0) {
            isMip = true;
          }
          colMeta.push({
            name: m.getColName(j),
            type: integ === 1 ? "Integer" : "Continuous",
          });
        }

        if (hasInitialValues && initialValues) {
          if (typeof m.setSolution !== "function") {
            throw new Error(
              "HiGHS runtime does not support setting primal initial values (setSolution is unavailable)."
            );
          }
          const colIndexByName = new Map<string, number>();
          for (let j = 0; j < dims.numCols; j++) {
            colIndexByName.set(colMeta[j].name, j);
          }
          for (const [colName, val] of Object.entries(initialValues)) {
            if (val !== undefined && !colIndexByName.has(colName)) {
              throw new Error(
                `Unknown column "${colName}" in initialValues (column does not exist in the HiGHS LP model).`
              );
            }
          }
          const indices: number[] = [];
          const values: number[] = [];
          for (let j = 0; j < dims.numCols; j++) {
            const colName = colMeta[j].name;
            if (Object.prototype.hasOwnProperty.call(initialValues, colName)) {
              const val = initialValues[colName];
              if (val !== undefined) {
                indices.push(j);
                values.push(val);
              }
            }
          }
          if (indices.length > 0) {
            if (indices.length === dims.numCols) {
              m.setSolution({ colValue: values });
            } else {
              m.setSolution({ indices, values });
            }
          }
        }

        let lastIncumbentSnapshot: HighsIncumbentSnapshot | null = null;
        let lastProgressEvent: SolveProgressEvent | null = null;
        let emittedProgressCount = 0;

        const extractProgressEvent = (event: any): SolveProgressEvent => {
          const data = event?.data ?? {};
          const elapsedSeconds =
            typeof data.running_time === "number" && Number.isFinite(data.running_time)
              ? data.running_time
              : (performance.now() - startTime) / 1000;
          const objectiveValue =
            typeof data.mip_primal_bound === "number" && Number.isFinite(data.mip_primal_bound)
              ? data.mip_primal_bound
              : typeof data.objective_function_value === "number" && Number.isFinite(data.objective_function_value)
                ? data.objective_function_value
                : undefined;
          const objectiveBound =
            typeof data.mip_dual_bound === "number" && Number.isFinite(data.mip_dual_bound)
              ? data.mip_dual_bound
              : undefined;
          const relativeGap =
            typeof data.mip_gap === "number" && Number.isFinite(data.mip_gap)
              ? data.mip_gap
              : undefined;
          const absoluteGap =
            objectiveValue !== undefined && objectiveBound !== undefined
              ? Math.abs(objectiveValue - objectiveBound)
              : undefined;
          const nodes =
            typeof data.mip_node_count === "bigint"
              ? Number(data.mip_node_count)
              : typeof data.mip_node_count === "number" && Number.isFinite(data.mip_node_count)
                ? data.mip_node_count
                : undefined;
          const iterations =
            typeof data.mip_total_lp_iterations === "bigint"
              ? Number(data.mip_total_lp_iterations)
              : typeof data.simplex_iteration_count === "number" && Number.isFinite(data.simplex_iteration_count)
                ? data.simplex_iteration_count
                : typeof data.ipm_iteration_count === "number" && Number.isFinite(data.ipm_iteration_count)
                  ? data.ipm_iteration_count
                  : undefined;
          const message =
            typeof event?.message === "string" && event.message.trim().length > 0
              ? event.message.trim()
              : undefined;
          const prog: SolveProgressEvent = {
            elapsedTime: elapsedSeconds,
            elapsedSeconds,
            ...(objectiveValue !== undefined ? { objectiveValue } : {}),
            ...(objectiveBound !== undefined ? { objectiveBound } : {}),
            ...(relativeGap !== undefined ? { relativeGap } : {}),
            ...(absoluteGap !== undefined ? { absoluteGap } : {}),
            ...(nodes !== undefined ? { nodes } : {}),
            ...(iterations !== undefined ? { iterations } : {}),
            ...(message !== undefined ? { message } : {}),
          };
          lastProgressEvent = prog;
          return prog;
        };

        const captureIncumbentFromEvent = (event: any) => {
          const data = event?.data;
          if (!data || !(data.mip_solution instanceof Float64Array)) {
            return;
          }
          const vec = data.mip_solution as Float64Array;
          const cols: RawHighsSolveResult["Columns"] = {};
          for (let j = 0; j < colMeta.length && j < vec.length; j++) {
            Object.defineProperty(cols, colMeta[j].name, {
              value: {
                Index: j,
                Type: colMeta[j].type,
                Name: colMeta[j].name,
                Primal: vec[j],
              },
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
          const obj =
            typeof data.objective_function_value === "number" && Number.isFinite(data.objective_function_value)
              ? data.objective_function_value
              : typeof data.mip_primal_bound === "number" && Number.isFinite(data.mip_primal_bound)
                ? data.mip_primal_bound
                : NaN;
          if (Number.isFinite(obj)) {
            lastIncumbentSnapshot = {
              objectiveValue: obj,
              ...(typeof data.mip_dual_bound === "number" && Number.isFinite(data.mip_dual_bound)
                ? { mipDualBound: data.mip_dual_bound }
                : {}),
              ...(typeof data.mip_gap === "number" && Number.isFinite(data.mip_gap)
                ? { mipGap: data.mip_gap }
                : {}),
              columns: cols,
            };
            options.onIncumbent?.(lastIncumbentSnapshot);
          }
        };

        let didInterrupt = false;
        const hasCallbacks = Boolean(options.signal || options.onProgress || options.onIncumbent);
        if (hasCallbacks) {
          const cbTypes = highs.constants?.callbackType ?? {
            logging: 0,
            simplexInterrupt: 1,
            ipmInterrupt: 2,
            mipSolution: 3,
            mipImprovingSolution: 4,
            mipLogging: 5,
            mipInterrupt: 6,
          };
          const handleInterrupt = (event: any): undefined => {
            if (options.signal?.aborted) {
              didInterrupt = true;
              event.interrupt();
              return undefined;
            }
            if (options.onProgress) {
              emittedProgressCount++;
              options.onProgress(extractProgressEvent(event));
              if (options.signal?.aborted) {
                didInterrupt = true;
                event.interrupt();
              }
            }
            return undefined;
          };

          const callbacks: Record<number, (event: any) => undefined> = {
            [cbTypes.simplexInterrupt]: handleInterrupt,
            [cbTypes.ipmInterrupt]: handleInterrupt,
            [cbTypes.mipInterrupt]: handleInterrupt,
            [cbTypes.mipImprovingSolution]: (event: any): undefined => {
              captureIncumbentFromEvent(event);
              if (options.onProgress && !options.signal?.aborted) {
                emittedProgressCount++;
                options.onProgress(extractProgressEvent(event));
              }
              return undefined;
            },
            [cbTypes.mipLogging]: (event: any): undefined => {
              if (options.onProgress && !options.signal?.aborted) {
                emittedProgressCount++;
                options.onProgress(extractProgressEvent(event));
              }
              return undefined;
            },
          };
          m.run(callbacks);
        } else {
          m.run();
        }

        let statusCode: number = m.getModelStatus();
        if (didInterrupt) {
          statusCode = 17;
        }
        const statusStr = HIGHS_STATUS_NAMES[statusCode] ?? "Unknown";

        let primalSolutionStatus = 0;
        let dualSolutionStatus = 0;
        try {
          primalSolutionStatus = Number(m.info.get("primal_solution_status"));
        } catch {
          // Unavailable info
        }
        try {
          dualSolutionStatus = Number(m.info.get("dual_solution_status"));
        } catch {
          // Unavailable info
        }
        const feasibleCode = highs.constants?.solutionStatus?.feasible ?? 2;
        const hasNativePrimal = primalSolutionStatus === feasibleCode;
        const hasDualSolution = dualSolutionStatus === feasibleCode;

        const sol = hasNativePrimal || hasDualSolution ? m.getSolution() : null;

        let hasPrimalSolution = hasNativePrimal;
        let Columns: RawHighsSolveResult["Columns"] = {};
        if (!hasNativePrimal && lastIncumbentSnapshot !== null) {
          hasPrimalSolution = true;
          Columns = (lastIncumbentSnapshot as HighsIncumbentSnapshot).columns;
        } else {
          for (let j = 0; j < dims.numCols; j++) {
            const meta = colMeta[j];
            const colEntry: RawHighsSolveResult["Columns"][string] = {
              Index: j,
              Type: meta.type,
              Name: meta.name,
            };
            if (hasNativePrimal && sol) {
              colEntry.Primal = sol.colValue[j];
            }
            if (!isMip && hasDualSolution && sol) {
              colEntry.Dual = sol.colDual[j];
            }
            Object.defineProperty(Columns, meta.name, {
              value: colEntry,
              enumerable: true,
              writable: true,
              configurable: true,
            });
          }
        }

        const Rows: Array<{
          Index: number;
          Dual?: number;
          Primal?: number;
          Name?: string;
        }> = [];
        for (let i = 0; i < dims.numRows; i++) {
          const name = m.getRowName(i);
          const rowEntry: {
            Index: number;
            Dual?: number;
            Primal?: number;
            Name?: string;
          } = {
            Index: i,
            Name: name,
          };
          if (hasNativePrimal && sol) {
            rowEntry.Primal = sol.rowValue[i];
          }
          if (!isMip && hasDualSolution && sol) {
            rowEntry.Dual = sol.rowDual[i];
          }
          Rows.push(rowEntry);
        }

        const objectiveValue = hasNativePrimal
          ? m.getObjectiveValue()
          : lastIncumbentSnapshot !== null
            ? (lastIncumbentSnapshot as HighsIncumbentSnapshot).objectiveValue
            : NaN;
        let mipDualBound: number | undefined;
        let mipGap: number | undefined;
        if (isMip) {
          try {
            const rawBound = Number(m.info.get("mip_dual_bound"));
            if (Number.isFinite(rawBound)) {
              mipDualBound = rawBound;
            }
          } catch {
            // Unavailable info
          }
          if (mipDualBound === undefined && lastProgressEvent && (lastProgressEvent as SolveProgressEvent).objectiveBound !== undefined) {
            mipDualBound = (lastProgressEvent as SolveProgressEvent).objectiveBound;
          }
          try {
            const rawGap = Number(m.info.get("mip_gap"));
            if (Number.isFinite(rawGap)) {
              mipGap = rawGap;
            }
          } catch {
            // Unavailable info
          }
          if (mipGap === undefined && lastProgressEvent && (lastProgressEvent as SolveProgressEvent).relativeGap !== undefined) {
            mipGap = (lastProgressEvent as SolveProgressEvent).relativeGap;
          }
        }

        return {
          Status: HIGHS_STATUS_NAMES[statusCode] ?? statusStr,
          StatusCode: statusCode,
          PrimalSolutionStatus: primalSolutionStatus,
          DualSolutionStatus: dualSolutionStatus,
          HasPrimalSolution: hasPrimalSolution,
          IsMip: isMip,
          ObjectiveValue: objectiveValue,
          ObjectiveOffsetApplied: objectiveOffsetApplied,
          MipDualBound: mipDualBound,
          MipGap: mipGap,
          Columns,
          Rows,
        };
      }
    );
  const endTime = performance.now();
  const runTime = (endTime - startTime) / 1000;
  return { result, runTime };
}

export interface HighsBinaryInitialSolution {
  indices: Int32Array;
  values: Float64Array;
}

export interface HighsBinaryIncumbentSnapshot {
  objectiveValue: number;
  mipDualBound?: number;
  mipGap?: number;
  colValue: Float64Array;
}

export interface RawHighsBinaryResult {
  Status: string;
  StatusCode: number;
  ObjectiveValue: number;
  ObjectiveOffsetApplied?: boolean;
  PrimalSolutionStatus?: number;
  DualSolutionStatus?: number;
  HasPrimalSolution?: boolean;
  HasDualSolution?: boolean;
  IsMip?: boolean;
  MipDualBound?: number;
  MipGap?: number;
  colValue: Float64Array;
  colDual: Float64Array;
  rowValue: Float64Array;
  rowDual: Float64Array;
}

function buildHighsOptionMap(options: SolveOptions & Record<string, any>): Record<string, any> {
  const highsOptions: Record<string, any> = {
    output_flag: options.outputFlag ?? false,
  };
  if (options.timeLimit !== undefined) {
    highsOptions.time_limit = options.timeLimit;
  }
  if (options.presolve !== undefined) {
    highsOptions.presolve = options.presolve;
  }
  if (options.solver !== undefined) {
    highsOptions.solver = options.solver;
  }
  if (options.relativeGap !== undefined) {
    highsOptions.mip_rel_gap = options.relativeGap;
  }
  if (options.absoluteGap !== undefined) {
    highsOptions.mip_abs_gap = options.absoluteGap;
  }
  for (const key of HIGHS_PASSTHROUGH_KEYS) {
    if (options[key] !== undefined) {
      highsOptions[key] = options[key];
    }
  }
  return highsOptions;
}

/**
 * Solve a binary CSR/CSC model payload directly via `Highs_passModel`,
 * bypassing LP text serialization, Emscripten FS I/O, and name-lookup loops.
 */
export async function solveBinaryWithHighs(
  payload: HighsBinaryModelPayload,
  options: SolveOptions & {
    onIncumbent?: (incumbent: HighsBinaryIncumbentSnapshot) => void;
  } = {},
  initialSolution?: HighsBinaryInitialSolution | null
): Promise<{ result: RawHighsBinaryResult; runTime: number }> {
  validateHighsOptions(options);

  const emptyInterrupted = (): { result: RawHighsBinaryResult; runTime: number } => ({
    result: {
      Status: "Interrupted",
      StatusCode: 17,
      HasPrimalSolution: false,
      HasDualSolution: false,
      ObjectiveValue: NaN,
      ObjectiveOffsetApplied: true,
      colValue: new Float64Array(0),
      colDual: new Float64Array(0),
      rowValue: new Float64Array(0),
      rowDual: new Float64Array(0),
    },
    runTime: 0,
  });

  if (options.signal?.aborted) {
    return emptyInterrupted();
  }

  const highs = await getHighs(options);
  if (options.signal?.aborted) {
    return emptyInterrupted();
  }

  if (typeof highs.withBinaryModel !== "function") {
    throw new Error(
      "[WaSHI] HiGHS runtime is missing required withBinaryModel() / Highs_passModel API."
    );
  }

  if (initialSolution) {
    if (initialSolution.indices.length !== initialSolution.values.length) {
      throw new Error(
        "Invalid initialSolution: indices and values must have the same length."
      );
    }
    for (let k = 0; k < initialSolution.indices.length; k++) {
      const idx = initialSolution.indices[k];
      const val = initialSolution.values[k];
      if (!Number.isInteger(idx) || idx < 0 || idx >= payload.numCol) {
        throw new Error(
          `Invalid initialSolution column index ${String(idx)} (expected integer in [0, ${payload.numCol - 1}]).`
        );
      }
      if (typeof val !== "number" || !Number.isFinite(val)) {
        throw new Error(
          `Invalid initial value at column index ${idx}: ${String(val)} (must be a finite number).`
        );
      }
    }
  }

  const startTime = performance.now();
  const highsOptions = buildHighsOptionMap(options);
  const extraOffset = options.objectiveOffset ?? 0;

  let isMip = false;
  if (payload.integrality) {
    for (let j = 0; j < payload.integrality.length; j++) {
      if (payload.integrality[j] !== 0) {
        isMip = true;
        break;
      }
    }
  }

  const result = highs.withBinaryModel(
    payload,
    (m: HighsPersistentModel): RawHighsBinaryResult => {
      if (extraOffset !== 0) {
        const baseOffset = typeof m.getObjectiveOffset === "function" ? m.getObjectiveOffset() : payload.offset;
        m.changeObjectiveOffset(baseOffset + extraOffset);
      }

      if (initialSolution && initialSolution.indices.length > 0) {
        if (initialSolution.indices.length === payload.numCol) {
          // Check if indices are densely 0..numCol-1 in order
          let denseInOrder = true;
          for (let j = 0; j < payload.numCol; j++) {
            if (initialSolution.indices[j] !== j) {
              denseInOrder = false;
              break;
            }
          }
          if (denseInOrder) {
            m.setSolution({ colValue: initialSolution.values });
          } else {
            m.setSolution({
              indices: initialSolution.indices,
              values: initialSolution.values,
            });
          }
        } else {
          m.setSolution({
            indices: initialSolution.indices,
            values: initialSolution.values,
          });
        }
      }

      let lastIncumbentSnapshot: HighsBinaryIncumbentSnapshot | null = null;
      let lastProgressEvent: SolveProgressEvent | null = null;

      const extractProgressEvent = (event: any): SolveProgressEvent => {
        const data = event?.data ?? {};
        const elapsedSeconds =
          typeof data.running_time === "number" && Number.isFinite(data.running_time)
            ? data.running_time
            : (performance.now() - startTime) / 1000;
        const objectiveValue =
          typeof data.mip_primal_bound === "number" && Number.isFinite(data.mip_primal_bound)
            ? data.mip_primal_bound
            : typeof data.objective_function_value === "number" && Number.isFinite(data.objective_function_value)
              ? data.objective_function_value
              : undefined;
        const objectiveBound =
          typeof data.mip_dual_bound === "number" && Number.isFinite(data.mip_dual_bound)
            ? data.mip_dual_bound
            : undefined;
        const relativeGap =
          typeof data.mip_gap === "number" && Number.isFinite(data.mip_gap)
            ? data.mip_gap
            : undefined;
        const absoluteGap =
          objectiveValue !== undefined && objectiveBound !== undefined
            ? Math.abs(objectiveValue - objectiveBound)
            : undefined;
        const nodes =
          typeof data.mip_node_count === "bigint"
            ? Number(data.mip_node_count)
            : typeof data.mip_node_count === "number" && Number.isFinite(data.mip_node_count)
              ? data.mip_node_count
              : undefined;
        const iterations =
          typeof data.mip_total_lp_iterations === "bigint"
            ? Number(data.mip_total_lp_iterations)
            : typeof data.simplex_iteration_count === "number" && Number.isFinite(data.simplex_iteration_count)
              ? data.simplex_iteration_count
              : typeof data.ipm_iteration_count === "number" && Number.isFinite(data.ipm_iteration_count)
                ? data.ipm_iteration_count
                : undefined;
        const message =
          typeof event?.message === "string" && event.message.trim().length > 0
            ? event.message.trim()
            : undefined;
        const prog: SolveProgressEvent = {
          elapsedTime: elapsedSeconds,
          elapsedSeconds,
          ...(objectiveValue !== undefined ? { objectiveValue } : {}),
          ...(objectiveBound !== undefined ? { objectiveBound } : {}),
          ...(relativeGap !== undefined ? { relativeGap } : {}),
          ...(absoluteGap !== undefined ? { absoluteGap } : {}),
          ...(nodes !== undefined ? { nodes } : {}),
          ...(iterations !== undefined ? { iterations } : {}),
          ...(message !== undefined ? { message } : {}),
        };
        lastProgressEvent = prog;
        return prog;
      };

      const captureIncumbentFromEvent = (event: any) => {
        const data = event?.data;
        if (!data || !(data.mip_solution instanceof Float64Array)) {
          return;
        }
        const obj =
          typeof data.objective_function_value === "number" && Number.isFinite(data.objective_function_value)
            ? data.objective_function_value
            : typeof data.mip_primal_bound === "number" && Number.isFinite(data.mip_primal_bound)
              ? data.mip_primal_bound
              : NaN;
        if (Number.isFinite(obj)) {
          lastIncumbentSnapshot = {
            objectiveValue: obj,
            ...(typeof data.mip_dual_bound === "number" && Number.isFinite(data.mip_dual_bound)
              ? { mipDualBound: data.mip_dual_bound }
              : {}),
            ...(typeof data.mip_gap === "number" && Number.isFinite(data.mip_gap)
              ? { mipGap: data.mip_gap }
              : {}),
            colValue: data.mip_solution.slice(),
          };
          options.onIncumbent?.(lastIncumbentSnapshot);
        }
      };

      let didInterrupt = false;
      const hasCallbacks = Boolean(options.signal || options.onProgress || options.onIncumbent);
      if (hasCallbacks) {
        const cbTypes = highs.constants?.callbackType ?? HIGHS_CONSTANTS.callbackType;
        const handleInterrupt = (event: any): undefined => {
          if (options.signal?.aborted) {
            didInterrupt = true;
            event.interrupt();
            return undefined;
          }
          if (options.onProgress) {
            options.onProgress(extractProgressEvent(event));
            if (options.signal?.aborted) {
              didInterrupt = true;
              event.interrupt();
            }
          }
          return undefined;
        };

        const callbacks: Record<number, (event: any) => undefined> = {
          [cbTypes.simplexInterrupt]: handleInterrupt,
          [cbTypes.ipmInterrupt]: handleInterrupt,
          [cbTypes.mipInterrupt]: handleInterrupt,
          [cbTypes.mipImprovingSolution]: (event: any): undefined => {
            captureIncumbentFromEvent(event);
            if (options.onProgress && !options.signal?.aborted) {
              options.onProgress(extractProgressEvent(event));
            }
            return undefined;
          },
          [cbTypes.mipLogging]: (event: any): undefined => {
            if (options.onProgress && !options.signal?.aborted) {
              options.onProgress(extractProgressEvent(event));
            }
            return undefined;
          },
        };
        m.run(callbacks);
      } else {
        m.run();
      }

      let statusCode: number = m.getModelStatus();
      if (didInterrupt) {
        statusCode = 17;
      }
      const statusStr = HIGHS_STATUS_NAMES[statusCode] ?? "Unknown";

      let primalSolutionStatus = 0;
      let dualSolutionStatus = 0;
      try {
        primalSolutionStatus = Number(m.info.get("primal_solution_status"));
      } catch {
        // Unavailable info
      }
      try {
        dualSolutionStatus = Number(m.info.get("dual_solution_status"));
      } catch {
        // Unavailable info
      }
      const feasibleCode = highs.constants?.solutionStatus?.feasible ?? 2;
      const hasNativePrimal = primalSolutionStatus === feasibleCode;
      const hasDualSolution = dualSolutionStatus === feasibleCode;

      const sol = hasNativePrimal || hasDualSolution ? m.getSolution() : null;

      let hasPrimalSolution = hasNativePrimal;
      let colValue: Float64Array = new Float64Array(0);
      let colDual: Float64Array = new Float64Array(0);
      let rowValue: Float64Array = new Float64Array(0);
      let rowDual: Float64Array = new Float64Array(0);

      if (!hasNativePrimal && lastIncumbentSnapshot !== null) {
        hasPrimalSolution = true;
        colValue = (lastIncumbentSnapshot as HighsBinaryIncumbentSnapshot).colValue;
      } else if (sol) {
        if (hasNativePrimal) {
          colValue = sol.colValue;
          rowValue = sol.rowValue;
        }
        if (!isMip && hasDualSolution) {
          colDual = sol.colDual;
          rowDual = sol.rowDual;
        }
      }

      const objectiveValue = hasNativePrimal
        ? m.getObjectiveValue()
        : lastIncumbentSnapshot !== null
          ? (lastIncumbentSnapshot as HighsBinaryIncumbentSnapshot).objectiveValue
          : NaN;

      let mipDualBound: number | undefined;
      let mipGap: number | undefined;
      if (isMip) {
        try {
          const rawBound = Number(m.info.get("mip_dual_bound"));
          if (Number.isFinite(rawBound)) {
            mipDualBound = rawBound;
          }
        } catch {
          // Unavailable info
        }
        if (
          mipDualBound === undefined &&
          lastProgressEvent &&
          (lastProgressEvent as SolveProgressEvent).objectiveBound !== undefined
        ) {
          mipDualBound = (lastProgressEvent as SolveProgressEvent).objectiveBound;
        }
        try {
          const rawGap = Number(m.info.get("mip_gap"));
          if (Number.isFinite(rawGap)) {
            mipGap = rawGap;
          }
        } catch {
          // Unavailable info
        }
        if (
          mipGap === undefined &&
          lastProgressEvent &&
          (lastProgressEvent as SolveProgressEvent).relativeGap !== undefined
        ) {
          mipGap = (lastProgressEvent as SolveProgressEvent).relativeGap;
        }
      }

      return {
        Status: HIGHS_STATUS_NAMES[statusCode] ?? statusStr,
        StatusCode: statusCode,
        PrimalSolutionStatus: primalSolutionStatus,
        DualSolutionStatus: dualSolutionStatus,
        HasPrimalSolution: hasPrimalSolution,
        HasDualSolution: !isMip && hasDualSolution,
        IsMip: isMip,
        ObjectiveValue: objectiveValue,
        ObjectiveOffsetApplied: true,
        MipDualBound: mipDualBound,
        MipGap: mipGap,
        colValue,
        colDual,
        rowValue,
        rowDual,
      };
    },
    highsOptions
  );

  const endTime = performance.now();
  const runTime = (endTime - startTime) / 1000;
  return { result, runTime };
}
