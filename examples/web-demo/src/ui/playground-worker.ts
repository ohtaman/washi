import { setHighsWasmUrl } from "../../../../src/modeler/solvers/highs/loader.js";
import { setPumpkinWasmUrl } from "../../../../src/modeler/solvers/pumpkin/loader.js";
import { registerZ3Solver } from "../../../../src/modeler/solvers/z3/index.js";
import { executeModelCode, type ExecutionResult } from "./runner.js";

export interface PlaygroundAssetUrls {
  highsWasmUrl: string;
  pumpkinWasmUrl: string;
  z3JsUrl: string;
  z3WasmUrl: string;
}

interface PlaygroundWorkerRequest {
  requestId: number;
  code: string;
  assetUrls?: PlaygroundAssetUrls | null;
  defaultSolver?: string;
}

let assetsConfigured = false;

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<PlaygroundWorkerRequest>) => void) | null;
  postMessage: (message: {
    type: "result";
    requestId: number;
    result: ExecutionResult;
  }) => void;
};

workerScope.onmessage = async (event: MessageEvent<PlaygroundWorkerRequest>) => {
  const { requestId, code, assetUrls, defaultSolver } = event.data;
  try {
    if (!assetsConfigured && assetUrls) {
      assetsConfigured = true;
      setHighsWasmUrl(assetUrls.highsWasmUrl);
      setPumpkinWasmUrl(assetUrls.pumpkinWasmUrl);
      registerZ3Solver({ z3JsUrl: assetUrls.z3JsUrl, z3WasmUrl: assetUrls.z3WasmUrl });
    }
    const raw = await executeModelCode(
      code,
      defaultSolver ? { defaultSolver } : undefined
    );
    // `Model` instances contain functions/Maps and are omitted over postMessage; UI uses `modelSnapshot`.
    const { model: _omitModel, ...serializable } = raw;
    workerScope.postMessage({
      type: "result",
      requestId,
      result: serializable,
    });
  } catch (err: unknown) {
    workerScope.postMessage({
      type: "result",
      requestId,
      result: {
        success: false,
        logs: [],
        error: err instanceof Error ? err.message : String(err),
        runTime: 0,
      },
    });
  }
};
