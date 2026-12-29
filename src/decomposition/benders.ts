import type {
  BendersCut,
  BendersOptions,
  BendersResult,
  BendersSubproblemContext,
} from "./types.js";
import type { Model } from "../modeler/model.js";
import { Var } from "../modeler/variable.js";
import type { Solver, SolverOptions } from "../modeler/solvers/types.js";
import { LinExpr } from "../modeler/expression.js";
import { Constraint } from "../modeler/constraint.js";
import { minimize } from "../modeler/objective.js";

const autoCreatedThetaVars = new WeakSet<Var>();
const FEASIBILITY_VIOLATION_TOL = 1e-7;

function isModelLike(val: unknown): val is Model {
  return Boolean(
    val &&
    typeof val === "object" &&
    "constraints" in val &&
    "variables" in val &&
    typeof (val as Model).solve === "function"
  );
}

function getLinearObjCoeff(master: Model, targetVar: Var): number {
  const obj = master.objective();
  if ("terms" in obj) {
    return obj.terms.get(targetVar) ?? 0;
  }
  if ("linearTerms" in obj) {
    return obj.linearTerms.get(targetVar) ?? 0;
  }
  return 0;
}

interface LinkingMeta {
  origConstraint: Constraint;
  subConstr: Constraint;
  masterTerms: Array<[Var, number]>;
  masterFixedSum: number;
  baseRhs: number;
}

async function generateFeasibilityCutFromPhaseI(
  subModel: Model,
  processedLinking: ReadonlyArray<LinkingMeta>,
  solver: Solver | string | undefined,
  solverOptions: SolverOptions | undefined,
  iterationIndex: number,
  originalSubStatus: "Infeasible" | "Unknown"
): Promise<BendersCut | null> {
  const ModelCtor = subModel.constructor as new (name?: string) => Model;
  const phase1 = new ModelCtor(`__benders_phase1_${iterationIndex}`);

  const varMap = new Map<Var, Var>();
  for (const v of subModel.variables.values()) {
    if (v instanceof Var) {
      const cloned = phase1.continuous(v.name, { lb: v.lb, ub: v.ub });
      varMap.set(v, cloned);
    }
  }

  const linkingBySubConstrName = new Map<string, LinkingMeta>();
  for (const p of processedLinking) {
    linkingBySubConstrName.set(p.subConstr.name, p);
  }

  const phase1LinkConstr = new Map<LinkingMeta, Constraint>();
  const slacks: Var[] = [];
  let slackSeq = 0;

  for (const c of subModel.constraints.values()) {
    if (!(c instanceof Constraint)) {
      throw new Error(
        `Benders auto-feasibility cut at iteration ${iterationIndex} requires a continuous LP subproblem (found non-linear/logical constraint).`
      );
    }
    if (c.lhs.hasNonlinearTerms()) {
      throw new Error(
        `Benders auto-feasibility cut at iteration ${iterationIndex} does not support nonlinear subproblem constraint "${c.name}".`
      );
    }

    const p1Lhs = new LinExpr();
    for (const [v, coeff] of c.lhs.terms.entries()) {
      const mapped = varMap.get(v);
      if (!mapped) {
        throw new Error(
          `Benders Phase-I subproblem variable "${v.name}" was not registered on subproblem model.`
        );
      }
      p1Lhs.addTerm(mapped, coeff);
    }
    const rhsConst = c.rhs - (c.lhs.constant || 0);

    if (c.sense === "<=") {
      const sNeg = phase1.continuous(`__p1_sneg_${++slackSeq}`, { lb: 0 });
      p1Lhs.addTerm(sNeg, -1);
      slacks.push(sNeg);
    } else if (c.sense === ">=") {
      const sPos = phase1.continuous(`__p1_spos_${++slackSeq}`, { lb: 0 });
      p1Lhs.addTerm(sPos, 1);
      slacks.push(sPos);
    } else if (c.sense === "==") {
      const sPos = phase1.continuous(`__p1_spos_${++slackSeq}`, { lb: 0 });
      const sNeg = phase1.continuous(`__p1_sneg_${++slackSeq}`, { lb: 0 });
      p1Lhs.addTerm(sPos, 1);
      p1Lhs.addTerm(sNeg, -1);
      slacks.push(sPos, sNeg);
    } else {
      throw new Error(
        `Benders auto-feasibility cut does not support constraint sense "${c.sense}" in "${c.name}".`
      );
    }

    const p1Constr = new Constraint(p1Lhs, c.sense, rhsConst, c.name);
    phase1.constraint(p1Constr);

    const linkMeta = linkingBySubConstrName.get(c.name);
    if (linkMeta) {
      phase1LinkConstr.set(linkMeta, p1Constr);
    }
  }

  const objExpr = new LinExpr();
  for (const s of slacks) {
    objExpr.addTerm(s, 1);
  }
  phase1.objective(minimize(objExpr));

  const p1Status = await phase1.solve(solver, { ...solverOptions, relax: true });
  if (p1Status === "Infeasible") {
    // Subproblem variable bounds themselves are contradictory regardless of master decisions
    const constantCut = new Constraint(new LinExpr(), ">=", 1, `__benders_feas_cut_${iterationIndex}`);
    return {
      kind: "feasibility",
      constraint: constantCut,
      name: constantCut.name,
    };
  }
  if (p1Status !== "Optimal" && p1Status !== "Feasible") {
    if (originalSubStatus === "Unknown") {
      return null;
    }
    throw new Error(
      `Benders Phase-I elastic LP failed at iteration ${iterationIndex} with status "${p1Status}".`
    );
  }

  const violation = phase1.objectiveValue;
  if (typeof violation !== "number" || !Number.isFinite(violation) || violation <= FEASIBILITY_VIOLATION_TOL) {
    if (originalSubStatus === "Unknown") {
      return null;
    }
    throw new Error(
      `Benders subproblem reported "Infeasible" at iteration ${iterationIndex}, but Phase-I elastic LP found zero violation (${String(violation)}).`
    );
  }

  // By LP strong/weak duality on the Phase-I minimization problem:
  //   w(y) >= w(y_hat) - sum_p dual_p * B_p^T (y - y_hat)
  // Feasibility requires w(y) <= 0, yielding the valid Benders feasibility cut:
  //   sum_p dual_p * (B_p^T y) >= w(y_hat) + sum_p dual_p * (B_p^T y_hat)
  // This identity automatically accounts for all subproblem constraints and finite variable bounds [lb, ub].
  let cutConstantRhs = violation;
  const masterCutCoeffs = new Map<Var, number>();
  const dualValues: Record<string, number> = {};

  for (const p of processedLinking) {
    const p1Constr = phase1LinkConstr.get(p);
    const dual = p1Constr ? (phase1.solution?.duals[p1Constr.name] ?? p1Constr.dual ?? 0) : 0;
    if (Math.abs(dual) > 1e-12) {
      dualValues[p.subConstr.name] = dual;
      cutConstantRhs += dual * p.masterFixedSum;
      for (const [mVar, coeff] of p.masterTerms) {
        const currentCoeff = masterCutCoeffs.get(mVar) ?? 0;
        masterCutCoeffs.set(mVar, currentCoeff + dual * coeff);
      }
    }
  }

  const cutLhs = new LinExpr();
  for (const [mVar, coeff] of masterCutCoeffs.entries()) {
    if (Math.abs(coeff) > 1e-12) {
      cutLhs.addTerm(mVar, coeff);
    }
  }

  const cutConstraint = new Constraint(
    cutLhs,
    ">=",
    cutConstantRhs,
    `__benders_feas_cut_${iterationIndex}`
  );

  return {
    kind: "feasibility",
    constraint: cutConstraint,
    name: cutConstraint.name,
    dualValues,
  };
}

async function generateBendersCutFromSubproblem(
  subModel: Model,
  rawLinking: ReadonlyArray<Constraint>,
  master: Model,
  thetaVar: Var,
  masterValues: Record<string, number>,
  masterDirectObjective: number | null,
  isMinimize: boolean,
  solver?: Solver | string,
  solverOptions?: SolverOptions,
  iterationIndex = 1
): Promise<BendersCut | null> {
  if (subModel.sense.toLowerCase() !== master.sense.toLowerCase()) {
    throw new Error(
      `Benders auto-cut generation requires master and subproblem to share the same objective sense ` +
        `(master is "${master.sense}", subproblem is "${subModel.sense}").`
    );
  }

  const processedLinking: LinkingMeta[] = [];

  for (let idx = 0; idx < rawLinking.length; idx++) {
    const origConstr = rawLinking[idx];
    const lhs = origConstr.lhs;
    const sense = origConstr.sense;
    const rhsConst = origConstr.rhs - (lhs.constant || 0);

    const subTerms: Array<[Var, number]> = [];
    const masterTerms: Array<[Var, number]> = [];
    let masterFixedSum = 0;

    for (const [v, coeff] of lhs.terms.entries()) {
      const masterCandidate = master.variables.get(v.name);
      const isMasterVar = v.ownerModel === master || masterCandidate instanceof Var;
      if (isMasterVar) {
        masterTerms.push([v, coeff]);
        const mVal = masterValues[v.name] ?? 0;
        masterFixedSum += coeff * mVal;
      } else {
        subTerms.push([v, coeff]);
      }
    }

    const subRhs = rhsConst - masterFixedSum;
    const subLhs = new LinExpr();
    for (const [sv, coeff] of subTerms) {
      subLhs.addTerm(sv, coeff);
    }

    const subConstrName = `__benders_link_${iterationIndex}_${idx}`;
    const subConstr = new Constraint(subLhs, sense, subRhs, subConstrName);
    subModel.constraint(subConstr);
    processedLinking.push({
      origConstraint: origConstr,
      subConstr,
      masterTerms,
      masterFixedSum,
      baseRhs: rhsConst,
    });
  }

  // Solve subproblem as continuous LP
  const subStatus = await subModel.solve(solver, { ...solverOptions, relax: true });
  if (subStatus === "Infeasible" || subStatus === "Unknown") {
    // Phase-I elastic LP certifies infeasibility mathematically (w* > 0) even when
    // backends such as GLPK with presolve report GLP_UNDEF ("Unknown") for infeasible LPs.
    const feasCut = await generateFeasibilityCutFromPhaseI(
      subModel,
      processedLinking,
      solver,
      solverOptions,
      iterationIndex,
      subStatus
    );
    if (feasCut) {
      return feasCut;
    }
  }
  if (subStatus !== "Optimal" && subStatus !== "Feasible") {
    throw new Error(
      `Benders subproblem failed at iteration ${iterationIndex} with status "${subStatus}". ` +
        `Auto-cut generation requires an Optimal, Feasible, or Infeasible subproblem.`
    );
  }

  const subObj = subModel.objectiveValue;
  if (typeof subObj !== "number" || !Number.isFinite(subObj)) {
    throw new Error(
      `Benders subproblem returned invalid objectiveValue (${String(subObj)}) at iteration ${iterationIndex}.`
    );
  }
  if (autoCreatedThetaVars.has(thetaVar) && subObj < thetaVar.lb - 1e-6) {
    throw new Error(
      `Benders auto-created "__benders_theta" (lb: ${thetaVar.lb}) cannot represent negative subproblem cost (${subObj}) at iteration ${iterationIndex}. ` +
        `Define an explicit theta variable with a negative lower bound and pass options.theta.`
    );
  }
  const currentThetaVal = masterValues[thetaVar.name] ?? 0;

  const tolerance = 1e-4;
  const needsCut = isMinimize
    ? currentThetaVal < subObj - tolerance
    : currentThetaVal > subObj + tolerance;

  if (!needsCut) {
    return null;
  }

  // Construct exact Benders optimality cut using strong/weak duality:
  //   Minimize: theta + sum_p dual_p * (B_p^T y) >= subObj + sum_p dual_p * (B_p^T y_hat)
  //   Maximize: theta + sum_p dual_p * (B_p^T y) <= subObj + sum_p dual_p * (B_p^T y_hat)
  // Using subObj + sum_p dual_p * masterFixedSum automatically accounts for all subproblem
  // constraints, objective constants, and active finite variable bounds [lb, ub].
  let cutConstantRhs = subObj;
  const masterCutCoeffs = new Map<Var, number>();
  const dualValues: Record<string, number> = {};

  for (const p of processedLinking) {
    const dual = subModel.solution?.duals[p.subConstr.name] ?? p.subConstr.dual ?? 0;
    if (Math.abs(dual) > 1e-12) {
      dualValues[p.subConstr.name] = dual;
      cutConstantRhs += dual * p.masterFixedSum;
      for (const [mVar, coeff] of p.masterTerms) {
        const currentCoeff = masterCutCoeffs.get(mVar) ?? 0;
        masterCutCoeffs.set(mVar, currentCoeff + dual * coeff);
      }
    }
  }

  const cutLhs = new LinExpr();
  cutLhs.addTerm(thetaVar, 1);
  for (const [mVar, coeff] of masterCutCoeffs.entries()) {
    if (Math.abs(coeff) > 1e-12) {
      cutLhs.addTerm(mVar, coeff);
    }
  }

  const cutConstraint = new Constraint(
    cutLhs,
    isMinimize ? ">=" : "<=",
    cutConstantRhs,
    `__benders_opt_cut_${iterationIndex}`
  );

  const totalEvaluatedObj = (masterDirectObjective ?? 0) + subObj;

  return {
    kind: "optimality",
    constraint: cutConstraint,
    name: cutConstraint.name,
    totalObjective: totalEvaluatedObj,
    dualValues,
  };
}

function resolveCutTotalObjective(
  cut: BendersCut,
  masterDirectObjective: number | null
): number | undefined {
  const providedFields: string[] = [];
  if (cut.totalObjective !== undefined) providedFields.push("totalObjective");
  if (cut.stage2Objective !== undefined) providedFields.push("stage2Objective");
  if (cut.subproblemObjective !== undefined) providedFields.push("subproblemObjective");

  if (providedFields.length > 1) {
    throw new Error(
      `BendersCut objective fields (${providedFields.join(", ")}) are mutually exclusive; specify at most one.`
    );
  }

  if (cut.kind === "feasibility") {
    return undefined;
  }

  if (typeof cut.totalObjective === "number" && Number.isFinite(cut.totalObjective)) {
    return cut.totalObjective;
  }
  if (typeof cut.stage2Objective === "number" && Number.isFinite(cut.stage2Objective)) {
    return (masterDirectObjective ?? 0) + cut.stage2Objective;
  }
  if (typeof cut.subproblemObjective === "number" && Number.isFinite(cut.subproblemObjective)) {
    return cut.subproblemObjective;
  }
  return undefined;
}

/**
 * Solve a problem using Benders Decomposition.
 *
 * Benders Decomposition partitions a problem into a Master Problem (containing complicating variables,
 * such as discrete binary/integer design decisions, and an auxiliary objective estimator variable)
 * and a Subproblem (typically a continuous LP or independent operational model).
 *
 * The master problem is solved iteratively, passing its tentative decision values to the subproblem callback.
 * The subproblem callback evaluates feasibility and optimality, returning a linked subproblem `Model` (for
 * automatic optimality and Phase-I feasibility cut generation) or manual Benders cuts to be dynamically added
 * to the master until bounds converge.
 *
 * @param options Benders options including master model and subproblem callback
 * @returns Result object containing status, objective, bounds, gap, iterations, and variable values
 *
 * @example
 * ```ts
 * const result = await master.solveBenders({
 *   subproblem: () => {
 *     const sub = new Model("OperationalSub");
 *     const x = sub.continuous("x", { lb: 0 });
 *     sub.objective(minimize(expr`2 * ${x}`));
 *     sub.constraint(expr`${x} >= 30`, "demand");
 *     sub.link(expr`${x} <= 50 * ${openVar}`);
 *     return sub;
 *   },
 *   gapTolerance: 1e-4,
 * });
 * ```
 */
export async function solveBenders(
  options: BendersOptions
): Promise<BendersResult> {
  const master = options.master;
  if (!master) {
    throw new Error("A master Model must be provided for solveBenders.");
  }

  const {
    subproblem,
    maxIterations = 100,
    gapTolerance = 1e-4,
    solver,
    solverOptions,
    onIteration,
  } = options;

  let thetaVar: Var | undefined;
  if (options.theta !== undefined) {
    if (typeof options.theta === "string") {
      const candidate = master.variables.get(options.theta);
      if (!(candidate instanceof Var)) {
        throw new Error(
          `Benders option "theta" references variable "${options.theta}", which was not found on the master model.`
        );
      }
      thetaVar = candidate;
    } else {
      thetaVar = options.theta;
    }
  }
  if (!thetaVar) {
    for (const v of master.variables.values()) {
      if (v instanceof Var && (v.name === "theta" || v.name === "__benders_theta")) {
        thetaVar = v;
        break;
      }
    }
  }

  let cutsAdded = 0;
  let iterations = 0;
  let lastStatus = master.status;
  let lowerBound: number | undefined;
  let upperBound: number | undefined;
  let currentGap: number | undefined;
  let bestIncumbentValues: Record<string, number> = {};
  let bestEvaluatedObjective: number | null = null;

  for (let iter = 1; iter <= maxIterations; iter++) {
    iterations = iter;

    // 1. Solve the master problem
    const status = await master.solve(solver, solverOptions);
    lastStatus = status;

    if (status !== "Optimal" && status !== "Feasible") {
      break;
    }

    const masterObj = master.objectiveValue;
    const isMinimize = master.sense.toLowerCase() === "minimize";

    if (isMinimize) {
      lowerBound = masterObj !== null ? masterObj : lowerBound;
    } else {
      upperBound = masterObj !== null ? masterObj : upperBound;
    }

    // Extract master variable values
    const masterValues: Record<string, number> = {};
    for (const v of master.variables.values()) {
      if (v instanceof Var && v.value !== null) {
        masterValues[v.name] = v.value;
      }
    }

    const getMasterValue = (vOrName: Var | string): number => {
      if (typeof vOrName === "string") {
        return masterValues[vOrName] ?? 0;
      }
      return vOrName.value ?? (vOrName.name ? masterValues[vOrName.name] ?? 0 : 0);
    };

    const thetaContribution = thetaVar
      ? getLinearObjCoeff(master, thetaVar) * (masterValues[thetaVar.name] ?? 0)
      : 0;
    const masterDirectObjective =
      masterObj !== null ? masterObj - thetaContribution : null;

    const context: BendersSubproblemContext = {
      iteration: iter,
      masterValues,
      getMasterValue,
      masterObjective: masterObj,
      masterDirectObjective,
      lowerBound,
      upperBound,
      master,
    };

    // 2. Evaluate the subproblem
    const rawSubOutput = await subproblem(context);
    const cuts: BendersCut[] = [];

    if (rawSubOutput) {
      if (isModelLike(rawSubOutput)) {
        // Automatic Benders cut generation from subproblem Model!
        const subModel: Model = rawSubOutput;
        const rawLinking = subModel.linkingConstraints;

        if (!thetaVar) {
          if (!isMinimize) {
            throw new Error(
              `Benders auto-cut generation requires an explicit options.theta variable for Maximize master models.`
            );
          }
          thetaVar = master.continuous("__benders_theta", { lb: 0 });
          master.objective(minimize(master.objective().add(thetaVar)));
          autoCreatedThetaVars.add(thetaVar);
        }

        const autoCut = await generateBendersCutFromSubproblem(
          subModel,
          rawLinking,
          master,
          thetaVar,
          masterValues,
          masterDirectObjective,
          isMinimize,
          solver,
          solverOptions,
          iter
        );
        if (autoCut) {
          cuts.push(autoCut);
        }
      } else if (Array.isArray(rawSubOutput)) {
        cuts.push(...rawSubOutput);
      } else {
        cuts.push(rawSubOutput);
      }
    }

    // Update bounds and track the incumbent solution associated with the best evaluated objective
    let hasFeasibilityCut = false;
    for (const cut of cuts) {
      if (cut.kind === "feasibility") {
        hasFeasibilityCut = true;
      }
      const evaluatedTotal = resolveCutTotalObjective(cut, masterDirectObjective);
      if (evaluatedTotal !== undefined) {
        if (isMinimize) {
          if (upperBound === undefined || evaluatedTotal < upperBound) {
            upperBound = evaluatedTotal;
            bestEvaluatedObjective = evaluatedTotal;
            bestIncumbentValues = { ...masterValues };
          }
        } else {
          if (lowerBound === undefined || evaluatedTotal > lowerBound) {
            lowerBound = evaluatedTotal;
            bestEvaluatedObjective = evaluatedTotal;
            bestIncumbentValues = { ...masterValues };
          }
        }
      }
    }

    if (lowerBound !== undefined && upperBound !== undefined) {
      const denom = Math.abs(upperBound) + 1e-10;
      currentGap = Math.abs(upperBound - lowerBound) / denom;
    }

    if (onIteration) {
      onIteration({
        iteration: iter,
        masterObjective: masterObj,
        lowerBound,
        upperBound,
        cutsAdded: cutsAdded + cuts.length,
        proposedCuts: cuts,
      });
    }

    // 3. If no cuts are generated or optimality gap is within tolerance (and no feasibility cut was needed), we are done
    if (cuts.length === 0) {
      // Current master solution is optimal
      bestEvaluatedObjective = masterObj;
      bestIncumbentValues = { ...masterValues };
      break;
    }

    if (!hasFeasibilityCut && currentGap !== undefined && currentGap <= gapTolerance) {
      break;
    }

    // 4. Add cuts to the master model
    for (const cut of cuts) {
      master.constraint(cut.constraint, cut.name);
      cutsAdded++;
    }
  }

  // Use the best incumbent values associated with the converged bound; only fall back to final
  // master state if the final solve produced an Optimal or Feasible solution.
  const hasValidFinalMaster = lastStatus === "Optimal" || lastStatus === "Feasible";
  const values: Record<string, number> =
    Object.keys(bestIncumbentValues).length > 0
      ? bestIncumbentValues
      : hasValidFinalMaster
        ? (() => {
            const rec: Record<string, number> = {};
            for (const v of master.variables.values()) {
              if (v instanceof Var && v.value !== null) {
                rec[v.name] = v.value;
              }
            }
            return rec;
          })()
        : {};

  // The evaluated incumbent values are returned in result.values.
  // We keep the solved master model state separate and internally consistent with its final solve.
  const finalObjective =
    bestEvaluatedObjective !== null
      ? bestEvaluatedObjective
      : hasValidFinalMaster
        ? master.objectiveValue
        : null;

  const result: BendersResult = {
    status: lastStatus,
    objectiveValue: finalObjective,
    lowerBound,
    upperBound,
    gap: currentGap,
    iterations,
    cutsAdded,
    master,
    values,
  };

  (master as { decomposition?: unknown }).decomposition = result;
  return result;
}
