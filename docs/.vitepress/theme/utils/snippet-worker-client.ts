import type {
  SnippetRunOptions,
  SnippetRunPhase,
  SnippetRunResult,
} from "./runSnippet";

type SnippetWorkerResponse =
  | { type: "phase"; requestId?: number; phase?: SnippetRunPhase }
  | { type: "result"; requestId?: number; result?: SnippetRunResult };

class LazySnippetWorkerClient {
  private worker: Worker | null = null;
  private nextId = 1;
  private pending: Map<
    number,
    {
      resolve: (res: SnippetRunResult) => void;
      onPhase?: (phase: SnippetRunPhase) => void;
      timerId: ReturnType<typeof setTimeout>;
    }
  > = new Map();

  private ensureWorker(): Worker {
    if (!this.worker) {
      this.worker = new Worker(new URL("./snippet-worker.ts", import.meta.url), {
        type: "module",
      });
      this.worker.onmessage = (event: MessageEvent<SnippetWorkerResponse>) => {
        const data = event.data;
        if (
          data?.type === "phase" &&
          typeof data.requestId === "number" &&
          data.phase
        ) {
          this.pending.get(data.requestId)?.onPhase?.(data.phase);
          return;
        }
        if (
          data?.type === "result" &&
          typeof data.requestId === "number" &&
          data.result
        ) {
          const pendingEntry = this.pending.get(data.requestId);
          if (!pendingEntry) return;
          this.pending.delete(data.requestId);
          clearTimeout(pendingEntry.timerId);
          pendingEntry.resolve(data.result);
        }
      };
      this.worker.onerror = (ev: ErrorEvent) => {
        const message = ev.message || "Snippet worker crashed unexpectedly.";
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
        logs: [],
        errorMsg: message,
        loadTimeMs: 0,
        solveTimeMs: null,
        runTimeMs: 0,
        wasCached: false,
      });
    }
    this.pending.clear();
  }

  run(
    rawCode: string,
    options: SnippetRunOptions & { timeoutMs?: number } = {}
  ): Promise<SnippetRunResult> {
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (err: unknown) {
      return Promise.resolve({
        logs: [],
        errorMsg: err instanceof Error ? err.message : String(err),
        loadTimeMs: 0,
        solveTimeMs: null,
        runTimeMs: 0,
        wasCached: false,
      });
    }

    const requestId = this.nextId++;
    const timeoutMs = options.timeoutMs ?? 30_000;
    const assetOrigin =
      options.assetOrigin ??
      (typeof window !== "undefined" ? window.location.origin : undefined);

    return new Promise((resolve) => {
      const timerId = setTimeout(() => {
        this.failAllAndReset(
          `Snippet execution timed out after ${Math.round(timeoutMs / 1000)}s.`
        );
      }, timeoutMs);

      this.pending.set(requestId, {
        resolve,
        onPhase: options.onPhase,
        timerId,
      });

      try {
        worker.postMessage({
          requestId,
          rawCode,
          assetOrigin,
        });
      } catch (err: unknown) {
        this.pending.delete(requestId);
        clearTimeout(timerId);
        resolve({
          logs: [],
          errorMsg: err instanceof Error ? err.message : String(err),
          loadTimeMs: 0,
          solveTimeMs: null,
          runTimeMs: 0,
          wasCached: false,
        });
      }
    });
  }
}

const sharedSnippetWorkerClient = new LazySnippetWorkerClient();

export function runWashiSnippetInWorker(
  rawCode: string,
  options: SnippetRunOptions & { timeoutMs?: number } = {}
): Promise<SnippetRunResult> {
  return sharedSnippetWorkerClient.run(rawCode, options);
}
