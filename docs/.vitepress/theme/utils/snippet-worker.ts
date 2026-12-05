import {
  runWashiSnippet,
  type SnippetRunPhase,
  type SnippetRunResult,
} from "./runSnippet";

interface SnippetWorkerRequest {
  requestId: number;
  rawCode: string;
  assetOrigin?: string;
}

type SnippetWorkerMessage =
  | { type: "phase"; requestId: number; phase: SnippetRunPhase }
  | { type: "result"; requestId: number; result: SnippetRunResult };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<SnippetWorkerRequest>) => void) | null;
  postMessage: (message: SnippetWorkerMessage) => void;
};

workerScope.onmessage = async (event: MessageEvent<SnippetWorkerRequest>) => {
  const { requestId, rawCode, assetOrigin } = event.data;
  try {
    const result = await runWashiSnippet(rawCode, {
      assetOrigin,
      onPhase: (phase) => {
        workerScope.postMessage({ type: "phase", requestId, phase });
      },
    });
    workerScope.postMessage({ type: "result", requestId, result });
  } catch (err: unknown) {
    workerScope.postMessage({
      type: "result",
      requestId,
      result: {
        logs: [],
        errorMsg: err instanceof Error ? err.message : String(err),
        loadTimeMs: 0,
        solveTimeMs: null,
        runTimeMs: 0,
        wasCached: false,
      },
    });
  }
};
