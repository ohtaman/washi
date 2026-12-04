import * as Modeler from "../../../../src/index.js";
import { HighsSolver } from "../../../../src/modeler/solvers/highs.js";
import { PumpkinSolver } from "../../../../src/modeler/solvers/pumpkin.js";
import { GLPKSolver, registerGLPKSolver } from "../../../../src/modeler/solvers/glpk.js";
import { Z3Solver, registerZ3Solver } from "../../../../src/modeler/solvers/z3.js";
import { resolveSolverAndOptionsWithWorkerDefault } from "../../../../src/modeler/solvers/browser-worker.js";

registerGLPKSolver();
registerZ3Solver();

export interface ExecutionResult {
  success: boolean;
  logs: string[];
  model?: Modeler.Model;
  error?: string;
  runTime?: number;
}

export interface ExecuteModelCodeOptions {
  defaultUseWorker?: boolean;
}

/**
 * Execute user JavaScript code inside the browser with the HiGHS Web Modeler environment
 */
export async function executeModelCode(
  code: string,
  options: ExecuteModelCodeOptions = {}
): Promise<ExecutionResult> {
  const defaultUseWorker = options.defaultUseWorker ?? false;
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

      override async solve(
        solverOrOptions?: Parameters<Modeler.Model["solve"]>[0],
        solveOptions?: Parameters<Modeler.Model["solve"]>[1]
      ) {
        const { activeSolver, activeOptions } = resolveSolverAndOptionsWithWorkerDefault(
          this.solver,
          Modeler.getSolver,
          solverOrOptions,
          solveOptions,
          defaultUseWorker
        );
        return super.solve(activeSolver, activeOptions);
      }

      override async check(
        solverOrOptions?: Parameters<Modeler.Model["check"]>[0],
        checkOptions?: Parameters<Modeler.Model["check"]>[1]
      ) {
        const { activeSolver, activeOptions } = resolveSolverAndOptionsWithWorkerDefault(
          this.solver,
          Modeler.getSolver,
          solverOrOptions,
          checkOptions,
          defaultUseWorker
        );
        return super.check(activeSolver, activeOptions);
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
