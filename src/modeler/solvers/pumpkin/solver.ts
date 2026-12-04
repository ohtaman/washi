import { BoolOp, BoolVar, GlobalConstraint, type LogicElement } from "../../boolean-expr.js";
import { Constraint } from "../../constraint.js";
import { LinExpr, type NonlinearAtom } from "../../expression.js";
import { QuadExpr } from "../../quad-expr.js";
import { type ComparisonSense, normalizeSense } from "../../types.js";
import type { Var } from "../../variable.js";
import { registerSolver } from "../registry.js";
import type {
  CheckModelData,
  SolveModelData,
  Solver,
  SolverCapabilities,
  SolverCheckResult,
  SolverOptions,
  SolverResult,
} from "../types.js";
import { assertBrowserWebWorkerAvailable } from "../browser-worker.js";
import { loadPumpkinRuntime } from "./loader.js";
import {
  getSharedPumpkinWorkerClient,
  type PumpkinCheckResponsePayload,
  type PumpkinSolveResponsePayload,
} from "./worker-client.js";

/**
 * Keep domains, coefficients, and scaled bounds within [-(2^30 - 1), 2^30 - 1]
 * so signed 32-bit propagator arithmetic in Pumpkin never overflows.
 */
const SAFE_I32_LIMIT = 1_073_741_823;
const MAX_PROPAGATOR_MAGNITUDE = 2_147_483_646;
const INITIAL_VALUE_TOLERANCE = 1e-6;

interface SerializedVar {
  name: string;
  lb: number;
  ub: number;
  initialValue?: number;
  internal?: boolean;
}

interface SerializedTerm {
  varIndex: number;
  coeff: number;
}

interface SerializedIndicator {
  binVarIndex: number;
  activeValue: number;
}

interface SerializedLinearConstraint {
  name: string;
  terms: SerializedTerm[];
  sense: ComparisonSense;
  rhs: number;
  indicator?: SerializedIndicator;
}

type SerializedAuxOwner =
  | { kind: "constraint"; index: number }
  | { kind: "logic"; index: number }
  | { kind: "objective" };

type SerializedAuxPropagator =
  | { kind: "linearEq"; terms: SerializedTerm[]; rhs: number; owner: SerializedAuxOwner }
  | { kind: "abs"; argVar: number; outVar: number; owner: SerializedAuxOwner }
  | { kind: "max"; argVars: number[]; outVar: number; owner: SerializedAuxOwner }
  | { kind: "min"; argVars: number[]; outVar: number; owner: SerializedAuxOwner }
  | { kind: "element"; indexVar: number; arrayVars: number[]; outVar: number; owner: SerializedAuxOwner };

type SerializedLogicNode =
  | { kind: "boolVar"; index: number }
  | { kind: "linear"; terms: SerializedTerm[]; sense: ComparisonSense; rhs: number }
  | { kind: "and"; children: SerializedLogicNode[] }
  | { kind: "or"; children: SerializedLogicNode[] }
  | { kind: "not"; child: SerializedLogicNode }
  | { kind: "implies"; left: SerializedLogicNode; right: SerializedLogicNode }
  | { kind: "xor"; children: SerializedLogicNode[] }
  | { kind: "allDifferent"; vars: number[] }
  | { kind: "disjunctive"; tasks: Array<{ startVar: number; duration: number }> }
  | { kind: "cumulative"; tasks: Array<{ startVar: number; duration: number; demand: number }>; capacity: number }
  | { kind: "table"; vars: number[]; tuples: number[][] };

interface SerializedLogicalConstraint {
  name: string;
  expr: SerializedLogicNode;
}

function normalizeZero(n: number): number {
  return Object.is(n, -0) || n === 0 ? 0 : n;
}

function setOwnProperty<T>(record: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(record, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

function validateSafeInt(val: number, context: string): number {
  if (typeof val !== "number" || Number.isNaN(val)) {
    throw new Error(`PumpkinSolver encountered non-finite numeric value in ${context}.`);
  }
  if (!Number.isFinite(val)) {
    throw new Error(
      `PumpkinSolver only supports bounded finite integers (${context}: got ${val}).`
    );
  }
  if (!Number.isInteger(val)) {
    throw new Error(`PumpkinSolver only supports integer values (${context}: got ${val}).`);
  }
  const norm = normalizeZero(val);
  if (norm < -SAFE_I32_LIMIT || norm > SAFE_I32_LIMIT) {
    throw new Error(
      `Value out of Pumpkin safe 32-bit integer range [-${SAFE_I32_LIMIT}, ${SAFE_I32_LIMIT}] (${context}: got ${norm}).`
    );
  }
  return norm;
}

function validateTimeLimitMs(timeLimit: unknown): number | null {
  if (timeLimit === undefined || timeLimit === Infinity) {
    return null;
  }
  if (typeof timeLimit !== "number" || Number.isNaN(timeLimit) || timeLimit < 0 || !Number.isFinite(timeLimit)) {
    throw new Error(
      `Invalid timeLimit (${String(timeLimit)}): expected a finite non-negative number of seconds.`
    );
  }
  if (timeLimit === 0) {
    return 0;
  }
  const ms = Math.round(timeLimit * 1000);
  if (ms > Number.MAX_SAFE_INTEGER) {
    throw new Error(`timeLimit (${timeLimit}s) exceeds safe millisecond range.`);
  }
  return Math.max(1, ms);
}

function isQuadraticExpr(expr: unknown): expr is QuadExpr {
  return expr instanceof QuadExpr || (typeof expr === "object" && expr !== null && "quadTerms" in expr);
}

function normalizeInitialValueForDomain(
  v: Var,
  effectiveLb: number,
  effectiveUb: number
): number | undefined {
  if (v.initialValue === undefined) {
    return undefined;
  }
  if (typeof v.initialValue !== "number" || !Number.isFinite(v.initialValue)) {
    throw new Error(
      `Variable "${v.name}" has invalid initialValue: ${String(v.initialValue)} (initialValue must be a finite number).`
    );
  }
  if (
    v.initialValue < effectiveLb - INITIAL_VALUE_TOLERANCE ||
    v.initialValue > effectiveUb + INITIAL_VALUE_TOLERANCE
  ) {
    throw new Error(
      `Variable "${v.name}" has initialValue (${v.initialValue}) outside its bounds [${effectiveLb}, ${effectiveUb}] (tolerance ${INITIAL_VALUE_TOLERANCE}).`
    );
  }
  const nearest = normalizeZero(Math.round(v.initialValue));
  if (
    Math.abs(v.initialValue - nearest) > INITIAL_VALUE_TOLERANCE ||
    nearest < effectiveLb ||
    nearest > effectiveUb
  ) {
    throw new Error(
      `Variable "${v.name}" of type "${v.type}" has non-integral or out-of-domain initialValue: ${v.initialValue} (must be within ${INITIAL_VALUE_TOLERANCE} of an integer in [${effectiveLb}, ${effectiveUb}]).`
    );
  }
  return validateSafeInt(nearest, `initialValue of variable "${v.name}"`);
}

function serializeVariables(variables: Var[]): {
  vars: SerializedVar[];
  varIndexMap: Map<Var, number>;
  hasEmptyDomain: boolean;
} {
  const vars: SerializedVar[] = [];
  const varIndexMap = new Map<Var, number>();
  let hasEmptyDomain = false;

  for (let i = 0; i < variables.length; i++) {
    const v = variables[i];
    const normType = String(v.type).toLowerCase();
    if (normType === "continuous" || normType === "cont") {
      throw new Error(
        `PumpkinSolver does not support Continuous variable "${v.name}". Use an Integer or Binary variable, or select a MIP/SMT solver.`
      );
    }

    varIndexMap.set(v, i);
    const isBinary = normType === "binary" || normType === "bin";
    if (isBinary) {
      if (
        typeof v.lb !== "number" ||
        Number.isNaN(v.lb) ||
        typeof v.ub !== "number" ||
        Number.isNaN(v.ub)
      ) {
        throw new Error(
          `PumpkinSolver encountered non-finite numeric value in bounds of variable "${v.name}".`
        );
      }
      if (v.lb === Infinity || v.ub === -Infinity || v.lb > v.ub) {
        throw new Error(
          `Variable "${v.name}" has invalid bounds lb (${v.lb}) > ub (${v.ub}).`
        );
      }
      if (
        (Number.isFinite(v.lb) && !Number.isInteger(v.lb)) ||
        (Number.isFinite(v.ub) && !Number.isInteger(v.ub))
      ) {
        throw new Error(
          `PumpkinSolver only supports integer values (bounds of binary variable "${v.name}").`
        );
      }
      const effLb = v.lb === -Infinity ? 0 : Math.max(0, normalizeZero(v.lb));
      const effUb = v.ub === Infinity ? 1 : Math.min(1, normalizeZero(v.ub));
      const initialValue = normalizeInitialValueForDomain(v, effLb, effUb);
      if (effLb > effUb) {
        hasEmptyDomain = true;
        vars.push({ name: v.name, lb: 0, ub: 1 });
      } else {
        vars.push(
          initialValue !== undefined
            ? { name: v.name, lb: effLb, ub: effUb, initialValue }
            : { name: v.name, lb: effLb, ub: effUb }
        );
      }
      continue;
    }

    const lb = validateSafeInt(v.lb, `lower bound of variable "${v.name}"`);
    const ub = validateSafeInt(v.ub, `upper bound of variable "${v.name}"`);
    if (lb > ub) {
      throw new Error(
        `Variable "${v.name}" has invalid bounds lb (${lb}) > ub (${ub}).`
      );
    }
    const initialValue = normalizeInitialValueForDomain(v, lb, ub);
    vars.push(
      initialValue !== undefined
        ? { name: v.name, lb, ub, initialValue }
        : { name: v.name, lb, ub }
    );
  }

  return { vars, varIndexMap, hasEmptyDomain };
}

function createLowerer(
  varIndexMap: Map<Var, number>,
  vars: SerializedVar[],
  auxPropagators: SerializedAuxPropagator[]
) {
  let auxCounter = 0;

  function addInternalVar(lb: number, ub: number, label: string): number {
    const safeLb = validateSafeInt(lb, `internal ${label} lb`);
    const safeUb = validateSafeInt(ub, `internal ${label} ub`);
    const idx = vars.length;
    vars.push({
      name: `__pumpkin_${label}_${++auxCounter}`,
      lb: safeLb,
      ub: safeUb,
      internal: true,
    });
    return idx;
  }

  function serializeCombinedTerms(
    linearTerms: Map<Var, number>,
    extraTerms: SerializedTerm[],
    context: string
  ): { terms: SerializedTerm[]; sumMaxAbs: number } {
    const coeffByVar = new Map<number, number>();
    for (const [termVar, termCoeff] of linearTerms.entries()) {
      const varIndex = varIndexMap.get(termVar);
      if (varIndex === undefined) {
        throw new Error(`Variable "${termVar.name}" in ${context} is not registered in the model.`);
      }
      if (typeof termCoeff !== "number" || !Number.isFinite(termCoeff)) {
        throw new Error(`Invalid non-finite coefficient for "${termVar.name}" in ${context}.`);
      }
      if (!Number.isInteger(termCoeff)) {
        throw new Error(
          `PumpkinSolver only supports integer coefficients (variable "${termVar.name}" in ${context} has ${termCoeff}).`
        );
      }
      const next = (coeffByVar.get(varIndex) ?? 0) + normalizeZero(termCoeff);
      if (!Number.isSafeInteger(next)) {
        throw new Error(`Coefficient sum overflow for "${termVar.name}" in ${context}.`);
      }
      coeffByVar.set(varIndex, next);
    }

    for (const et of extraTerms) {
      const next = (coeffByVar.get(et.varIndex) ?? 0) + normalizeZero(et.coeff);
      if (!Number.isSafeInteger(next)) {
        throw new Error(`Coefficient sum overflow in ${context}.`);
      }
      coeffByVar.set(et.varIndex, next);
    }

    const terms: SerializedTerm[] = [];
    let sumMaxAbs = 0;

    for (const [varIndex, rawCoeff] of coeffByVar.entries()) {
      const coeff = normalizeZero(rawCoeff);
      if (coeff === 0) continue;
      const vSpec = vars[varIndex];
      validateSafeInt(coeff, `coefficient of "${vSpec.name}" in ${context}`);
      const prodLb = coeff * vSpec.lb;
      const prodUb = coeff * vSpec.ub;
      validateSafeInt(prodLb, `scaled lower bound of "${vSpec.name}" in ${context}`);
      validateSafeInt(prodUb, `scaled upper bound of "${vSpec.name}" in ${context}`);

      sumMaxAbs += Math.max(Math.abs(prodLb), Math.abs(prodUb));
      if (sumMaxAbs > MAX_PROPAGATOR_MAGNITUDE) {
        throw new Error(
          `Linear expression magnitude in ${context} exceeds Pumpkin safe 32-bit propagator overflow limit.`
        );
      }
      terms.push({ varIndex, coeff });
    }

    return { terms, sumMaxAbs };
  }

  function computeBoundsFromTerms(
    terms: SerializedTerm[],
    constant: number,
    context: string
  ): { lb: number; ub: number } {
    let lb = constant;
    let ub = constant;
    for (const t of terms) {
      const vSpec = vars[t.varIndex];
      const prodA = t.coeff * vSpec.lb;
      const prodB = t.coeff * vSpec.ub;
      lb += Math.min(prodA, prodB);
      ub += Math.max(prodA, prodB);
    }
    return {
      lb: validateSafeInt(normalizeZero(lb), `lower bound of ${context}`),
      ub: validateSafeInt(normalizeZero(ub), `upper bound of ${context}`),
    };
  }

  function materializeAtomToVar(
    atom: NonlinearAtom,
    owner: SerializedAuxOwner,
    context: string
  ): number {
    switch (atom.kind) {
      case "abs": {
        const argVar = materializeExprToVarIndex(atom.arg, owner, `${context} abs()`);
        const s = vars[argVar];
        const lb = s.lb <= 0 && s.ub >= 0 ? 0 : Math.min(Math.abs(s.lb), Math.abs(s.ub));
        const ub = Math.max(Math.abs(s.lb), Math.abs(s.ub));
        const outVar = addInternalVar(lb, ub, "abs");
        auxPropagators.push({ kind: "abs", argVar, outVar, owner });
        return outVar;
      }
      case "max": {
        const argVars = atom.args.map((a, i) =>
          materializeExprToVarIndex(a, owner, `${context} max()[${i}]`)
        );
        const lb = Math.max(...argVars.map((idx) => vars[idx].lb));
        const ub = Math.max(...argVars.map((idx) => vars[idx].ub));
        const outVar = addInternalVar(lb, ub, "max");
        auxPropagators.push({ kind: "max", argVars, outVar, owner });
        return outVar;
      }
      case "min": {
        const argVars = atom.args.map((a, i) =>
          materializeExprToVarIndex(a, owner, `${context} min()[${i}]`)
        );
        const lb = Math.min(...argVars.map((idx) => vars[idx].lb));
        const ub = Math.min(...argVars.map((idx) => vars[idx].ub));
        const outVar = addInternalVar(lb, ub, "min");
        auxPropagators.push({ kind: "min", argVars, outVar, owner });
        return outVar;
      }
      case "at": {
        const indexVar = materializeExprToVarIndex(atom.index, owner, `${context} at() index`);
        const arrayVars = atom.array.map((el, k) =>
          materializeExprToVarIndex(el, owner, `${context} at()[${k}]`)
        );
        const lb = Math.min(...arrayVars.map((idx) => vars[idx].lb));
        const ub = Math.max(...arrayVars.map((idx) => vars[idx].ub));
        const outVar = addInternalVar(lb, ub, "elem");
        auxPropagators.push({ kind: "element", indexVar, arrayVars, outVar, owner });
        return outVar;
      }
    }
  }

  function lowerLinExpr(
    expr: LinExpr,
    owner: SerializedAuxOwner,
    context: string,
    allowFloatConstant = false
  ): { terms: SerializedTerm[]; constant: number; sumMaxAbs: number } {
    if (typeof expr.constant !== "number" || !Number.isFinite(expr.constant)) {
      throw new Error(`Invalid non-finite constant in ${context}.`);
    }
    let safeConst: number;
    if (allowFloatConstant) {
      safeConst = normalizeZero(expr.constant);
    } else {
      if (!Number.isInteger(expr.constant)) {
        throw new Error(
          `PumpkinSolver only supports integer constants (${context}: got ${expr.constant}).`
        );
      }
      safeConst = validateSafeInt(normalizeZero(expr.constant), `constant of ${context}`);
    }
    const extraTerms: SerializedTerm[] = [];
    if (Array.isArray(expr.nonlinearTerms)) {
      for (const nl of expr.nonlinearTerms) {
        if (nl.coeff === 0) continue;
        if (typeof nl.coeff !== "number" || !Number.isFinite(nl.coeff) || !Number.isInteger(nl.coeff)) {
          throw new Error(
            `PumpkinSolver only supports safe integer coefficients in ${context} (got ${nl.coeff}).`
          );
        }
        const coeff = validateSafeInt(normalizeZero(nl.coeff), `nonlinear coefficient in ${context}`);
        const atomVar = materializeAtomToVar(nl.atom, owner, context);
        extraTerms.push({ varIndex: atomVar, coeff });
      }
    }
    const { terms, sumMaxAbs } = serializeCombinedTerms(expr.terms, extraTerms, context);
    return { terms, constant: safeConst, sumMaxAbs };
  }

  function materializeExprToVarIndex(
    expr: LinExpr,
    owner: SerializedAuxOwner,
    context: string
  ): number {
    const { terms, constant } = lowerLinExpr(expr, owner, context);
    if (terms.length === 1 && terms[0].coeff === 1 && constant === 0) {
      return terms[0].varIndex;
    }
    const { lb, ub } = computeBoundsFromTerms(terms, constant, context);
    const auxIdx = addInternalVar(lb, ub, "expr");
    if (terms.length > 0) {
      const eqTerms: SerializedTerm[] = [...terms, { varIndex: auxIdx, coeff: -1 }];
      const negConst = validateSafeInt(normalizeZero(-constant), `linearEq RHS in ${context}`);
      const eqSumMaxAbs = eqTerms.reduce((acc, t) => {
        const s = vars[t.varIndex];
        return acc + Math.max(Math.abs(t.coeff * s.lb), Math.abs(t.coeff * s.ub));
      }, 0);
      if (Math.abs(negConst) + eqSumMaxAbs > MAX_PROPAGATOR_MAGNITUDE) {
        throw new Error(
          `Linear expression magnitude in ${context} exceeds Pumpkin safe 32-bit propagator overflow limit.`
        );
      }
      auxPropagators.push({
        kind: "linearEq",
        terms: eqTerms,
        rhs: negConst,
        owner,
      });
    }
    return auxIdx;
  }

  function serializeConstraintSide(
    lhs: LinExpr,
    rhs: number,
    owner: SerializedAuxOwner,
    context: string
  ): { terms: SerializedTerm[]; rhs: number } {
    if (typeof rhs !== "number" || !Number.isFinite(rhs)) {
      throw new Error(`Invalid non-finite RHS in ${context}.`);
    }
    if (!Number.isInteger(rhs)) {
      throw new Error(`PumpkinSolver only supports integer RHS (${context}: got ${rhs}).`);
    }
    const { terms, constant, sumMaxAbs } = lowerLinExpr(lhs, owner, context);
    const adjustedRhs = validateSafeInt(normalizeZero(rhs - constant), `RHS of ${context}`);
    if (Math.abs(adjustedRhs) + sumMaxAbs > MAX_PROPAGATOR_MAGNITUDE) {
      throw new Error(
        `Linear expression magnitude in ${context} exceeds Pumpkin safe 32-bit propagator overflow limit.`
      );
    }
    return { terms, rhs: adjustedRhs };
  }

  return {
    lowerLinExpr,
    materializeExprToVarIndex,
    serializeConstraintSide,
  };
}

function serializeLogicNode(
  node: LogicElement,
  lowerer: ReturnType<typeof createLowerer>,
  owner: SerializedAuxOwner,
  boolVarIndexMap: Map<BoolVar, number>,
  context: string
): SerializedLogicNode {
  if (
    boolVarIndexMap.has(node as BoolVar) ||
    node instanceof BoolVar ||
    (typeof node === "object" &&
      node !== null &&
      "name" in node &&
      "id" in node &&
      !("op" in node) &&
      !("lhs" in node) &&
      !("spec" in node))
  ) {
    const bvNode = node as BoolVar;
    const index = boolVarIndexMap.get(bvNode);
    if (index === undefined) {
      throw new Error(`Boolean variable "${bvNode.name}" in ${context} is not registered in the model.`);
    }
    return { kind: "boolVar", index };
  }

  if (node instanceof Constraint || ("lhs" in node && "sense" in node && "rhs" in node)) {
    const cNode = node as Constraint;
    if (isQuadraticExpr(cNode.lhs)) {
      throw new Error(
        `PumpkinSolver does not support quadratic constraints inside ${context}.`
      );
    }
    const { terms, rhs } = lowerer.serializeConstraintSide(
      cNode.lhs as LinExpr,
      cNode.rhs,
      owner,
      context
    );
    return { kind: "linear", terms, sense: cNode.sense, rhs };
  }

  if (
    node instanceof GlobalConstraint ||
    (typeof node === "object" && node !== null && "spec" in node && typeof (node as any).spec === "object")
  ) {
    const spec = (node as GlobalConstraint).spec;
    switch (spec.kind) {
      case "distinct":
        return {
          kind: "allDifferent",
          vars: spec.args.map((a, i) =>
            lowerer.materializeExprToVarIndex(a, owner, `${context} distinct()[${i}]`)
          ),
        };
      case "disjoint":
        return {
          kind: "disjunctive",
          tasks: spec.tasks.map((t, i) => ({
            startVar: lowerer.materializeExprToVarIndex(t.start, owner, `${context} disjoint()[${i}]`),
            duration: validateSafeInt(t.duration, `duration of ${context} disjoint()[${i}]`),
          })),
        };
      case "cumulative":
        return {
          kind: "cumulative",
          tasks: spec.tasks.map((t, i) => ({
            startVar: lowerer.materializeExprToVarIndex(t.start, owner, `${context} cumulative()[${i}]`),
            duration: validateSafeInt(t.duration, `duration of ${context} cumulative()[${i}]`),
            demand: validateSafeInt(t.demand, `demand of ${context} cumulative()[${i}]`),
          })),
          capacity: validateSafeInt(spec.capacity, `capacity of ${context} cumulative()`),
        };
      case "allowed":
        return {
          kind: "table",
          vars: spec.vars.map((v, i) =>
            lowerer.materializeExprToVarIndex(v, owner, `${context} allowed() vars[${i}]`)
          ),
          tuples: spec.tuples.map((row, r) =>
            row.map((val, cIdx) => validateSafeInt(val, `tuple[${r}][${cIdx}] in ${context}`))
          ),
        };
    }
  }

  if (node instanceof BoolOp || ("op" in node && "children" in node)) {
    const opNode = node as BoolOp;
    switch (opNode.op) {
      case "and":
        return {
          kind: "and",
          children: opNode.children.map((c) =>
            serializeLogicNode(c, lowerer, owner, boolVarIndexMap, context)
          ),
        };
      case "or":
        return {
          kind: "or",
          children: opNode.children.map((c) =>
            serializeLogicNode(c, lowerer, owner, boolVarIndexMap, context)
          ),
        };
      case "not":
        if (opNode.children.length !== 1) {
          throw new Error(`Invalid 'not' operator arity in ${context}.`);
        }
        return {
          kind: "not",
          child: serializeLogicNode(opNode.children[0], lowerer, owner, boolVarIndexMap, context),
        };
      case "implies":
        if (opNode.children.length !== 2) {
          throw new Error(`Invalid 'implies' operator arity in ${context}.`);
        }
        return {
          kind: "implies",
          left: serializeLogicNode(opNode.children[0], lowerer, owner, boolVarIndexMap, context),
          right: serializeLogicNode(opNode.children[1], lowerer, owner, boolVarIndexMap, context),
        };
      case "xor":
        return {
          kind: "xor",
          children: opNode.children.map((c) =>
            serializeLogicNode(c, lowerer, owner, boolVarIndexMap, context)
          ),
        };
      default:
        throw new Error(
          `Unsupported logical operator "${String((opNode as { op?: unknown }).op)}" in ${context}.`
        );
    }
  }

  throw new Error(`Unsupported logical constraint node in ${context}.`);
}

function serializeCommonModel(modelData: CheckModelData): {
  vars: SerializedVar[];
  boolVars: string[];
  constraints: SerializedLinearConstraint[];
  logicalConstraints: SerializedLogicalConstraint[];
  auxPropagators: SerializedAuxPropagator[];
  varIndexMap: Map<Var, number>;
  lowerer: ReturnType<typeof createLowerer>;
  hasEmptyDomain: boolean;
} {
  const { vars, varIndexMap, hasEmptyDomain } = serializeVariables(modelData.variables);
  const auxPropagators: SerializedAuxPropagator[] = [];
  const lowerer = createLowerer(varIndexMap, vars, auxPropagators);

  const boolVarsList = modelData.boolVars ?? [];
  const boolVarIndexMap = new Map<BoolVar, number>();
  const boolVars: string[] = [];
  for (let i = 0; i < boolVarsList.length; i++) {
    boolVarIndexMap.set(boolVarsList[i], i);
    boolVars.push(boolVarsList[i].name);
  }

  const constraints: SerializedLinearConstraint[] = [];
  for (let cIdx = 0; cIdx < modelData.constraints.length; cIdx++) {
    const c = modelData.constraints[cIdx];
    const context = `constraint "${c.name}"`;
    const owner: SerializedAuxOwner = { kind: "constraint", index: cIdx };

    if (c._indicatorMeta) {
      const meta = c._indicatorMeta;
      const binVarIndex = varIndexMap.get(meta.binVar);
      if (binVarIndex === undefined) {
        throw new Error(
          `Indicator binary variable "${meta.binVar.name}" in ${context} is not registered in the model.`
        );
      }
      const { terms, rhs } = lowerer.serializeConstraintSide(
        meta.targetLhs,
        meta.targetRhs,
        owner,
        context
      );
      constraints.push({
        name: c.name,
        terms,
        sense: meta.targetSense,
        rhs,
        indicator: { binVarIndex, activeValue: meta.activeValue },
      });
      continue;
    }

    if (isQuadraticExpr(c.lhs)) {
      throw new Error(`PumpkinSolver does not support quadratic constraints (${context}).`);
    }
    const { terms, rhs } = lowerer.serializeConstraintSide(c.lhs as LinExpr, c.rhs, owner, context);
    constraints.push({ name: c.name, terms, sense: c.sense, rhs });
  }

  const logicalConstraints: SerializedLogicalConstraint[] = [];
  const rawLogic = modelData.logicalConstraints ?? [];
  for (let lIdx = 0; lIdx < rawLogic.length; lIdx++) {
    const lc = rawLogic[lIdx];
    const context = `logical constraint "${lc.name}"`;
    const owner: SerializedAuxOwner = { kind: "logic", index: lIdx };
    const expr = serializeLogicNode(lc.expr, lowerer, owner, boolVarIndexMap, context);
    logicalConstraints.push({ name: lc.name, expr });
  }

  return {
    vars,
    boolVars,
    constraints,
    logicalConstraints,
    auxPropagators,
    varIndexMap,
    lowerer,
    hasEmptyDomain,
  };
}

function tuplesToValuesRecord(
  valuesTuples?: Array<[string, number]>,
  boolTuples?: Array<[string, boolean]>,
  includeBoolNumeric?: boolean
): { values: Record<string, number>; boolValues?: Record<string, boolean> } {
  const values: Record<string, number> = {};
  if (valuesTuples) {
    for (const [name, val] of valuesTuples) {
      setOwnProperty(values, name, normalizeZero(val));
    }
  }
  let boolValues: Record<string, boolean> | undefined;
  if (boolTuples && boolTuples.length > 0) {
    boolValues = {};
    for (const [name, val] of boolTuples) {
      setOwnProperty(boolValues, name, val);
      if (includeBoolNumeric) {
        setOwnProperty(values, name, val ? 1 : 0);
      }
    }
  }
  return { values, ...(boolValues !== undefined ? { boolValues } : {}) };
}

function tuplesToCheckValues(
  valuesTuples?: Array<[string, number]>,
  boolTuples?: Array<[string, boolean]>
): Record<string, number | boolean> {
  const values: Record<string, number | boolean> = {};
  if (valuesTuples) {
    for (const [name, val] of valuesTuples) {
      setOwnProperty(values, name, normalizeZero(val));
    }
  }
  if (boolTuples) {
    for (const [name, val] of boolTuples) {
      setOwnProperty(values, name, val);
    }
  }
  return values;
}

const PUMPKIN_UNSUPPORTED_OPTIONS = new Set<string>([
  "presolve",
  "relativeGap",
  "absoluteGap",
  "threads",
  "verbose",
  "outputFlag",
]);

const PUMPKIN_ALLOWED_OPTIONS = new Set<string>([
  "timeLimit",
  "wasmUrl",
  "useWorker",
  "signal",
  "onProgress",
  "relax",
]);

function validatePumpkinOptions(options: SolverOptions & Record<string, any> = {}): void {
  if (options.relax !== undefined) {
    if (typeof options.relax !== "boolean") {
      throw new Error(
        `Invalid Pumpkin option "relax": expected boolean, got ${typeof options.relax}.`
      );
    }
    if (options.relax === true) {
      throw new Error(
        "PumpkinSolver does not support LP relaxation (relax: true). Use a simplex/IPM solver such as HiGHS or GLPK."
      );
    }
  }
  for (const key of PUMPKIN_UNSUPPORTED_OPTIONS) {
    if (options[key] !== undefined) {
      throw new Error(`PumpkinSolver does not support option "${key}".`);
    }
  }
  for (const [key, val] of Object.entries(options)) {
    if (val === undefined) continue;
    if (!PUMPKIN_ALLOWED_OPTIONS.has(key)) {
      throw new Error(`PumpkinSolver does not support option "${key}".`);
    }
  }
  if (options.useWorker !== undefined && typeof options.useWorker !== "boolean") {
    throw new Error(
      `Invalid Pumpkin option "useWorker": expected boolean, got ${typeof options.useWorker}.`
    );
  }
  if (options.onProgress !== undefined && typeof options.onProgress !== "function") {
    throw new Error(
      `Invalid Pumpkin option "onProgress": expected function, got ${typeof options.onProgress}.`
    );
  }
}

function resolveOverrideWasmUrl(options: SolverOptions): string | null | undefined {
  if (options.wasmUrl !== undefined && options.wasmUrl !== null && typeof options.wasmUrl !== "string") {
    throw new Error(
      `Invalid pumpkin.wasm URL: expected string or null, got ${typeof options.wasmUrl}.`
    );
  }
  if (options.wasmUrl === "") {
    throw new Error(
      'Invalid pumpkin.wasm URL: expected non-empty string or null (received empty string "").'
    );
  }
  return options.wasmUrl;
}

/**
 * Pumpkin WebAssembly Lazy Clause Generation (LCG) Solver adapter for WaSHI.
 *
 * Supports bounded integer and binary variables, integer linear constraints,
 * native propositional/logical constraints (`BoolVar`, `and`, `or`, `not`, `implies`, `xor`),
 * `initialValue` warm-start branching hints, `Unsat` core conflict extraction in `check()`,
 * incumbent progress streaming, and `AbortSignal`.
 */
export class PumpkinSolver implements Solver {
  static readonly capabilities: SolverCapabilities = {
    supportsMIP: true,
    supportsQP: false,
    supportsQCQP: false,
    supportsSMT: false,
    supportsLogicalConstraints: true,
    supportsUnsatCore: true,
    supportsWarmStart: true,
  };

  readonly name = "pumpkin";
  readonly options: SolverOptions;
  readonly capabilities: SolverCapabilities = PumpkinSolver.capabilities;

  constructor(options: SolverOptions = {}) {
    this.options = options;
  }

  async check(
    modelData: CheckModelData,
    options: SolverOptions = {}
  ): Promise<SolverCheckResult> {
    const mergedOptions: SolverOptions = { ...this.options, ...options };
    validatePumpkinOptions(mergedOptions);
    const overrideWasmUrl = resolveOverrideWasmUrl(mergedOptions);
    const timeLimitMs = validateTimeLimitMs(mergedOptions.timeLimit);
    const common = serializeCommonModel(modelData);

    if (mergedOptions.signal?.aborted) {
      return {
        status: "Unknown",
        values: {},
        runTime: 0,
      };
    }

    if (common.hasEmptyDomain) {
      return {
        status: "Unsat",
        values: {},
        unsatCore: [],
        conflicts: [],
        runTime: 1e-6,
      };
    }

    const requestJson = JSON.stringify({
      vars: common.vars,
      boolVars: common.boolVars,
      constraints: common.constraints,
      logicalConstraints: common.logicalConstraints,
      auxPropagators: common.auxPropagators,
      timeLimitMs,
    });

    const useWorker = mergedOptions.useWorker === true;
    let payload: PumpkinCheckResponsePayload;

    if (useWorker) {
      assertBrowserWebWorkerAvailable();
      const client = getSharedPumpkinWorkerClient();
      payload = await client.check(
        { requestJson, wasmUrl: overrideWasmUrl },
        { signal: mergedOptions.signal }
      );
    } else {
      const runtime = await loadPumpkinRuntime(overrideWasmUrl);
      if (mergedOptions.signal?.aborted) {
        return {
          status: "Unknown",
          values: {},
          runTime: 0,
        };
      }
      const startMs = performance.now();
      const rawJson = runtime.check_with_callback(requestJson, () =>
        Boolean(mergedOptions.signal?.aborted)
      );
      const runTime = Math.max((performance.now() - startMs) / 1000, 1e-6);
      payload = JSON.parse(rawJson) as PumpkinCheckResponsePayload;
      payload.runTime = runTime;
      if (payload.error) {
        throw new Error(payload.error);
      }
    }

    const runTime = payload.runTime ?? 0;
    if (payload.status === "Sat") {
      return {
        status: "Sat",
        values: tuplesToCheckValues(payload.values, payload.boolValues),
        runTime,
      };
    }
    if (payload.status === "Unsat") {
      const core = payload.unsatCore ? [...payload.unsatCore] : [];
      return {
        status: "Unsat",
        values: {},
        unsatCore: core,
        conflicts: core,
        runTime,
      };
    }
    return {
      status: "Unknown",
      values: {},
      runTime,
    };
  }

  async solve(
    modelData: SolveModelData,
    options: SolverOptions = {}
  ): Promise<SolverResult> {
    const mergedOptions: SolverOptions = { ...this.options, ...options };
    validatePumpkinOptions(mergedOptions);

    const overrideWasmUrl = resolveOverrideWasmUrl(mergedOptions);
    const timeLimitMs = validateTimeLimitMs(mergedOptions.timeLimit);
    const sense = normalizeSense(modelData.sense);
    const common = serializeCommonModel(modelData);

    if (isQuadraticExpr(modelData.objective)) {
      throw new Error(
        "PumpkinSolver does not support quadratic objective expressions (QuadExpr). Use a QP solver such as HiGHS."
      );
    }
    const objExpr = modelData.objective as LinExpr;
    if (typeof objExpr.constant !== "number" || !Number.isFinite(objExpr.constant)) {
      throw new Error("Invalid non-finite objective constant.");
    }
    const objectiveConstant = normalizeZero(objExpr.constant);
    const { terms: objectiveTerms, sumMaxAbs: objMaxAbs } = common.lowerer.lowerLinExpr(
      objExpr,
      { kind: "objective" },
      "objective expression",
      true
    );
    if (objMaxAbs > SAFE_I32_LIMIT) {
      throw new Error(
        `Objective expression magnitude (${objMaxAbs}) exceeds Pumpkin safe 32-bit integer range [-${SAFE_I32_LIMIT}, ${SAFE_I32_LIMIT}].`
      );
    }

    if (mergedOptions.signal?.aborted) {
      return {
        status: "Unknown",
        terminationStatus: "Interrupted",
        hasPrimalSolution: false,
        objectiveValue: null,
        values: {},
        runTime: 0,
      };
    }

    if (common.hasEmptyDomain) {
      return {
        status: "Infeasible",
        terminationStatus: "Infeasible",
        hasPrimalSolution: false,
        objectiveValue: null,
        values: {},
        runTime: 1e-6,
      };
    }

    const requestJson = JSON.stringify({
      vars: common.vars,
      boolVars: common.boolVars,
      constraints: common.constraints,
      logicalConstraints: common.logicalConstraints,
      auxPropagators: common.auxPropagators,
      sense,
      objectiveTerms,
      objectiveConstant,
      timeLimitMs,
    });

    const useWorker = mergedOptions.useWorker === true;
    const userOnProgress = mergedOptions.onProgress;
    let progressCount = 0;
    const trackedOnProgress = userOnProgress
      ? (ev: Parameters<NonNullable<SolverOptions["onProgress"]>>[0]) => {
          progressCount++;
          userOnProgress(ev);
        }
      : undefined;

    let payload: PumpkinSolveResponsePayload;

    if (useWorker) {
      assertBrowserWebWorkerAvailable();
      const client = getSharedPumpkinWorkerClient();
      payload = await client.solve(
        { requestJson, wasmUrl: overrideWasmUrl },
        {
          signal: mergedOptions.signal,
          onProgress: trackedOnProgress,
        }
      );
    } else {
      const runtime = await loadPumpkinRuntime(overrideWasmUrl);
      if (mergedOptions.signal?.aborted) {
        return {
          status: "Unknown",
          terminationStatus: "Interrupted",
          hasPrimalSolution: false,
          objectiveValue: null,
          values: {},
          runTime: 0,
        };
      }

      const startMs = performance.now();
      let callbackError: unknown = null;
      const signal = mergedOptions.signal;

      const onEvent = trackedOnProgress
        ? (incumbentJson: string): boolean => {
            try {
              const inc = JSON.parse(incumbentJson) as { objectiveValue?: number };
              const elapsedTime = Math.max((performance.now() - startMs) / 1000, 1e-6);
              trackedOnProgress({
                elapsedTime,
                elapsedSeconds: elapsedTime,
                objectiveValue: inc.objectiveValue,
              });
              return Boolean(signal?.aborted);
            } catch (err) {
              callbackError = err;
              return true;
            }
          }
        : null;

      const shouldAbort = signal ? (): boolean => Boolean(signal.aborted) : null;
      const rawJson = runtime.solve_with_callback(requestJson, onEvent, shouldAbort);

      if (callbackError !== null) {
        throw callbackError;
      }

      const runTime = Math.max((performance.now() - startMs) / 1000, 1e-6);
      payload = JSON.parse(rawJson) as PumpkinSolveResponsePayload;
      payload.runTime = runTime;
      if (payload.error) {
        throw new Error(payload.error);
      }
    }

    const hasPrimal = payload.status === "Optimal" || payload.status === "Feasible";
    const objectiveValue =
      typeof payload.objectiveValue === "number" ? normalizeZero(payload.objectiveValue) : null;
    const runTime = payload.runTime ?? 0;

    if (hasPrimal && progressCount === 0 && trackedOnProgress) {
      trackedOnProgress({
        elapsedTime: runTime,
        elapsedSeconds: runTime,
        ...(objectiveValue !== null ? { objectiveValue } : {}),
      });
    }

    const mapped = hasPrimal
      ? tuplesToValuesRecord(payload.values, payload.boolValues, true)
      : { values: {} };

    return {
      status: payload.status,
      terminationStatus: payload.terminationStatus as SolverResult["terminationStatus"],
      hasPrimalSolution: hasPrimal,
      objectiveValue,
      values: mapped.values,
      ...(mapped.boolValues !== undefined ? { boolValues: mapped.boolValues } : {}),
      runTime,
    };
  }
}

/**
 * Registers the Pumpkin WebAssembly LCG solver under `"pumpkin"` in the WaSHI solver registry.
 */
export function registerPumpkinSolver(defaultOptions?: SolverOptions): void {
  registerSolver("pumpkin", (opts) => new PumpkinSolver(opts ?? defaultOptions));
}

registerPumpkinSolver();
