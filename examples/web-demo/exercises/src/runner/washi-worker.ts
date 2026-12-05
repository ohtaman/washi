import {
  configureWashiExerciseWasmUrls,
  runWashiExerciseCode,
  type WashiExerciseRunResult,
  type WashiExerciseWasmUrls,
} from "./washi-runner.js";

interface WashiExerciseWorkerRequest {
  requestId: number;
  code: string;
  inputs: unknown[];
  assetUrls?: WashiExerciseWasmUrls | null;
}

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<WashiExerciseWorkerRequest>) => void) | null;
  postMessage: (message: {
    type: "result";
    requestId: number;
    result: WashiExerciseRunResult;
  }) => void;
};

workerScope.onmessage = async (event: MessageEvent<WashiExerciseWorkerRequest>) => {
  const { requestId, code, inputs, assetUrls } = event.data;
  const startMs = performance.now();
  try {
    configureWashiExerciseWasmUrls(assetUrls);
    const result = await runWashiExerciseCode(code, inputs);
    workerScope.postMessage({
      type: "result",
      requestId,
      result,
    });
  } catch (err: unknown) {
    workerScope.postMessage({
      type: "result",
      requestId,
      result: {
        ok: false,
        logs: [],
        outputs: [],
        metrics: [],
        lpPreview: null,
        error: err instanceof Error ? err.message : String(err),
        runTimeMs: Math.max(0, performance.now() - startMs),
      },
    });
  }
};
