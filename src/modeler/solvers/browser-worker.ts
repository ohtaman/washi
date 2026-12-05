/**
 * Shared browser Web Worker availability helpers for HiGHS and Pumpkin.
 */

/**
 * Returns `true` when running in a browser context with a genuine Web Worker constructor.
 */
export function isBrowserWebWorkerAvailable(): boolean {
  const inBrowserScope =
    typeof window !== "undefined" ||
    (typeof globalThis !== "undefined" &&
      typeof (globalThis as { WorkerGlobalScope?: unknown }).WorkerGlobalScope === "function" &&
      globalThis instanceof
        (globalThis as unknown as { WorkerGlobalScope: new (...args: unknown[]) => unknown })
          .WorkerGlobalScope);
  return (
    inBrowserScope &&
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

/**
 * Wraps cross-origin SecurityError failures from `new Worker(...)` with actionable guidance
 * while preserving unrelated Worker initialization errors.
 */
export function wrapWorkerConstructionError(solverName: string, err: unknown): Error {
  const errObj = err as { name?: unknown; message?: unknown } | null;
  const name = typeof errObj?.name === "string" ? errObj.name : "";
  const message =
    err instanceof Error
      ? err.message
      : typeof errObj?.message === "string"
        ? errObj.message
        : String(err);
  const isCrossOriginSecurityError =
    name === "SecurityError" ||
    /cannot be accessed from origin|cross-origin|SecurityError/i.test(message);

  if (isCrossOriginSecurityError) {
    return new Error(
      `[WaSHI] Failed to construct ${solverName} Web Worker due to cross-origin Worker restrictions. ` +
        `Omit { useWorker: true } (default useWorker: false works cleanly from cross-origin CDNs), ` +
        `load the classic IIFE bundle (dist/washi.min.js) which supports cross-origin Workers, ` +
        `or host WaSHI assets same-origin / bundle with Vite or webpack. Original error: ${message}`,
      { cause: err }
    );
  }

  return err instanceof Error ? err : new Error(message, { cause: err });
}
