import type {
  ColumnGenerationOptions,
  ColumnGenerationResult,
  ColumnProposal,
  PricingContext,
} from "./types.js";
import { Constraint } from "../modeler/constraint.js";
import { Var } from "../modeler/variable.js";
import type { Model } from "../modeler/model.js";

const ARTIFICIAL_TOL = 1e-6;

function getLinearConstraints(master: Model): Constraint[] {
  const list: Constraint[] = [];
  for (const c of master.constraints.values()) {
    if (c instanceof Constraint) {
      list.push(c);
    }
  }
  return list;
}

function computeArtificialPenalty(master: Model, explicitPenalty?: number): number {
  if (explicitPenalty !== undefined) {
    if (typeof explicitPenalty !== "number" || !Number.isFinite(explicitPenalty) || explicitPenalty <= 0) {
      throw new Error(
        `ColumnGeneration option "artificialPenalty" must be a positive finite number, received ${String(explicitPenalty)}.`
      );
    }
    return explicitPenalty;
  }

  let maxAbsCoeff = 0;
  const obj = master.objective();
  const terms = "terms" in obj ? obj.terms : "linearTerms" in obj ? obj.linearTerms : undefined;
  if (terms) {
    for (const coeff of terms.values()) {
      const abs = Math.abs(coeff);
      if (Number.isFinite(abs) && abs > maxAbsCoeff) {
        maxAbsCoeff = abs;
      }
    }
  }
  return Math.max(1e6, maxAbsCoeff * 1e4);
}

function injectPhaseIArtificialColumns(
  master: Model,
  linearConstraints: ReadonlyArray<Constraint>,
  penalty: number,
  isMaximize: boolean
): Var[] {
  const artificialCost = isMaximize ? -penalty : penalty;
  const artificialVars: Var[] = [];
  let seq = 0;

  const nextUniqueName = (suffix: string): string => {
    let candidate = `__cg_artificial_${suffix}_${++seq}`;
    while (master.variables.has(candidate)) {
      candidate = `__cg_artificial_${suffix}_${++seq}`;
    }
    return candidate;
  };

  for (const c of linearConstraints) {
    if (c.sense === ">=") {
      artificialVars.push(
        master.column({
          name: nextUniqueName("pos"),
          type: "Continuous",
          lb: 0,
          cost: artificialCost,
          coefficients: [[c, 1]],
        })
      );
    } else if (c.sense === "<=") {
      artificialVars.push(
        master.column({
          name: nextUniqueName("neg"),
          type: "Continuous",
          lb: 0,
          cost: artificialCost,
          coefficients: [[c, -1]],
        })
      );
    } else if (c.sense === "==") {
      artificialVars.push(
        master.column({
          name: nextUniqueName("pos"),
          type: "Continuous",
          lb: 0,
          cost: artificialCost,
          coefficients: [[c, 1]],
        })
      );
      artificialVars.push(
        master.column({
          name: nextUniqueName("neg"),
          type: "Continuous",
          lb: 0,
          cost: artificialCost,
          coefficients: [[c, -1]],
        })
      );
    }
  }

  return artificialVars;
}

/**
 * Solve a problem using Column Generation (Dantzig-Wolfe decomposition).
 *
 * Column Generation starts with a Restricted Master Problem (RMP) containing a small set of initial columns
 * (or automatically injects temporary penalized Phase-I artificial slack columns when the initial RMP is empty
 * or infeasible), repeatedly solves its continuous LP relaxation to obtain dual values (shadow prices), and
 * calls a user-provided `pricing` subproblem callback to identify new columns with improving reduced costs.
 * Once no improving columns exist, it removes any temporary Phase-I artificial columns and optionally solves
 * the master as a Mixed-Integer Program (MIP) to produce an integer solution.
 *
 * @param options Column generation options including master model and pricing callback
 * @returns Result object containing status, objective, iterations, columns added, and final variable values
 *
 * @example
 * ```ts
 * const result = await master.solveColumnGeneration({
 *   pricing: async () => {
 *     const sub = new Model("Pricing");
 *     const a = sub.integer("a", { lb: 0, ub: 2 });
 *     sub.objective(maximize(expr`${(demandA.dual ?? 0)} * ${a}`));
 *     sub.constraint(expr`45 * ${a} <= 100`);
 *     await sub.solve();
 *     return {
 *       cost: 1,
 *       type: "Integer",
 *       coefficients: { demand_A: a.value ?? 0 },
 *     };
 *   },
 *   finalizeAsMIP: true,
 * });
 * ```
 */
export async function solveColumnGeneration<TColumnMeta = unknown>(
  options: ColumnGenerationOptions<TColumnMeta>
): Promise<ColumnGenerationResult<TColumnMeta>> {
  const master = options.master;
  if (!master) {
    throw new Error("A master Model must be provided for solveColumnGeneration.");
  }

  const {
    pricing,
    maxIterations = 100,
    reducedCostTolerance = 1e-6,
    finalizeAsMIP = true,
    autoPhaseI = true,
    artificialPenalty,
    solver,
    solverOptions,
    onIteration,
  } = options;

  const isMaximize = master.sense.toLowerCase() === "maximize";

  const pricingFn = pricing;
  if (!pricingFn) {
    throw new Error(
      "The 'pricing' callback must be provided in ColumnGenerationOptions."
    );
  }

  const penalty = autoPhaseI ? computeArtificialPenalty(master, artificialPenalty) : 0;

  const generatedColumns: Array<{
    variable: Var;
    proposal: ColumnProposal<TColumnMeta>;
  }> = [];

  let relaxationObjectiveValue: number | null = null;
  let iterations = 0;
  let lastStatus = master.status;

  let artificialVars: Var[] = [];
  let phaseIInjected = false;
  const cleanupArtificials = (): void => {
    if (artificialVars.length > 0) {
      master.removeVariables(artificialVars);
      artificialVars = [];
    }
  };

  try {
    const initialLinearConstraints = getLinearConstraints(master);
    if (autoPhaseI && master.variables.size === 0 && initialLinearConstraints.length > 0) {
      artificialVars = injectPhaseIArtificialColumns(
        master,
        initialLinearConstraints,
        penalty,
        isMaximize
      );
      phaseIInjected = true;
    }

    for (let iter = 1; iter <= maxIterations; iter++) {
      iterations = iter;

      // 1. Solve Restricted Master Problem (RMP) continuous LP relaxation
      let status = await master.relax(solver, solverOptions);
      if (
        iter === 1 &&
        autoPhaseI &&
        !phaseIInjected &&
        (status === "Infeasible" || status === "Unknown") &&
        initialLinearConstraints.length > 0
      ) {
        artificialVars = injectPhaseIArtificialColumns(
          master,
          initialLinearConstraints,
          penalty,
          isMaximize
        );
        phaseIInjected = true;
        status = await master.relax(solver, solverOptions);
      }
      lastStatus = status;

      if ((status !== "Optimal" && status !== "Feasible") || !master.solution) {
        // If RMP relaxation is infeasible or errored, stop early
        break;
      }

      relaxationObjectiveValue = master.objectiveValue;
      const masterSol = master.solution;
      const duals = masterSol.duals || {};

      const getDual = (constraintOrName: Constraint | string): number => {
        if (typeof constraintOrName === "string") {
          return duals[constraintOrName] ?? 0;
        }
        return constraintOrName.dual ?? (constraintOrName.name ? duals[constraintOrName.name] ?? 0 : 0);
      };

      const pricingContext: PricingContext<TColumnMeta> = {
        iteration: iter,
        duals,
        getDual,
        masterSolution: masterSol,
        reducedCostTolerance,
        master,
      };

      // 2. Call pricing subproblem
      const proposalOrProposals = await pricingFn(pricingContext);

      const proposals: Array<ColumnProposal<TColumnMeta>> = [];
      if (proposalOrProposals) {
        if (Array.isArray(proposalOrProposals)) {
          proposals.push(...proposalOrProposals);
        } else {
          proposals.push(proposalOrProposals);
        }
      }

      // 3. Filter proposals by improving reduced cost
      const improvingProposals: Array<ColumnProposal<TColumnMeta>> = [];
      for (const proposal of proposals) {
        let rc = proposal.reducedCost;

        // If reducedCost is not explicitly provided, calculate it: rc = cost - sum(pi_i * a_i)
        if (typeof rc !== "number" || !Number.isFinite(rc)) {
          let dualContrib = 0;
          const coeffs = proposal.coefficients;
          if (Array.isArray(coeffs)) {
            for (const item of coeffs) {
              if (Array.isArray(item)) {
                dualContrib += item[1] * getDual(item[0]);
              } else if (item && typeof item === "object") {
                dualContrib += item.coeff * getDual(item.constraint);
              }
            }
          } else if (coeffs instanceof Map) {
            for (const [c, coeff] of coeffs.entries()) {
              dualContrib += coeff * getDual(c);
            }
          } else if (coeffs && typeof coeffs === "object") {
            for (const [cName, coeff] of Object.entries(coeffs)) {
              dualContrib += coeff * getDual(cName);
            }
          }
          rc = proposal.cost - dualContrib;
        }

        const isImproving = isMaximize
          ? rc > reducedCostTolerance
          : rc < -reducedCostTolerance;

        if (isImproving) {
          improvingProposals.push(proposal);
        }
      }

      if (onIteration) {
        onIteration({
          iteration: iter,
          relaxationObjective: relaxationObjectiveValue,
          columnsAdded: generatedColumns.length + improvingProposals.length,
          proposedColumns: improvingProposals,
        });
      }

      // 4. Terminate if no improving columns found
      if (improvingProposals.length === 0) {
        break;
      }

      // 5. Inject new columns into the master model
      for (const proposal of improvingProposals) {
        const colVar = master.column({
          name: proposal.name,
          type: proposal.type || "Continuous",
          lb: proposal.lb,
          ub: proposal.ub,
          cost: proposal.cost,
          coefficients: proposal.coefficients,
        });
        generatedColumns.push({ variable: colVar, proposal });
      }
    }

    // Remove temporary Phase-I artificial variables and verify genuine LP feasibility
    if (artificialVars.length > 0) {
      let maxArtificialVal = 0;
      for (const v of artificialVars) {
        const val = Math.abs(v.value ?? 0);
        if (val > maxArtificialVal) {
          maxArtificialVal = val;
        }
      }
      cleanupArtificials();

      if (
        (lastStatus !== "Optimal" && lastStatus !== "Feasible") ||
        maxArtificialVal > ARTIFICIAL_TOL
      ) {
        lastStatus = "Infeasible";
        relaxationObjectiveValue = null;
      } else {
        // Re-solve clean LP relaxation without artificial variables so objective, duals, and values are exact
        const cleanStatus = await master.relax(solver, solverOptions);
        lastStatus = cleanStatus;
        relaxationObjectiveValue =
          cleanStatus === "Optimal" || cleanStatus === "Feasible"
            ? master.objectiveValue
            : null;
      }
    }
  } finally {
    cleanupArtificials();
  }

  // 6. Optionally finalize as MIP
  let finalObjective = relaxationObjectiveValue;
  if (finalizeAsMIP && (lastStatus === "Optimal" || lastStatus === "Feasible")) {
    const mipStatus = await master.solve(solver, solverOptions);
    lastStatus = mipStatus;
    finalObjective =
      mipStatus === "Optimal" || mipStatus === "Feasible"
        ? master.objectiveValue
        : null;
  }

  const hasValidFinalSolution = lastStatus === "Optimal" || lastStatus === "Feasible";
  const values: Record<string, number> = {};
  if (hasValidFinalSolution) {
    for (const v of master.variables.values()) {
      if (v instanceof Var && v.value !== null) {
        values[v.name] = v.value;
      }
    }
  }

  const result: ColumnGenerationResult<TColumnMeta> = {
    status: lastStatus,
    objectiveValue: hasValidFinalSolution ? finalObjective : null,
    relaxationObjectiveValue,
    iterations,
    columnsAdded: generatedColumns.length,
    generatedColumns,
    master,
    values,
  };

  (master as { decomposition?: unknown }).decomposition = result;
  return result;
}
