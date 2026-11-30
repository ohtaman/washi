import type { SolveOptions, SolveProgressEvent } from "../../types.js";
import { getBundledWasmUrl } from "./assets.js";
import { loadNodeHighs } from "./node-runtime.js";
import {
  Highs,
  HighsModel as HighsPersistentModel,
  HIGHS_STATUS_NAMES,
  HIGHS_CONSTANTS,
  HighsUnsupportedOptionError,
} from "./driver.js";

export type HighsInstance = Highs;
export { HIGHS_STATUS_NAMES, HIGHS_CONSTANTS, HighsUnsupportedOptionError, Highs };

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
let customWasmBinary: Uint8Array | null = null;
let customWasmBinaryVersion = 0;

function isUint8ArrayLike(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]")
  );
}

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === "[object ArrayBuffer]"
  );
}

function normalizeHighsWasmBinary(binary: Uint8Array | ArrayBuffer | null): Uint8Array | null {
  if (binary === null) {
    return null;
  }
  let copy: Uint8Array;
  if (isUint8ArrayLike(binary)) {
    copy = new Uint8Array(binary.byteLength);
    copy.set(new Uint8Array(binary.buffer, binary.byteOffset, binary.byteLength));
  } else if (isArrayBufferLike(binary)) {
    copy = new Uint8Array(binary.slice(0));
  } else {
    throw new Error(
      `Invalid highs.wasm binary: expected Uint8Array, ArrayBuffer, or null, got ${typeof binary}.`
    );
  }
  if (copy.byteLength < 8 || !isValidWasmHeader(copy)) {
    throw new Error(
      "[WaSHI] Invalid HiGHS WebAssembly binary: expected at least 8 bytes starting with \\0asm magic header."
    );
  }
  return copy;
}

export function setHighsWasmUrl(url: string | null) {
  customWasmUrl = url;
  if (url !== null) {
    customWasmBinary = null;
  }
  // Invalidate cache if wasm url changes before load
  cachedHighsPromise = null;
  cachedWasmKey = null;
  cachedHighsReadyKey = null;
}

export function getHighsWasmUrl(): string | null {
  return customWasmUrl;
}

/**
 * Configure raw `highs.wasm` bytes for fetch-free loading in CSP-restricted environments.
 * Pass `null` to clear the inline binary and restore URL/bundled WASM resolution.
 */
export function setHighsWasmBinary(binary: Uint8Array | ArrayBuffer | null): void {
  const normalized = normalizeHighsWasmBinary(binary);
  if (normalized !== null) {
    customWasmBinary = normalized;
    customWasmUrl = null;
    customWasmBinaryVersion++;
  } else {
    customWasmBinary = null;
  }
  cachedHighsPromise = null;
  cachedWasmKey = null;
  cachedHighsReadyKey = null;
}

/**
 * Returns the configured `highs.wasm` bytes if set, or `null` when using URL/bundled resolution.
 */
export function getHighsWasmBinary(): Uint8Array | null {
  return customWasmBinary;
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

async function resolveHighsTarget(options: SolveOptions = {}): Promise<{
  isNode: boolean;
  wasmUrl: string | null;
  wasmBinary: Uint8Array | null;
  key: string;
}> {
  const isNode = Boolean(
    typeof process !== "undefined" &&
      process.versions?.node &&
      (process as any).type !== "renderer"
  );
  if (options.wasmUrl) {
    const wasmUrl = isNode ? null : await resolveBrowserWasmUrl(options.wasmUrl);
    return { isNode, wasmUrl, wasmBinary: null, key: wasmUrl ?? "node" };
  }
  if (customWasmBinary !== null) {
    return {
      isNode,
      wasmUrl: null,
      wasmBinary: customWasmBinary,
      key: `binary:${customWasmBinaryVersion}`,
    };
  }
  const wasmUrl = isNode ? null : await resolveBrowserWasmUrl();
  return { isNode, wasmUrl, wasmBinary: null, key: wasmUrl ?? "node" };
}

/**
 * Returns whether the HiGHS runtime for the resolved WASM target is already initialized.
 */
export async function isHighsCached(options: SolveOptions = {}): Promise<boolean> {
  const { key } = await resolveHighsTarget(options);
  return cachedHighsReadyKey === key;
}

/**
 * Get or initialize the HiGHS WebAssembly solver instance.
 * Works seamlessly in Node.js, Web Browsers, and Web Workers.
 */
export async function getHighs(options: SolveOptions = {}): Promise<HighsInstance> {
  const { isNode, wasmUrl, wasmBinary, key } = await resolveHighsTarget(options);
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
        wasmBinary,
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
        ? " from inline WASM binary"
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
