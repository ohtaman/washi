import type { SolveOptions, SolveProgressEvent } from "../../types.js";
import {
  assertBrowserWebWorkerAvailable,
  isBrowserWebWorkerAvailable,
  wrapWorkerConstructionError,
} from "../browser-worker.js";
import { latchDefaultWasmSource, peekLatchedDefaultWasmSource } from "../embedded-wasm.js";
import {
  getHighs,
  getHighsWasmUrl,
  isHighsCached,
  solveBinaryWithHighs,
  solveLpWithHighs,
  validateHighsOptions,
  type RawHighsSolveResult,
  type RawHighsBinaryResult,
  type HighsIncumbentSnapshot,
  type HighsBinaryIncumbentSnapshot,
  type HighsBinaryInitialSolution,
  type HighsBinaryModelPayload,
  resolveBrowserWasmUrl,
} from "./loader.js";
import { collectHighsBinaryTransferables } from "./binary-model.js";
import { createHighsWorker } from "./worker-factory.js";

interface PendingSolveRequest {
  kind: "SOLVE";
  id: string;
  lpString: string;
  workerOptions: Record<string, any>;
  embeddedWasmBinary: Uint8Array | null;
  targetKey: string;
  reportProgress: boolean;
  dispatched?: boolean;
  startTime: number;
  onProgress?: (progress: SolveProgressEvent) => void;
  lastProgress?: SolveProgressEvent;
  lastIncumbent?: HighsIncumbentSnapshot;
  cleanupAbort?: () => void;
  resolve: (res: { result: RawHighsSolveResult; runTime: number }) => void;
  reject: (err: any) => void;
}

interface PendingBinarySolveRequest {
  kind: "SOLVE_BINARY";
  id: string;
  payload: HighsBinaryModelPayload;
  initialSolution: HighsBinaryInitialSolution | null;
  workerOptions: Record<string, any>;
  embeddedWasmBinary: Uint8Array | null;
  targetKey: string;
  reportProgress: boolean;
  dispatched?: boolean;
  startTime: number;
  onProgress?: (progress: SolveProgressEvent) => void;
  lastProgress?: SolveProgressEvent;
  lastIncumbent?: HighsBinaryIncumbentSnapshot;
  cleanupAbort?: () => void;
  resolve: (res: { result: RawHighsBinaryResult; runTime: number }) => void;
  reject: (err: any) => void;
}

interface PendingWarmupRequest {
  kind: "WARMUP";
  id: string;
  workerOptions: Record<string, any>;
  embeddedWasmBinary: Uint8Array | null;
  targetKey: string;
  dispatched?: boolean;
  cleanupAbort?: () => void;
  resolve: () => void;
  reject: (err: any) => void;
}

type PendingWorkerRequest = PendingSolveRequest | PendingBinarySolveRequest | PendingWarmupRequest;

let workerInstance: Worker | null = null;
let warmedWorker: Worker | null = null;
let warmedWorkerTarget: string | null = null;
let workerHasEmbeddedWasm = false;
let reqIdCounter = 0;
const pendingRequests = new Map<string, PendingWorkerRequest>();

function createInterruptedRawResult(
  inc?: HighsIncumbentSnapshot,
  prog?: SolveProgressEvent
): RawHighsSolveResult {
  if (inc) {
    return {
      Status: "Interrupted",
      StatusCode: 17,
      HasPrimalSolution: true,
      IsMip: true,
      ObjectiveValue: inc.objectiveValue,
      ObjectiveOffsetApplied: true,
      ...(prog?.objectiveBound !== undefined
        ? { MipDualBound: prog.objectiveBound }
        : inc.mipDualBound !== undefined
          ? { MipDualBound: inc.mipDualBound }
          : {}),
      ...(prog?.relativeGap !== undefined
        ? { MipGap: prog.relativeGap }
        : inc.mipGap !== undefined
          ? { MipGap: inc.mipGap }
          : {}),
      Columns: inc.columns,
      Rows: [],
    };
  }
  return {
    Status: "Interrupted",
    StatusCode: 17,
    HasPrimalSolution: false,
    ObjectiveValue: NaN,
    ObjectiveOffsetApplied: true,
    ...(prog?.objectiveBound !== undefined ? { MipDualBound: prog.objectiveBound } : {}),
    ...(prog?.relativeGap !== undefined ? { MipGap: prog.relativeGap } : {}),
    Columns: {},
    Rows: [],
  };
}

function createInterruptedBinaryResult(
  inc?: HighsBinaryIncumbentSnapshot,
  prog?: SolveProgressEvent
): RawHighsBinaryResult {
  if (inc) {
    return {
      Status: "Interrupted",
      StatusCode: 17,
      HasPrimalSolution: true,
      HasDualSolution: false,
      IsMip: true,
      ObjectiveValue: inc.objectiveValue,
      ObjectiveOffsetApplied: true,
      ...(prog?.objectiveBound !== undefined
        ? { MipDualBound: prog.objectiveBound }
        : inc.mipDualBound !== undefined
          ? { MipDualBound: inc.mipDualBound }
          : {}),
      ...(prog?.relativeGap !== undefined
        ? { MipGap: prog.relativeGap }
        : inc.mipGap !== undefined
          ? { MipGap: inc.mipGap }
          : {}),
      colValue: inc.colValue,
      colDual: new Float64Array(0),
      rowValue: new Float64Array(0),
      rowDual: new Float64Array(0),
    };
  }
  return {
    Status: "Interrupted",
    StatusCode: 17,
    HasPrimalSolution: false,
    HasDualSolution: false,
    ObjectiveValue: NaN,
    ObjectiveOffsetApplied: true,
    ...(prog?.objectiveBound !== undefined ? { MipDualBound: prog.objectiveBound } : {}),
    ...(prog?.relativeGap !== undefined ? { MipGap: prog.relativeGap } : {}),
    colValue: new Float64Array(0),
    colDual: new Float64Array(0),
    rowValue: new Float64Array(0),
    rowDual: new Float64Array(0),
  };
}

function dispatchHeadRequestIfIdle(worker: Worker): void {
  const head = pendingRequests.values().next().value as PendingWorkerRequest | undefined;
  if (!head || head.dispatched) {
    return;
  }
  head.dispatched = true;
  const binaryPayload: { embeddedWasmBinary?: Uint8Array } = {};
  let sendingEmbeddedWasm = false;
  if (head.embeddedWasmBinary !== null && !workerHasEmbeddedWasm) {
    binaryPayload.embeddedWasmBinary = head.embeddedWasmBinary;
    sendingEmbeddedWasm = true;
  }
  try {
    if (head.kind === "WARMUP") {
      worker.postMessage({
        type: "WARMUP",
        id: head.id,
        options: head.workerOptions,
        ...binaryPayload,
      });
    } else if (head.kind === "SOLVE_BINARY") {
      const transferables = collectHighsBinaryTransferables(
        head.payload,
        head.initialSolution ? [head.initialSolution.indices, head.initialSolution.values] : undefined
      );
      worker.postMessage(
        {
          type: "SOLVE_BINARY",
          id: head.id,
          payload: head.payload,
          initialSolution: head.initialSolution,
          options: head.workerOptions,
          ...binaryPayload,
          ...(head.reportProgress ? { reportProgress: true } : {}),
        },
        transferables
      );
    } else {
      worker.postMessage({
        type: "SOLVE",
        id: head.id,
        lpString: head.lpString,
        options: head.workerOptions,
        ...binaryPayload,
        ...(head.reportProgress ? { reportProgress: true } : {}),
      });
    }
    if (sendingEmbeddedWasm) {
      workerHasEmbeddedWasm = true;
    }
  } catch (err) {
    pendingRequests.delete(head.id);
    head.cleanupAbort?.();
    head.reject(err);
    dispatchHeadRequestIfIdle(worker);
  }
}

function terminateActiveWorkerAndRedispatch(): void {
  const currentWorker = workerInstance;
  if (currentWorker) {
    workerInstance = null;
    warmedWorker = null;
    warmedWorkerTarget = null;
    workerHasEmbeddedWasm = false;
    currentWorker.terminate();
  }

  for (const other of pendingRequests.values()) {
    other.dispatched = false;
  }

  if (pendingRequests.size > 0) {
    try {
      const replacementWorker = getWorker();
      if (replacementWorker) {
        dispatchHeadRequestIfIdle(replacementWorker);
      } else {
        const recreateErr = new Error("[WaSHI] Failed to recreate HiGHS Worker after interruption.");
        for (const other of Array.from(pendingRequests.values())) {
          pendingRequests.delete(other.id);
          other.cleanupAbort?.();
          other.reject(recreateErr);
        }
      }
    } catch (err) {
      for (const other of Array.from(pendingRequests.values())) {
        pendingRequests.delete(other.id);
        other.cleanupAbort?.();
        other.reject(err);
      }
    }
  }
}

function getWorker(): Worker | null {
  if (!isBrowserWebWorkerAvailable()) {
    return null;
  }

  if (!workerInstance) {
    let createdWorker: Worker;
    try {
      createdWorker = createHighsWorker();

      createdWorker.onmessage = (e: MessageEvent) => {
        const { type, id, result, runTime, error, progress, incumbent } = e.data;
        const pending = pendingRequests.get(id);
        if (!pending) {
          return;
        }

        if (type === "SOLVE_PROGRESS") {
          if ((pending.kind === "SOLVE" || pending.kind === "SOLVE_BINARY") && progress) {
            pending.lastProgress = progress;
            try {
              pending.onProgress?.(progress);
            } catch (callbackErr) {
              const stillPending = pendingRequests.get(id);
              if (stillPending) {
                const activeId = pendingRequests.keys().next().value;
                pendingRequests.delete(id);
                stillPending.cleanupAbort?.();
                if (activeId === id) {
                  terminateActiveWorkerAndRedispatch();
                }
                stillPending.reject(callbackErr);
              }
            }
          }
          return;
        }

        if (type === "SOLVE_INCUMBENT") {
          if ((pending.kind === "SOLVE" || pending.kind === "SOLVE_BINARY") && incumbent) {
            pending.lastIncumbent = incumbent;
          }
          return;
        }

        pendingRequests.delete(id);
        pending.cleanupAbort?.();
        if (pending.kind === "WARMUP") {
          if (type === "WARMUP_SUCCESS") {
            if (workerInstance === createdWorker) {
              warmedWorker = createdWorker;
              warmedWorkerTarget = pending.targetKey;
            }
            pending.resolve();
          } else {
            pending.reject(new Error(error || "Worker warmup failed"));
          }
        } else if (type === "SOLVE_SUCCESS") {
          if (workerInstance === createdWorker) {
            warmedWorker = createdWorker;
            warmedWorkerTarget = pending.targetKey;
          }
          pending.resolve({ result, runTime });
        } else {
          pending.reject(new Error(error || "Worker solve failed"));
        }
        if (workerInstance === createdWorker) {
          dispatchHeadRequestIfIdle(createdWorker);
        }
      };

      const failWorker = (error: Error) => {
        if (workerInstance !== createdWorker) return;
        workerInstance = null;
        warmedWorker = null;
        warmedWorkerTarget = null;
        workerHasEmbeddedWasm = false;
        createdWorker.terminate();
        for (const pending of pendingRequests.values()) {
          pending.cleanupAbort?.();
          pending.reject(error);
        }
        pendingRequests.clear();
      };

      createdWorker.onerror = (e: any) =>
        failWorker(
          new Error(
            `[WaSHI] HiGHS Worker failed to load or execute. Check Worker assets, CORS and CSP. ${e?.message || ""}`
          )
        );
      createdWorker.onmessageerror = () =>
        failWorker(
          new Error("[WaSHI] Could not deserialize the HiGHS Worker response.")
        );

      workerInstance = createdWorker;
    } catch (err) {
      workerInstance = null;
      throw wrapWorkerConstructionError("HiGHS", err);
    }
  }

  return workerInstance;
}

async function resolveHighsWorkerTarget(
  options: SolveOptions & { useWorker?: boolean },
  latchIfUnlatched: boolean
): Promise<{
  wasmUrl: string | null;
  embeddedWasmBinary: Uint8Array | null;
  targetKey: string | null;
}> {
  const defaultSource = latchIfUnlatched
    ? latchDefaultWasmSource("highs")
    : peekLatchedDefaultWasmSource("highs");
  const embeddedWasmBinary =
    defaultSource?.kind === "embedded" ? defaultSource.bytes : null;
  if (options.wasmUrl) {
    const wasmUrl = await resolveBrowserWasmUrl(options.wasmUrl);
    return { wasmUrl, embeddedWasmBinary, targetKey: `url:${wasmUrl}` };
  }
  if (getHighsWasmUrl()) {
    const wasmUrl = await resolveBrowserWasmUrl();
    return { wasmUrl, embeddedWasmBinary, targetKey: `url:${wasmUrl}` };
  }
  if (!defaultSource) {
    return { wasmUrl: null, embeddedWasmBinary: null, targetKey: null };
  }
  if (defaultSource.kind === "embedded") {
    return { wasmUrl: null, embeddedWasmBinary, targetKey: "__embedded__" };
  }
  const wasmUrl = await resolveBrowserWasmUrl();
  return { wasmUrl, embeddedWasmBinary: null, targetKey: `url:${wasmUrl}` };
}

function sanitizeWorkerOptions(
  options: SolveOptions & { useWorker?: boolean },
  resolvedWasmUrl: string | null
): Record<string, any> {
  const {
    signal: _signal,
    onProgress: _onProgress,
    onIncumbent: _onIncumbent,
    ...restOptions
  } = options;
  const workerOptions: Record<string, any> = {};
  for (const [k, v] of Object.entries(restOptions)) {
    if (typeof v === "function") {
      throw new Error(
        `[WaSHI] HiGHS Worker option "${k}" cannot be a function (functions cannot be cloned across Web Worker boundaries).`
      );
    }
    workerOptions[k] = v;
  }
  if (resolvedWasmUrl !== null) {
    workerOptions.wasmUrl = resolvedWasmUrl;
  } else {
    delete workerOptions.wasmUrl;
  }
  return workerOptions;
}

/**
 * Returns whether the target HiGHS runtime (calling thread by default, or active Web Worker when `useWorker: true`)
 * is already warmed and ready without triggering worker creation or WASM loads.
 */
export async function isHighsWarmed(
  options: SolveOptions & { useWorker?: boolean } = {}
): Promise<boolean> {
  if (options.useWorker !== undefined && typeof options.useWorker !== "boolean") {
    throw new Error(
      `Invalid HiGHS option "useWorker": expected boolean, got ${typeof options.useWorker}.`
    );
  }
  if (options.useWorker !== true) {
    return isHighsCached(options);
  }
  if (!isBrowserWebWorkerAvailable()) {
    return false;
  }
  if (!workerInstance || !warmedWorker || warmedWorker !== workerInstance) {
    return false;
  }
  const { targetKey } = await resolveHighsWorkerTarget(options, false);
  return targetKey !== null && warmedWorkerTarget === targetKey;
}

function attachAbortHandler(
  signal: AbortSignal | undefined,
  entry: PendingWorkerRequest,
  onCancel: () => void
): void {
  if (!signal) {
    return;
  }
  const onAbort = () => {
    const pending = pendingRequests.get(entry.id);
    if (!pending) return;
    const activeId = pendingRequests.keys().next().value;
    pendingRequests.delete(entry.id);
    pending.cleanupAbort?.();

    if (activeId === entry.id) {
      terminateActiveWorkerAndRedispatch();
    }

    onCancel();
  };

  signal.addEventListener("abort", onAbort, { once: true });
  entry.cleanupAbort = () => signal.removeEventListener("abort", onAbort);
}

/**
 * Pre-initialize the HiGHS WebAssembly runtime (on the calling thread by default,
 * or inside the active Web Worker when `useWorker: true`) so subsequent solve calls avoid cold WASM loading latency.
 */
export async function warmupHighs(
  options: SolveOptions & { useWorker?: boolean } = {}
): Promise<{ cached: boolean }> {
  validateHighsOptions(options);
  const { signal } = options;
  if (signal?.aborted) {
    return { cached: false };
  }

  if (options.useWorker !== true) {
    const cached = await isHighsCached(options);
    if (cached || signal?.aborted) {
      return { cached };
    }
    if (!signal) {
      await getHighs(options);
      return { cached };
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        settled = true;
        resolve();
      };
      signal.addEventListener("abort", onAbort, { once: true });
      getHighs(options).then(
        () => {
          signal.removeEventListener("abort", onAbort);
          if (!settled) {
            settled = true;
            resolve();
          }
        },
        (err) => {
          signal.removeEventListener("abort", onAbort);
          if (!settled) {
            settled = true;
            reject(err);
          }
        }
      );
    });
    return { cached };
  }

  assertBrowserWebWorkerAvailable();
  const target = await resolveHighsWorkerTarget(options, true);
  if (signal?.aborted) {
    return { cached: false };
  }

  const worker = getWorker();
  if (!worker) {
    assertBrowserWebWorkerAvailable();
    return { cached: false };
  }

  if (warmedWorker === worker && warmedWorkerTarget === target.targetKey) {
    return { cached: true };
  }

  const workerOptions = sanitizeWorkerOptions(options, target.wasmUrl);
  const id = `req_${++reqIdCounter}`;

  await new Promise<void>((resolve, reject) => {
    const entry: PendingWarmupRequest = {
      kind: "WARMUP",
      id,
      workerOptions,
      embeddedWasmBinary: target.embeddedWasmBinary,
      targetKey: target.targetKey!,
      resolve,
      reject,
    };

    attachAbortHandler(signal, entry, resolve);
    pendingRequests.set(id, entry);
    dispatchHeadRequestIfIdle(worker);
  });

  return { cached: false };
}

/**
 * Solve an LP model using the calling-thread WASM solver by default (`useWorker: false`),
 * or a browser Web Worker when `{ useWorker: true }` is explicitly requested.
 */
export async function solveLp(
  lpString: string,
  options: SolveOptions & { useWorker?: boolean } = {}
): Promise<{ result: RawHighsSolveResult; runTime: number }> {
  validateHighsOptions(options);
  if (options.signal?.aborted) {
    return {
      result: createInterruptedRawResult(),
      runTime: 0,
    };
  }

  if (options.useWorker !== true) {
    return solveLpWithHighs(lpString, options);
  }

  assertBrowserWebWorkerAvailable();
  // Resolve before creating the worker so a fast load error cannot precede registration.
  const target = await resolveHighsWorkerTarget(options, true);
  if (options.signal?.aborted) {
    return {
      result: createInterruptedRawResult(),
      runTime: 0,
    };
  }

  const worker = getWorker();
  if (!worker) {
    assertBrowserWebWorkerAvailable();
    return solveLpWithHighs(lpString, options);
  }

  const { signal, onProgress } = options;
  const workerOptions = sanitizeWorkerOptions(options, target.wasmUrl);
  const reportProgress = Boolean(onProgress || signal);

  const id = `req_${++reqIdCounter}`;
  const startTime = performance.now();

  return new Promise((resolve, reject) => {
    const entry: PendingSolveRequest = {
      kind: "SOLVE",
      id,
      lpString,
      workerOptions,
      embeddedWasmBinary: target.embeddedWasmBinary,
      targetKey: target.targetKey!,
      reportProgress,
      startTime,
      onProgress,
      resolve,
      reject,
    };

    attachAbortHandler(signal, entry, () => {
      const elapsed = (performance.now() - entry.startTime) / 1000;
      entry.resolve({
        result: createInterruptedRawResult(entry.lastIncumbent, entry.lastProgress),
        runTime: elapsed,
      });
    });

    pendingRequests.set(id, entry);
    dispatchHeadRequestIfIdle(worker);
  });
}

/**
 * Solve a binary CSR/CSC model payload via `Highs_passModel` on the calling thread by default
 * (`useWorker: false`), or in a browser Web Worker using zero-copy Transferable `ArrayBuffer`s
 * when `{ useWorker: true }` is requested.
 */
export async function solveBinary(
  payload: HighsBinaryModelPayload,
  options: SolveOptions & { useWorker?: boolean } = {},
  initialSolution?: HighsBinaryInitialSolution | null
): Promise<{ result: RawHighsBinaryResult; runTime: number }> {
  validateHighsOptions(options);
  if (options.signal?.aborted) {
    return {
      result: createInterruptedBinaryResult(),
      runTime: 0,
    };
  }

  if (options.useWorker !== true) {
    return solveBinaryWithHighs(payload, options, initialSolution);
  }

  assertBrowserWebWorkerAvailable();
  const target = await resolveHighsWorkerTarget(options, true);
  if (options.signal?.aborted) {
    return {
      result: createInterruptedBinaryResult(),
      runTime: 0,
    };
  }

  const worker = getWorker();
  if (!worker) {
    assertBrowserWebWorkerAvailable();
    return solveBinaryWithHighs(payload, options, initialSolution);
  }

  const { signal, onProgress } = options;
  const workerOptions = sanitizeWorkerOptions(options, target.wasmUrl);
  const reportProgress = Boolean(onProgress || signal);

  const id = `req_${++reqIdCounter}`;
  const startTime = performance.now();

  return new Promise((resolve, reject) => {
    const entry: PendingBinarySolveRequest = {
      kind: "SOLVE_BINARY",
      id,
      payload,
      initialSolution: initialSolution ?? null,
      workerOptions,
      embeddedWasmBinary: target.embeddedWasmBinary,
      targetKey: target.targetKey!,
      reportProgress,
      startTime,
      onProgress,
      resolve,
      reject,
    };

    attachAbortHandler(signal, entry, () => {
      const elapsed = (performance.now() - entry.startTime) / 1000;
      entry.resolve({
        result: createInterruptedBinaryResult(entry.lastIncumbent, entry.lastProgress),
        runTime: elapsed,
      });
    });

    pendingRequests.set(id, entry);
    dispatchHeadRequestIfIdle(worker);
  });
}
