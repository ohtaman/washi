import type { SolveOptions, SolveProgressEvent } from "../../types.js";
import { latchDefaultWasmSource, peekLatchedDefaultWasmSource } from "../embedded-wasm.js";
import {
  getHighs,
  getHighsWasmUrl,
  isHighsCached,
  solveLpWithHighs,
  validateHighsOptions,
  type RawHighsSolveResult,
  type HighsIncumbentSnapshot,
  resolveBrowserWasmUrl,
} from "./loader.js";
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

type PendingWorkerRequest = PendingSolveRequest | PendingWarmupRequest;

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

function isBrowserWebWorkerAvailable(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof Worker !== "undefined" &&
    // z3-built.js assigns node:worker_threads.Worker onto global.Worker in Node.js;
    // avoid treating it as a browser Web Worker when window is polyfilled (e.g. jsdom/SSR).
    typeof (Worker as { prototype?: { unref?: unknown } })?.prototype?.unref !== "function"
  );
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
          if (pending.kind === "SOLVE" && progress) {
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
          if (pending.kind === "SOLVE" && incumbent) {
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
      throw err;
    }
  }

  return workerInstance;
}

function shouldUseWorker(options: SolveOptions & { useWorker?: boolean }): boolean {
  const effectiveOrigin =
    typeof window !== "undefined"
      ? typeof window.origin === "string"
        ? window.origin
        : window.location?.origin
      : undefined;
  return (
    options.useWorker ??
    (typeof window !== "undefined" &&
      effectiveOrigin !== "null" &&
      !effectiveOrigin?.startsWith("file:"))
  );
}

function resolveWorkerForOptions(options: SolveOptions & { useWorker?: boolean }): Worker | null {
  if (options.useWorker === true && !isBrowserWebWorkerAvailable()) {
    throw new Error(
      "[WaSHI] Web Worker execution was requested (useWorker: true), but browser Web Workers are unavailable in this environment."
    );
  }
  return shouldUseWorker(options) ? getWorker() : null;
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
 * Returns whether the target HiGHS runtime (active Web Worker or main thread)
 * is already warmed and ready without triggering worker creation or WASM loads.
 */
export async function isHighsWarmed(
  options: SolveOptions & { useWorker?: boolean } = {}
): Promise<boolean> {
  if (options.useWorker === true && !isBrowserWebWorkerAvailable()) {
    return false;
  }
  if (!shouldUseWorker(options) || !isBrowserWebWorkerAvailable()) {
    return isHighsCached(options);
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
 * Pre-initialize the HiGHS WebAssembly runtime (inside the active Web Worker when used,
 * or on the main thread otherwise) so subsequent solve calls avoid cold WASM loading latency.
 */
export async function warmupHighs(
  options: SolveOptions & { useWorker?: boolean } = {}
): Promise<{ cached: boolean }> {
  validateHighsOptions(options);
  const { signal } = options;
  if (signal?.aborted) {
    return { cached: false };
  }

  const target = await resolveHighsWorkerTarget(options, true);
  if (signal?.aborted) {
    return { cached: false };
  }

  const worker = resolveWorkerForOptions(options);

  if (!worker) {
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
 * Solve an LP model using a Web Worker if supported and requested,
 * falling back to the main thread WASM solver otherwise.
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

  // Resolve before creating the worker so a fast load error cannot precede registration.
  const target = await resolveHighsWorkerTarget(options, true);
  if (options.signal?.aborted) {
    return {
      result: createInterruptedRawResult(),
      runTime: 0,
    };
  }

  const worker = resolveWorkerForOptions(options);

  if (!worker) {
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
