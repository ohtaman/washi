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
