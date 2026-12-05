import * as Modeler from "../../../../src/index.js";
import { HighsSolver } from "../../../../src/modeler/solvers/highs.js";
import { PumpkinSolver } from "../../../../src/modeler/solvers/pumpkin.js";
import { GLPKSolver, registerGLPKSolver } from "../../../../src/modeler/solvers/glpk.js";
import { Z3Solver, registerZ3Solver } from "../../../../src/modeler/solvers/z3.js";

registerGLPKSolver();
registerZ3Solver();

export interface PlaygroundVarSnapshot {
  name: string;
  type: string;
  value: number | boolean | null;
  reducedCost: number | null;
  lb: number;
  ub: number;
}

export interface PlaygroundModelSnapshot {
  status: string;
  hasPrimalSolution: boolean;
  objectiveValue: number | null;
  conflicts: string[];
  unsatCore: string[];
  lpString: string | null;
  lpError: string | null;
  variables: PlaygroundVarSnapshot[];
}

export interface ExecutionResult {
  success: boolean;
  logs: string[];
  model?: Modeler.Model;
  modelSnapshot?: PlaygroundModelSnapshot;
  error?: string;
  runTime?: number;
}

export function createPlaygroundModelSnapshot(model: Modeler.Model): PlaygroundModelSnapshot {
  let lpString: string | null = null;
  let lpError: string | null = null;
  try {
    lpString = model.toLpString();
  } catch (err) {
    lpError = err instanceof Error ? err.message : String(err);
  }

  const variables: PlaygroundVarSnapshot[] = [];
  for (const v of model.variables.values()) {
    const rawVal =
      v.type === "Boolean" ? (model.values.get(v.name) ?? null) : (v.value ?? null);
    variables.push({
      name: v.name,
      type: v.type,
      value: typeof rawVal === "boolean" || typeof rawVal === "number" ? rawVal : null,
      reducedCost: typeof v.reducedCost === "number" ? v.reducedCost : null,
      lb: v.lb,
      ub: v.ub,
    });
  }

  return {
    status: model.status,
    hasPrimalSolution: Boolean(model.hasPrimalSolution),
    objectiveValue: typeof model.objectiveValue === "number" ? model.objectiveValue : null,
    conflicts: Array.isArray(model.conflicts) ? [...model.conflicts] : [],
    unsatCore: Array.isArray(model.unsatCore) ? [...model.unsatCore] : [],
    lpString,
    lpError,
    variables,
  };
}

export interface ExecuteModelCodeOptions {
  defaultSolver?: string;
}

/**
 * Execute user JavaScript code inside the browser with the HiGHS Web Modeler environment
 */
export async function executeModelCode(
  code: string,
  options: ExecuteModelCodeOptions = {}
): Promise<ExecutionResult> {
  const logs: string[] = [];
  const originalLog = console.log;
  const originalWarn = console.warn;
  const originalError = console.error;

  const customLog = (...args: any[]) => {
    logs.push(args.map(a => (typeof a === "object" ? JSON.stringify(a, null, 2) : String(a))).join(" "));
    originalLog(...args);
  };

  const customWarn = (...args: any[]) => {
    logs.push("[WARN] " + args.map(a => String(a)).join(" "));
    originalWarn(...args);
  };

  const customError = (...args: any[]) => {
    logs.push("[ERROR] " + args.map(a => String(a)).join(" "));
    originalError(...args);
  };

  const startTime = performance.now();

  try {
    if (options.defaultSolver) {
      Modeler.setDefaultSolver(options.defaultSolver);
    }
    console.log = customLog;
    console.warn = customWarn;
    console.error = customError;

    // Build context with all modeler exports
    const context: Record<string, any> = {
      ...Modeler,
      HighsSolver,
      PumpkinSolver,
      GLPKSolver,
      Z3Solver,
      console: { log: customLog, warn: customWarn, error: customError },
    };

    // We detect models created inside the code
    const modelsCreated: Modeler.Model[] = [];

    // Proxy the constructors to intercept created instances
    class InterceptedModel extends Modeler.Model {
      constructor(...args: any[]) {
        super(...args);
        modelsCreated.push(this);
      }
    }

    context.Model = InterceptedModel;

    // Asynchronous Function wrapper
    const keys = Object.keys(context);
    const values = Object.values(context);

    const asyncFunction = new Function(
      ...keys,
      `return (async () => {
        ${code}
      })();`
    );

    await asyncFunction(...values);

    const endTime = performance.now();
    const duration = (endTime - startTime) / 1000;

    const primaryModel = modelsCreated[modelsCreated.length - 1];

    return {
      success: true,
      logs,
      model: primaryModel,
      ...(primaryModel ? { modelSnapshot: createPlaygroundModelSnapshot(primaryModel) } : {}),
      runTime: duration,
    };
  } catch (err: any) {
    const endTime = performance.now();
    return {
      success: false,
      logs,
      error: err?.message || String(err),
      runTime: (endTime - startTime) / 1000,
    };
  } finally {
    console.log = originalLog;
    console.warn = originalWarn;
    console.error = originalError;
  }
}
