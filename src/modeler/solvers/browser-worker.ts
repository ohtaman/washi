/**
 * Shared browser Web Worker availability helpers for HiGHS and Pumpkin.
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
