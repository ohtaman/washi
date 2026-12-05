import type { ExecutionResult } from "./runner.js";
import type { PlaygroundAssetUrls } from "./playground-worker.js";

export type { PlaygroundAssetUrls } from "./playground-worker.js";

interface PlaygroundWorkerResponse {
  type?: string;
  requestId?: number;
  result?: ExecutionResult;
}

class LazyPlaygroundWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending: Map<
    number,
    {
      resolve: (res: ExecutionResult) => void;
      timerId: ReturnType<typeof setTimeout>;
    }
  > = new Map();

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL("./playground-worker.ts", import.meta.url), {
        type: "module",
      });
      this.worker.onmessage = (event: MessageEvent<PlaygroundWorkerResponse>) => {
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
        const message = ev.message || "Playground worker crashed unexpectedly.";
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
        success: false,
        logs: [],
        error: message,
        runTime: 0,
      });
    }
    this.pending.clear();
  }

  run(
    code: string,
    assetUrls?: PlaygroundAssetUrls | null,
    options: { timeoutMs?: number; defaultSolver?: string } = {}
  ): Promise<ExecutionResult> {
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (err: unknown) {
      return Promise.resolve({
        success: false,
        logs: [],
        error: err instanceof Error ? err.message : String(err),
        runTime: 0,
      });
    }

    const requestId = this.nextId++;
    const timeoutMs = options.timeoutMs ?? 30_000;

    return new Promise((resolve) => {
      const timerId = setTimeout(() => {
        this.failAllAndReset(
          `Playground execution timed out after ${Math.round(timeoutMs / 1000)}s.`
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
          assetUrls: assetUrls ?? null,
          ...(options.defaultSolver ? { defaultSolver: options.defaultSolver } : {}),
        });
      } catch (err: unknown) {
        this.pending.delete(requestId);
        clearTimeout(timerId);
        resolve({
          success: false,
          logs: [],
          error: err instanceof Error ? err.message : String(err),
          runTime: 0,
        });
      }
    });
  }
}

const sharedPlaygroundClient = new LazyPlaygroundWorkerClient();

export function executeModelCodeInWorker(
  code: string,
  assetUrls?: PlaygroundAssetUrls | null,
  options: { timeoutMs?: number; defaultSolver?: string } = {}
): Promise<ExecutionResult> {
  return sharedPlaygroundClient.run(code, assetUrls, options);
}
