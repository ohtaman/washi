import { bindWorkerEmbeddedWasm } from "../embedded-wasm.js";
import { getHighs, solveLpWithHighs, type HighsIncumbentSnapshot } from "./loader.js";
import type { SolveProgressEvent } from "../../types.js";

// Web Worker entry point for non-blocking solver execution
self.onmessage = async (e: MessageEvent) => {
  const { type, id, lpString, options, reportProgress, embeddedWasmBinary } = e.data;

  if (type === "WARMUP") {
    try {
      if (embeddedWasmBinary !== undefined) {
        bindWorkerEmbeddedWasm("highs", embeddedWasmBinary);
      }
      await getHighs(options);
      self.postMessage({
        type: "WARMUP_SUCCESS",
        id,
      });
    } catch (err: any) {
      self.postMessage({
        type: "WARMUP_ERROR",
        id,
        error: err?.message || String(err),
      });
    }
    return;
  }

  if (type === "SOLVE") {
    try {
      if (embeddedWasmBinary !== undefined) {
        bindWorkerEmbeddedWasm("highs", embeddedWasmBinary);
      }
      const { result, runTime } = await solveLpWithHighs(lpString, {
        ...options,
        ...(reportProgress
          ? {
              onProgress: (progress: SolveProgressEvent) => {
                self.postMessage({
                  type: "SOLVE_PROGRESS",
                  id,
                  progress,
                });
              },
              onIncumbent: (incumbent: HighsIncumbentSnapshot) => {
                self.postMessage({
                  type: "SOLVE_INCUMBENT",
                  id,
                  incumbent,
                });
              },
            }
          : {}),
      });
      self.postMessage({
        type: "SOLVE_SUCCESS",
        id,
        result,
        runTime,
      });
    } catch (err: any) {
      self.postMessage({
        type: "SOLVE_ERROR",
        id,
        error: err?.message || String(err),
      });
    }
  }
};
