import {
  resolveWashiExerciseWasmUrls,
  type WashiExerciseRunResult,
  type WashiExerciseWasmUrls,
} from "./washi-runner.js";

interface WashiExerciseWorkerResponse {
  type?: string;
  requestId?: number;
  result?: WashiExerciseRunResult;
}

class LazyWashiExerciseClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private assetUrls: WashiExerciseWasmUrls | null = null;
  private pending: Map<
    number,
    {
      resolve: (res: WashiExerciseRunResult) => void;
      timerId: ReturnType<typeof setTimeout>;
    }
  > = new Map();

  private ensureWorker(): Worker {
    if (!this.worker) {
      if (!this.assetUrls) {
        this.assetUrls = resolveWashiExerciseWasmUrls();
      }
      this.worker = new Worker(new URL("./washi-worker.ts", import.meta.url), {
        type: "module",
      });
      this.worker.onmessage = (event: MessageEvent<WashiExerciseWorkerResponse>) => {
        const data = event.data;
        if (data?.type === "result" && typeof data.requestId === "number" && data.result) {
          const pendingEntry = this.pending.get(data.requestId);
          if (!pendingEntry) return;
          this.pending.delete(data.requestId);
          clearTimeout(pendingEntry.timerId);
          pendingEntry.resolve(data.result);
        }
      };
      this.worker.onerror = (ev: ErrorEvent) => {
        const message = ev.message || "WaSHI exercise worker crashed unexpectedly.";
        this.failAllAndReset(message);
      };
    }
    return this.worker;
  }

  private failAllAndReset(message: string): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timerId);
      entry.resolve({
        ok: false,
        logs: [],
        outputs: [],
        metrics: [],
        lpPreview: null,
        error: message,
        runTimeMs: 0,
      });
    }
    this.pending.clear();
  }

  run(
    code: string,
    inputs: unknown[],
    options: { timeoutMs?: number } = {}
  ): Promise<WashiExerciseRunResult> {
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (err: unknown) {
      return Promise.resolve({
        ok: false,
        logs: [],
        outputs: [],
        metrics: [],
        lpPreview: null,
        error: err instanceof Error ? err.message : String(err),
        runTimeMs: 0,
      });
    }
    const requestId = this.nextId++;
    const timeoutMs = options.timeoutMs ?? 30_000;

    return new Promise((resolve) => {
      const timerId = setTimeout(() => {
        this.failAllAndReset(
          `WaSHI execution timed out after ${Math.round(timeoutMs / 1000)}s.`
        );
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve,
        timerId,
      });

      try {
        worker.postMessage({
          requestId,
          code,
          inputs,
          assetUrls: this.assetUrls,
        });
      } catch (err: unknown) {
        this.pending.delete(requestId);
        clearTimeout(timerId);
        resolve({
          ok: false,
          logs: [],
          outputs: [],
          metrics: [],
          lpPreview: null,
          error: err instanceof Error ? err.message : String(err),
          runTimeMs: 0,
        });
      }
    });
  }
}

const sharedWashiExerciseClient = new LazyWashiExerciseClient();

export function runWashiExerciseInWorker(
  code: string,
  inputs: unknown[],
  options: { timeoutMs?: number } = {}
): Promise<WashiExerciseRunResult> {
  return sharedWashiExerciseClient.run(code, inputs, options);
}
