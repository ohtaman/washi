import { bindWorkerEmbeddedWasm } from "../embedded-wasm.js";
import {
  getHighs,
  solveBinaryWithHighs,
  solveLpWithHighs,
  type HighsBinaryIncumbentSnapshot,
  type HighsIncumbentSnapshot,
  type RawHighsBinaryResult,
} from "./loader.js";
import type { SolveProgressEvent } from "../../types.js";

function collectBinaryResultTransferables(result: RawHighsBinaryResult): Transferable[] {
  const seen = new Set<ArrayBuffer>();
  for (const arr of [result.colValue, result.colDual, result.rowValue, result.rowDual]) {
    if (arr && arr.byteLength > 0 && arr.buffer instanceof ArrayBuffer) {
      seen.add(arr.buffer);
    }
  }
  return Array.from(seen);
}

// Web Worker entry point for non-blocking solver execution
self.onmessage = async (e: MessageEvent) => {
  const {
    type,
    id,
    lpString,
    payload,
    initialSolution,
    options,
    reportProgress,
    embeddedWasmBinary,
  } = e.data;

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
    return;
  }

  if (type === "SOLVE_BINARY") {
    try {
      if (embeddedWasmBinary !== undefined) {
        bindWorkerEmbeddedWasm("highs", embeddedWasmBinary);
      }
      const { result, runTime } = await solveBinaryWithHighs(
        payload,
        {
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
                onIncumbent: (incumbent: HighsBinaryIncumbentSnapshot) => {
                  const transfers: Transferable[] =
                    incumbent.colValue.byteLength > 0 && incumbent.colValue.buffer instanceof ArrayBuffer
                      ? [incumbent.colValue.buffer]
                      : [];
                  (self as unknown as Worker).postMessage(
                    {
                      type: "SOLVE_INCUMBENT",
                      id,
                      incumbent,
                    },
                    transfers
                  );
                },
              }
            : {}),
        },
        initialSolution
      );
      const transfers = collectBinaryResultTransferables(result);
      (self as unknown as Worker).postMessage(
        {
          type: "SOLVE_SUCCESS",
          id,
          result,
          runTime,
        },
        transfers
      );
    } catch (err: any) {
      self.postMessage({
        type: "SOLVE_ERROR",
        id,
        error: err?.message || String(err),
      });
    }
  }
};
