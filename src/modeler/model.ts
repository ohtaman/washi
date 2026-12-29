import {
  type VarType,
  type OptimizationSense,
  normalizeSense,
  type SolverStatus,
  type TerminationStatus,
  type SolveOptions,
  type SolverSolution,
  type CheckResult,
  type ColumnDefinition,
} from "./types.js";
import { type ObjectiveSpec } from "./objective.js";
import { Var, type VarOptions } from "./variable.js";
import { LinExpr, type NonlinearAtom, type NonlinearTerm } from "./expression.js";
import { QuadExpr } from "./quad-expr.js";
import { Constraint } from "./constraint.js";
import { BoolVar, BoolExpr } from "./boolean-expr.js";
import { parseExpr, parseConstraint, type ParsedExpr } from "./parser.js";
import { generateLpString } from "./lp-writer.js";
import { getSolver } from "./solvers/registry.js";
import type {
  CheckModelData,
  SolveModelData,
  Solver,
  SolverOptions,
  SolverResult,
} from "./solvers/types.js";
import {
  verifyModel,
  type VerifyOptions,
  type VerificationReport,
} from "./solution-validator.js";
import { linearizeModelForMip } from "./linearizer.js";

function hasNonlinearOrNeq(
  objective: LinExpr | QuadExpr,
  constraints: readonly Constraint[]
): boolean {
  if (objective.hasNonlinearTerms()) return true;
  return constraintsHaveNonlinearOrNeq(constraints);
}

function constraintsHaveNonlinearOrNeq(constraints: readonly Constraint[]): boolean {
  for (const c of constraints) {
    if (c.sense === "!=" || c.lhs.hasNonlinearTerms()) {
      return true;
    }
  }
  return false;
}
import {
  solveBenders,
  solveColumnGeneration,
  type BendersOptions,
  type BendersResult,
  type ColumnGenerationOptions,
  type ColumnGenerationResult,
} from "../decomposition/index.js";

function isDiscreteNumericVar(v: Var): boolean {
  return v.type === "Integer" || v.type === "Binary";
}

function isProvablyIntegerAtom(atom: NonlinearAtom): boolean {
  switch (atom.kind) {
    case "abs":
      return isProvablyIntegerExpr(atom.arg);
    case "max":
    case "min":
      return atom.args.length > 0 && atom.args.every(isProvablyIntegerExpr);
    case "at":
      return atom.array.length > 0 && atom.array.every(isProvablyIntegerExpr);
  }
}

function hasProvablyIntegerNonlinearTerms(terms: ReadonlyArray<NonlinearTerm>): boolean {
  for (const nl of terms) {
    if (nl.coeff === 0) continue;
    if (!Number.isInteger(nl.coeff) || !isProvablyIntegerAtom(nl.atom)) {
      return false;
    }
  }
  return true;
}

/**
 * Returns `true` iff an objective expression is provably integer-valued for any integer-feasible
 * assignment (integer constant, Integer/Binary variables with integer coefficients, and recursive
 * integer nonlinear atoms). Used to strip solver floating-point noise from `objectiveValue`.
 */
export function isProvablyIntegerExpr(expr: LinExpr | QuadExpr): boolean {
  if (!Number.isInteger(expr.constant)) {
    return false;
  }
  if (expr instanceof QuadExpr) {
    for (const [v, coeff] of expr.linearTerms) {
      if (coeff === 0) continue;
      if (!isDiscreteNumericVar(v) || !Number.isInteger(coeff)) {
        return false;
      }
    }
    for (const term of expr.quadTerms.values()) {
      if (term.coeff === 0) continue;
      if (
        !isDiscreteNumericVar(term.var1) ||
        !isDiscreteNumericVar(term.var2) ||
        !Number.isInteger(term.coeff)
      ) {
        return false;
      }
    }
    return hasProvablyIntegerNonlinearTerms(expr.nonlinearTerms);
  }
  for (const [v, coeff] of expr.terms) {
    if (coeff === 0) continue;
    if (!isDiscreteNumericVar(v) || !Number.isInteger(coeff)) {
      return false;
    }
  }
  return hasProvablyIntegerNonlinearTerms(expr.nonlinearTerms);
}

/**
 * Valid items that can be added as a constraint to a model.
 * Raw mathematical expressions (LinExpr, QuadExpr) without comparisons are strictly prohibited.
 */
export type ConstraintItem = Constraint | BoolExpr | string;

export interface ModelOptions {
  /** Optional model name (default: `"OptimizationModel"`). */
  name?: string;
  /** Default optimization direction (`"Minimize"` or `"Maximize"`, default: `"Minimize"`). */
  sense?: OptimizationSense;
  /** Solver instance or registered solver name (`"highs"`, `"pumpkin"`, `"glpk"`, `"z3"`, or custom solver). */
  solver?: Solver | string;
}

export interface BoundsOptions {
  /** Explicit name for a scalar variable, or fallback prefix for indexed variable containers. */
  name?: string;
  /** Name prefix when creating unnamed scalar variables or indexed variable containers (default: `"x"`). */
  prefix?: string;
  /** Lower bound (default: `0`; `-Infinity` allowed for free lower bound; `+Infinity` and `NaN` rejected). */
  lb?: number;
  /** Upper bound (default: `Infinity`; `-Infinity` and `NaN` rejected; must satisfy `lb <= ub`). */
  ub?: number;
  /**
   * Optional finite primal initial value (MIP start / warm-start hint), distinct from solved `Var.value`.
   * Validated within tolerance `1e-6` against `[lb, ub]` and integer domain.
   * Supported by HiGHS and Pumpkin (`supportsWarmStart: true`); throws on solvers without warm-start support (GLPK, Z3).
   */
  initialValue?: number;
  [Symbol.iterator]?: never;
}

export interface BinaryOptions {
  /** Explicit name for a scalar variable, or fallback prefix for indexed variable containers. */
  name?: string;
  /** Name prefix when creating unnamed scalar variables or indexed variable containers (default: `"x"`). */
  prefix?: string;
  /**
   * Optional finite primal initial value (`0` or `1` within tolerance `1e-6`), distinct from solved `Var.value`.
   * Supported by HiGHS and Pumpkin (`supportsWarmStart: true`); throws on solvers without warm-start support (GLPK, Z3).
   */
  initialValue?: number;
  [Symbol.iterator]?: never;
}

type VarNameOptions = {
  prefix?: string;
  name?: string;
  [Symbol.iterator]?: never;
};

import {
  type IndicatorOptions,
  deriveBigMForLe,
  deriveBigMForGe,
  validateUserBigM,
  buildIndicatorLinearization,
} from "./big-m.js";
import {
  attachLogicElementOwnership,
  claimConstraintOwnership,
  claimVarOwnership,
  registerModelMutationCallback,
  releaseConstraintOwnership,
  releaseVarOwnership,
  validateLinearConstraint,
  validateLogicElement,
  validateModelIntegrity,
  validateObjectiveExpr,
  validateVarBounds,
} from "./validation.js";
export type { IndicatorOptions };

/**
 * Named propositional or SMT constraint registered on a `Model`.
 */
export interface LogicalConstraint {
  readonly kind: "logical";
  readonly name: string;
  readonly expr: BoolExpr | Constraint;
  readonly dual: null;
  readonly slack: null;
}

function createReadonlyMapView<K, V>(source: Map<K, V>): ReadonlyMap<K, V> {
  const view: ReadonlyMap<K, V> = Object.freeze({
    get size(): number {
      return source.size;
    },
    get(key: K): V | undefined {
      return source.get(key);
    },
    has(key: K): boolean {
      return source.has(key);
    },
    forEach(
      callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void,
      thisArg?: unknown
    ): void {
      source.forEach((value, key) => {
        callbackfn.call(thisArg, value, key, view);
      });
    },
    entries() {
      return source.entries();
    },
    keys() {
      return source.keys();
    },
    values() {
      return source.values();
    },
    [Symbol.iterator]() {
      return source[Symbol.iterator]();
    },
  });
  return view;
}

function isKeyCollection(val: unknown): val is Iterable<string | number> {
  return (
    Array.isArray(val) ||
    (typeof val === "object" &&
      val !== null &&
      !(val instanceof String) &&
      typeof (val as any)[Symbol.iterator] === "function")
  );
}

function isPlainOptionsObject(val: unknown): boolean {
  return (
    typeof val === "object" &&
    val !== null &&
    !Array.isArray(val) &&
    !(val instanceof String) &&
    typeof (val as any)[Symbol.iterator] !== "function"
  );
}

function isNumericVarLike(val: unknown): val is Var {
  return (
    val instanceof Var ||
    (typeof val === "object" &&
      val !== null &&
      !(val instanceof BoolExpr) &&
      !(val instanceof Constraint) &&
      "id" in val &&
      "name" in val &&
      "lb" in val &&
      "ub" in val &&
      !("terms" in val) &&
      !("quadTerms" in val) &&
      !("sense" in val))
  );
}

declare const UniqueStringTag: unique symbol;
declare global {
  interface String {
    readonly [UniqueStringTag]: false;
  }
}

export type KeyCollection<K extends string | number> =
  | ReadonlyArray<K>
  | (Iterable<K> & object & { readonly [UniqueStringTag]?: true });

function assertValidCount(count: number, label: string): void {
  if (!Number.isInteger(count) || count < 0) {
    throw new Error(
      `Invalid count (${count}) for ${label} variable creation: count must be a non-negative integer.`
    );
  }
}

/**
 * High-level mathematical programming and SMT model for LP, MIP, convex QP, CP/LCG, and SAT/SMT,
 * running with WebAssembly solvers (HiGHS, Pumpkin, GLPK, Z3) in Node.js and browsers.
 *
 * **Solver capability notes**:
 * - `"highs"` (default, bundled): Supports LP, MIP, convex QP objectives (`supportsQP: true`),
 *   and `initialValue` warm starts (`supportsWarmStart: true`). Also supports `m.check()` on purely
 *   linear models via a zero-objective feasibility fallback. Throws if `BoolVar`/logical constraints are present.
 * - `"pumpkin"` (bundled, zero extra imports): Supports bounded `Integer`/`Binary` variables,
 *   integer linear constraints, native `BoolVar`/logical constraints (`and`, `or`, `not`, `implies`, `xor`),
 *   `initialValue` warm-start hints (`supportsWarmStart: true`), and `unsatCore` extraction (`m.check()`)
 *   without requiring `COOP`/`COEP` headers. Throws on `Continuous` variables, quadratic objectives, or `relax: true`.
 * - `"glpk"` (`import "@ohtaman/washi/solvers/glpk"`): Supports LP and MIP, and `m.check()` on purely
 *   linear models via LP feasibility fallback. Throws on quadratic objectives, `BoolVar`/logical constraints,
 *   or `initialValue` warm starts.
 * - `"z3"` (`import "@ohtaman/washi/solvers/z3"`): Supports SMT satisfiability (`m.check()`), optimization (`m.solve()`),
 *   `BoolVar`/logical constraints (`and`, `or`, `not`, `implies`, `xor`), and unsatisfiable-core extraction
 *   (`conflicts` / `unsatCore`). Throws on quadratic objectives or `initialValue` warm starts.
 *
 * @example
 * ```ts
 * import { Model, expr, sum, dot, maximize } from "@ohtaman/washi";
 *
 * const m = new Model("ProductionPlan");
 * const qty = m.integer(["desk", "chair"] as const, { lb: 0, ub: 100 });
 * const setup = m.binary("setup", { initialValue: 1 });
 *
 * m.objective(maximize(expr`${dot({ desk: 30, chair: 50 }, qty)} - 20 * ${setup}`));
 * m.constraint(expr`${dot({ desk: 1, chair: 2 }, qty)} <= 40`, "wood_cap");
 * m.constraint(expr`${sum(Object.values(qty))} <= 30 * ${setup}`, "require_setup");
 *
 * const status = await m.solve();
 * const report = m.verify();
 * const solvedQty = { desk: qty.desk.value, chair: qty.chair.value };
 * ```
 */
export class Model {
  public name: string;
  private _sense: OptimizationSense;
  private _objectiveExpr: LinExpr | QuadExpr;
  private _variables: Var[] = [];
  private _constraints: Constraint[] = [];
  private _boolVars: BoolVar[] = [];
  private _logicalConstraints: LogicalConstraint[] = [];
  public unsatCore: readonly string[] | undefined = undefined;
  private _conflicts: readonly string[] | undefined = undefined;
  private _values = new Map<string, number | boolean>();

  private varMapByName = new Map<string, Var>();
  private varPrefixCounters = new Map<string, number>();
  private boolVarMapByName = new Map<string, BoolVar>();
  private boolVarPrefixCounters = new Map<string, number>();
  private constrMapByName = new Map<string, Constraint>();
  private constrPrefixCounters = new Map<string, number>();
  private logicalConstrMapByName = new Map<string, LogicalConstraint>();
  private logicalConstrCounter = 0;
  private allVarsMap = new Map<string, Var | BoolVar>();
  private allConstrsMap = new Map<string, Constraint | LogicalConstraint>();

  public readonly variables: ReadonlyMap<string, Var | BoolVar>;
  public readonly constraints: ReadonlyMap<string, Constraint | LogicalConstraint>;
  public readonly values: ReadonlyMap<string, number | boolean>;

  public status: SolverStatus = "NotSolved";
  public terminationStatus: TerminationStatus = "NotSolved";
  public hasPrimalSolution: boolean = false;
  public objectiveValue: number | null = null;
  public objectiveBound: number | undefined = undefined;
  public relativeGap: number | undefined = undefined;
  public absoluteGap: number | undefined = undefined;
  public runTime: number = 0;
  public solution: SolverSolution | null = null;
  public solver: Solver | null = null;
  /**
   * Latest decomposition result if solved using Benders decomposition or Column Generation.
   */
  public decomposition?: BendersResult | ColumnGenerationResult;
  private _linkingConstraints?: Constraint[];
  private hasSolutionState: boolean = false;
  private modelRevision: number = 0;
  private activeOperationId: number = 0;
  private batchDepth: number = 0;
  private batchMutated: boolean = false;
  private batchUndoActions: Array<() => void> = [];

  constructor(nameOrOptions: string | ModelOptions = {}, maybeOptions?: ModelOptions) {
    let options: ModelOptions;
    if (typeof nameOrOptions === "string") {
      options = { ...maybeOptions, name: nameOrOptions };
    } else {
      options = nameOrOptions;
    }
    this.name = options.name || "OptimizationModel";
    this._sense = normalizeSense(options.sense);
    this._objectiveExpr = new LinExpr();
    this.variables = createReadonlyMapView(this.allVarsMap);
    this.constraints = createReadonlyMapView(this.allConstrsMap);
    this.values = createReadonlyMapView(this._values);
    registerModelMutationCallback(this, () => this.recordModelMutation());
    if (options.solver) {
      this.solver = getSolver(options.solver);
    }
  }

  get sense(): OptimizationSense {
    return this._sense;
  }

  set sense(value: OptimizationSense) {
    const normalized = normalizeSense(value);
    if (this._sense !== normalized) {
      this._sense = normalized;
      this.recordModelMutation();
    }
  }

  /**
   * User-friendly alias for unsatCore or MIP elastic conflict diagnosis.
   * Returns a subset of conflicting constraint names causing infeasibility,
   * or undefined if not diagnosed, not applicable, or satisfiable.
   */
  get conflicts(): readonly string[] | undefined {
    return this._conflicts ?? this.unsatCore;
  }

  set conflicts(value: readonly string[] | undefined) {
    this._conflicts = value;
  }

  /**
   * Clears stored solution and diagnostic fields on the model and its entities.
   */
  private clearSolutionFields(): void {
    if (
      !this.hasSolutionState &&
      this.status === "NotSolved" &&
      this.terminationStatus === "NotSolved" &&
      !this.hasPrimalSolution &&
      this.solution === null &&
      this.unsatCore === undefined
    ) {
      return;
    }
    this.hasSolutionState = false;
    this.status = "NotSolved";
    this.terminationStatus = "NotSolved";
    this.hasPrimalSolution = false;
    this.objectiveValue = null;
    this.objectiveBound = undefined;
    this.relativeGap = undefined;
    this.absoluteGap = undefined;
    this.solution = null;
    this.runTime = 0;
    this.unsatCore = undefined;
    this._conflicts = undefined;
    this._values.clear();
    for (const v of this._variables) {
      v.value = null;
      v.reducedCost = null;
    }
    for (const bv of this._boolVars) {
      bv.value = null;
    }
    for (const c of this._constraints) {
      c.dual = null;
      c.slack = null;
    }
  }

  /**
   * Records a model mutation, invalidating any stored solution state and in-flight solver executions.
   */
  private recordModelMutation(): void {
    if (this.batchDepth > 0) {
      this.batchMutated = true;
      return;
    }
    this.modelRevision++;
    this.clearSolutionFields();
  }

  /**
   * Executes a multi-item model mutation atomically so failed batch edits neither leave
   * partial entities registered nor invalidate prior solved / in-flight state.
   */
  private runTransactionalBatch<T>(fn: () => T): T {
    if (this.batchDepth > 0) {
      return fn();
    }
    const varsLen = this._variables.length;
    const boolVarsLen = this._boolVars.length;
    const constrsLen = this._constraints.length;
    const logicalConstrsLen = this._logicalConstraints.length;
    const savedVarCounters = new Map(this.varPrefixCounters);
    const savedBoolVarCounters = new Map(this.boolVarPrefixCounters);
    const savedConstrCounters = new Map(this.constrPrefixCounters);
    const savedLogicalCounter = this.logicalConstrCounter;

    this.batchDepth = 1;
    this.batchMutated = false;
    this.batchUndoActions = [];

    try {
      const result = fn();
      this.batchDepth = 0;
      const mutated = this.batchMutated;
      this.batchMutated = false;
      this.batchUndoActions = [];
      if (mutated) {
        this.recordModelMutation();
      }
      return result;
    } catch (err) {
      this.batchDepth = 0;
      this.batchMutated = false;

      for (let i = varsLen; i < this._variables.length; i++) {
        const v = this._variables[i];
        this.varMapByName.delete(v.name);
        this.allVarsMap.delete(v.name);
        v.ownerModel = null;
        releaseVarOwnership(v, this);
      }
      this._variables.length = varsLen;

      for (let i = boolVarsLen; i < this._boolVars.length; i++) {
        const bv = this._boolVars[i];
        this.boolVarMapByName.delete(bv.name);
        this.allVarsMap.delete(bv.name);
      }
      this._boolVars.length = boolVarsLen;

      for (let i = constrsLen; i < this._constraints.length; i++) {
        const c = this._constraints[i];
        this.constrMapByName.delete(c.name);
        this.allConstrsMap.delete(c.name);
      }
      this._constraints.length = constrsLen;

      for (let i = logicalConstrsLen; i < this._logicalConstraints.length; i++) {
        const lc = this._logicalConstraints[i];
        this.logicalConstrMapByName.delete(lc.name);
        this.allConstrsMap.delete(lc.name);
      }
      this._logicalConstraints.length = logicalConstrsLen;

      for (let i = this.batchUndoActions.length - 1; i >= 0; i--) {
        this.batchUndoActions[i]();
      }
      this.batchUndoActions = [];

      this.varPrefixCounters = savedVarCounters;
      this.boolVarPrefixCounters = savedBoolVarCounters;
      this.constrPrefixCounters = savedConstrCounters;
      this.logicalConstrCounter = savedLogicalCounter;

      throw err;
    }
  }

  /**
   * Internal generator for domain-specific variables
   */
  private createDomainVars(
    domainType: "Binary" | "Integer" | "Continuous",
    arg1: any,
    arg2?: any,
    arg3?: any
  ): any {
    const label = domainType.toLowerCase();
    // 2D case: arg2 is number or array/iterable
    const isDim1Count = typeof arg1 === "number";
    const isDim2Count = typeof arg2 === "number";
    const isDim1Iterable = isKeyCollection(arg1);
    const isDim2Iterable = isKeyCollection(arg2);

    if (isDim2Count || isDim2Iterable) {
      if (isDim1Count) assertValidCount(arg1, label);
      if (isDim2Count) assertValidCount(arg2, label);
      if (!isDim1Count && !isDim1Iterable) {
        throw new Error(`Invalid arguments provided for ${label} variable creation`);
      }
      if (arg3 !== undefined && !isPlainOptionsObject(arg3)) {
        throw new Error(`Invalid arguments provided for ${label} variable creation`);
      }
      const rows = isDim1Count ? Array.from({ length: arg1 }, (_, i) => i) : Array.from(arg1);
      const cols = isDim2Count
        ? Array.from({ length: arg2 }, (_, i) => i)
        : arg2 === arg1
          ? rows
          : Array.from(arg2);
      const opts = arg3 || {};
      const prefix = opts.prefix || opts.name || "x";
      return this.runTransactionalBatch(() => {
        const matrix: any = isDim1Count ? [] : {};
        for (const r of rows) {
          const rowContainer: any = isDim2Count ? [] : {};
          for (const c of cols) {
            rowContainer[c as any] = this.addVar({
              ...opts,
              type: domainType,
              name: `${prefix}_${r}_${c}`,
            });
          }
          matrix[r as any] = rowContainer;
        }
        return matrix;
      });
    }

    // 1D single variable: arg1 is string, undefined, or options object
    if (typeof arg1 === "string" || arg1 === undefined) {
      if (arg2 !== undefined && !isPlainOptionsObject(arg2)) {
        throw new Error(`Invalid arguments provided for ${label} variable creation`);
      }
      const opts = (arg2 as BoundsOptions) || {};
      const explicitName = typeof arg1 === "string" ? arg1 : opts.name;
      return this.addVar({
        ...opts,
        type: domainType,
        name: explicitName,
      });
    }
    if (isPlainOptionsObject(arg1)) {
      if (arg2 !== undefined) {
        throw new Error(`Invalid arguments provided for ${label} variable creation`);
      }
      const opts = arg1 as BoundsOptions;
      return this.addVar({
        ...opts,
        type: domainType,
      });
    }

    // 1D multiple variables: count (number) or keys (array/iterable)
    if (arg2 !== undefined && !isPlainOptionsObject(arg2)) {
      throw new Error(`Invalid arguments provided for ${label} variable creation`);
    }
    const opts = (arg2 as BoundsOptions) || {};
    const prefix = opts.prefix || opts.name;
    if (typeof arg1 === "number") {
      assertValidCount(arg1, label);
      return this.runTransactionalBatch(() => {
        const result: Var[] = [];
        const p = prefix || "x";
        for (let i = 0; i < arg1; i++) {
          result.push(
            this.addVar({
              ...opts,
              type: domainType,
              name: undefined,
              prefix: p,
            })
          );
        }
        return result;
      });
    } else if (isKeyCollection(arg1)) {
      return this.runTransactionalBatch(() => {
        const result: Record<string, Var> = {};
        for (const key of arg1) {
          const varName = prefix ? `${prefix}_${key}` : `${key}`;
          result[key] = this.addVar({
            ...opts,
            type: domainType,
            name: varName,
          });
        }
        return result;
      });
    }

    throw new Error(`Invalid arguments provided for ${label} variable creation`);
  }

  /**
   * Create 0-1 binary decision variable(s) ($x \in \{0, 1\}$).
   *
   * **Scalar & indexed container overloads**:
   * - `m.binary("x", options?)` or `m.binary(options?)` -> `Var`
   * - `m.binary(count, options?)` -> `Var[]`
   * - `m.binary(keys, options?)` -> `Record<K, Var>`
   * - `m.binary(rowsCount, colsCount, options?)` -> `Var[][]`
   * - `m.binary(rowsCount, colKeys, options?)` -> `Array<Record<C, Var>>`
   * - `m.binary(rowKeys, colsCount, options?)` -> `Record<R, Var[]>`
   * - `m.binary(rowKeys, colKeys, options?)` -> `Record<R, Record<C, Var>>`
   *
   * **Warm-start (`initialValue`) semantics**:
   * - `options.initialValue` supplies an optional finite primal hint (`0` or `1` within tolerance `1e-6`),
   *   kept distinct from solved `v.value`.
   * - Supported by HiGHS and Pumpkin (`supportsWarmStart: true`); throws on GLPK and Z3.
   *
   * @example
   * ```ts
   * const m = new Model("BinaryVars");
   * const b = m.binary("b", { initialValue: 1 }); // Var
   * const vec = m.binary(4, { prefix: "u" }); // Var[]
   * const grid = m.binary(2, 3, { prefix: "g" }); // Var[][]
   * const byShift = m.binary(["day", "night"] as const); // Record<"day" | "night", Var>
   * ```
   */
  binary(name?: string, options?: BinaryOptions): Var;
  binary(options: BinaryOptions): Var;
  binary(count: number, options?: BinaryOptions): Var[];
  binary<K extends string | number>(
    keys: KeyCollection<K>,
    options?: BinaryOptions
  ): Record<K, Var>;
  binary(
    rows: number,
    cols: number,
    options?: BinaryOptions
  ): Var[][];
  binary<C extends string | number>(
    rows: number,
    cols: KeyCollection<C>,
    options?: BinaryOptions
  ): Array<Record<C, Var>>;
  binary<R extends string | number>(
    rows: KeyCollection<R>,
    cols: number,
    options?: BinaryOptions
  ): Record<R, Var[]>;
  binary<R extends string | number, C extends string | number>(
    rows: KeyCollection<R>,
    cols: KeyCollection<C>,
    options?: BinaryOptions
  ): Record<R, Record<C, Var>>;
  binary(arg1?: any, arg2?: any, arg3?: any): any {
    return this.createDomainVars("Binary", arg1, arg2, arg3);
  }

  /**
   * Create integer decision variable(s) ($y \in \mathbb{Z}$, default bounds `lb: 0`, `ub: Infinity`).
   *
   * **Scalar & indexed container overloads**:
   * - `m.integer("y", options?)` or `m.integer(options)` -> `Var`
   * - `m.integer(count, options?)` -> `Var[]`
   * - `m.integer(keys, options?)` -> `Record<K, Var>`
   * - `m.integer(rowsCount, colsCount, options?)` -> `Var[][]`
   * - `m.integer(rowsCount, colKeys, options?)` -> `Array<Record<C, Var>>`
   * - `m.integer(rowKeys, colsCount, options?)` -> `Record<R, Var[]>`
   * - `m.integer(rowKeys, colKeys, options?)` -> `Record<R, Record<C, Var>>`
   *
   * **Warm-start (`initialValue`) semantics**:
   * - `options.initialValue` supplies an optional finite integer primal hint within tolerance `1e-6` of `[lb, ub]`,
   *   kept distinct from solved `v.value`.
   * - Supported by HiGHS and Pumpkin (`supportsWarmStart: true`); throws on GLPK and Z3.
   *
   * @example
   * ```ts
   * const m = new Model("IntegerVars");
   * const n = m.integer("n", { lb: 0, ub: 10, initialValue: 4 }); // Var
   * const counts = m.integer(3, { lb: 0, prefix: "k" }); // Var[]
   * const matrix = m.integer(2, 2, { lb: 0, prefix: "m" }); // Var[][]
   * const byItem = m.integer(["desk", "chair"] as const, { lb: 0, ub: 50 }); // Record<"desk" | "chair", Var>
   * ```
   */
  integer(name?: string, options?: BoundsOptions): Var;
  integer(options: BoundsOptions): Var;
  integer(count: number, options?: BoundsOptions): Var[];
  integer<K extends string | number>(
    keys: KeyCollection<K>,
    options?: BoundsOptions
  ): Record<K, Var>;
  integer(
    rows: number,
    cols: number,
    options?: BoundsOptions
  ): Var[][];
  integer<C extends string | number>(
    rows: number,
    cols: KeyCollection<C>,
    options?: BoundsOptions
  ): Array<Record<C, Var>>;
  integer<R extends string | number>(
    rows: KeyCollection<R>,
    cols: number,
    options?: BoundsOptions
  ): Record<R, Var[]>;
  integer<R extends string | number, C extends string | number>(
    rows: KeyCollection<R>,
    cols: KeyCollection<C>,
    options?: BoundsOptions
  ): Record<R, Record<C, Var>>;
  integer(arg1?: any, arg2?: any, arg3?: any): any {
    return this.createDomainVars("Integer", arg1, arg2, arg3);
  }

  /**
   * Create continuous (real) decision variable(s) ($z \in \mathbb{R}$, default bounds `lb: 0`, `ub: Infinity`).
   *
   * **Scalar & indexed container overloads**:
   * - `m.continuous("z", options?)` or `m.continuous(options)` -> `Var`
   * - `m.continuous(count, options?)` -> `Var[]`
   * - `m.continuous(keys, options?)` -> `Record<K, Var>`
   * - `m.continuous(rowsCount, colsCount, options?)` -> `Var[][]`
   * - `m.continuous(rowsCount, colKeys, options?)` -> `Array<Record<C, Var>>`
   * - `m.continuous(rowKeys, colsCount, options?)` -> `Record<R, Var[]>`
   * - `m.continuous(rowKeys, colKeys, options?)` -> `Record<R, Record<C, Var>>`
   *
   * **Warm-start (`initialValue`) semantics**:
   * - `options.initialValue` supplies an optional finite primal hint within tolerance `1e-6` of `[lb, ub]`,
   *   kept distinct from solved `v.value`.
   * - Supported by HiGHS and Pumpkin (`supportsWarmStart: true`); throws on GLPK and Z3.
   *
   * @example
   * ```ts
   * const m = new Model("ContinuousVars");
   * const x = m.continuous("x", { lb: 0, ub: 100, initialValue: 25 }); // Var
   * const vec = m.continuous(4, { lb: 0, prefix: "v" }); // Var[]
   * const flow = m.continuous(2, 3, { lb: 0, prefix: "f" }); // Var[][]
   * const alloc = m.continuous(["A", "B"] as const, { lb: 0 }); // Record<"A" | "B", Var>
   * ```
   */
  continuous(name?: string, options?: BoundsOptions): Var;
  continuous(options: BoundsOptions): Var;
  continuous(count: number, options?: BoundsOptions): Var[];
  continuous<K extends string | number>(
    keys: KeyCollection<K>,
    options?: BoundsOptions
  ): Record<K, Var>;
  continuous(
    rows: number,
    cols: number,
    options?: BoundsOptions
  ): Var[][];
  continuous<C extends string | number>(
    rows: number,
    cols: KeyCollection<C>,
    options?: BoundsOptions
  ): Array<Record<C, Var>>;
  continuous<R extends string | number>(
    rows: KeyCollection<R>,
    cols: number,
    options?: BoundsOptions
  ): Record<R, Var[]>;
  continuous<R extends string | number, C extends string | number>(
    rows: KeyCollection<R>,
    cols: KeyCollection<C>,
    options?: BoundsOptions
  ): Record<R, Record<C, Var>>;
  continuous(arg1?: any, arg2?: any, arg3?: any): any {
    return this.createDomainVars("Continuous", arg1, arg2, arg3);
  }

  /**
   * Dynamically add a column (decision variable + constraint coefficients + objective cost) to the model.
   * This is the core primitive for Column Generation and Dantzig-Wolfe decomposition.
   *
   * @param options Column definition including variable type/bounds, objective cost, and constraint coefficients
   * @returns The newly created decision variable `Var`
   *
   * @example
   * ```ts
   * const m = new Model("ColumnExample");
   * m.constraint(expr`0 <= 10`, "demand_itemA");
   * m.constraint(expr`0 <= 10`, "demand_itemB");
   * const colVar = m.column({
   *   name: "pattern_1",
   *   type: "Continuous",
   *   lb: 0,
   *   cost: 1,
   *   coefficients: {
   *     demand_itemA: 2,
   *     demand_itemB: 1,
   *   },
   * });
   * ```
   */
  column(options: ColumnDefinition): Var {
    const varType = options.type || "Continuous";
    const v = this.addVar({
      name: options.name,
      type: varType,
      lb: options.lb,
      ub: options.ub,
    });

    if (typeof options.cost === "number" && options.cost !== 0) {
      this._objectiveExpr = this._objectiveExpr.add(v.mul(options.cost));
      this.recordModelMutation();
    }

    if (options.coefficients) {
      if (Array.isArray(options.coefficients)) {
        for (const item of options.coefficients) {
          if (Array.isArray(item)) {
            const [cOrName, coeff] = item;
            const c = typeof cOrName === "string" ? this.constrMapByName.get(cOrName) : cOrName;
            if (!c) {
              throw new Error(`Constraint '${String(cOrName)}' not found in model when adding column`);
            }
            c.addTerm(v, coeff);
          } else if (typeof item === "object" && item !== null) {
            const c =
              typeof item.constraint === "string"
                ? this.constrMapByName.get(item.constraint)
                : item.constraint;
            if (!c) {
              throw new Error(`Constraint '${String(item.constraint)}' not found in model when adding column`);
            }
            c.addTerm(v, item.coeff);
          }
        }
      } else if (options.coefficients instanceof Map) {
        for (const [cOrName, coeff] of options.coefficients.entries()) {
          const c = typeof cOrName === "string" ? this.constrMapByName.get(cOrName) : cOrName;
          if (!c) {
            throw new Error(`Constraint '${String(cOrName)}' not found in model when adding column`);
          }
          c.addTerm(v, coeff);
        }
      } else if (typeof options.coefficients === "object") {
        for (const [cName, coeff] of Object.entries(options.coefficients)) {
          const c = this.constrMapByName.get(cName);
          if (!c) {
            throw new Error(`Constraint '${cName}' not found in model when adding column`);
          }
          c.addTerm(v, coeff);
        }
      }
    }

    return v;
  }

  /**
   * Remove temporary variables (such as Column Generation Phase-I artificial slacks)
   * from the model, its objective expression, and all linear constraints.
   * @internal
   */
  removeVariables(vars: ReadonlyArray<Var>): void {
    if (vars.length === 0) return;
    const toRemove = new Set(vars);
    let mutated = false;

    const keptVars: Var[] = [];
    for (const v of this._variables) {
      if (toRemove.has(v)) {
        this.varMapByName.delete(v.name);
        this.allVarsMap.delete(v.name);
        if (v.ownerModel === this) {
          v.ownerModel = null;
        }
        releaseVarOwnership(v, this);
        mutated = true;
      } else {
        keptVars.push(v);
      }
    }
    this._variables = keptVars;

    if ("terms" in this._objectiveExpr) {
      for (const v of toRemove) {
        if (this._objectiveExpr.terms.delete(v)) {
          mutated = true;
        }
      }
    } else if ("linearTerms" in this._objectiveExpr) {
      for (const v of toRemove) {
        if (this._objectiveExpr.linearTerms.delete(v)) {
          mutated = true;
        }
      }
      for (const [key, entry] of [...this._objectiveExpr.quadTerms.entries()]) {
        if (toRemove.has(entry.var1) || toRemove.has(entry.var2)) {
          this._objectiveExpr.quadTerms.delete(key);
          mutated = true;
        }
      }
    }

    for (const c of this._constraints) {
      for (const v of toRemove) {
        if (c.lhs.terms.has(v)) {
          c.setTerm(v, 0);
          mutated = true;
        }
      }
    }

    if (mutated) {
      this.recordModelMutation();
    }
  }

  /**
   * Create propositional Boolean variable(s) (`BoolVar`: `true` / `false`) for SMT / SAT logical modeling.
   *
   * **Scalar & indexed container overloads**:
   * - `m.bool("flag", options?)` or `m.bool(options?)` -> `BoolVar`
   * - `m.bool(count, options?)` -> `BoolVar[]`
   * - `m.bool(keys, options?)` -> `Record<K, BoolVar>`
   * - `m.bool(rowsCount, colsCount, options?)` -> `BoolVar[][]`
   * - `m.bool(rowsCount, colKeys, options?)` -> `Array<Record<C, BoolVar>>`
   * - `m.bool(rowKeys, colsCount, options?)` -> `Record<R, BoolVar[]>`
   * - `m.bool(rowKeys, colKeys, options?)` -> `Record<R, Record<C, BoolVar>>`
   *
   * **Solver capability note**:
   * - Logical constraints over `BoolVar` (`and`, `or`, `not`, `implies`, `xor`) are solved natively by Pumpkin
   *   (`{ solver: "pumpkin" }`, bounded integer/boolean models) and Z3 (`{ solver: "z3" }`), and automatically
   *   linearized into 0-1 MIP constraints on HiGHS and GLPK.
   * - For 0-1 arithmetic variables in linear sums, objectives, or Big-M `m.indicator()`, use `m.binary()` instead.
   *
   * @example
   * ```ts
   * import "@ohtaman/washi/solvers/z3";
   *
   * const m = new Model("BoolVars", { solver: "z3" });
   * const vip = m.bool("vip"); // BoolVar
   * const flags = m.bool(3, { prefix: "f" }); // BoolVar[]
   * const grid = m.bool(2, 2, { prefix: "g" }); // BoolVar[][]
   * const byRole = m.bool(["admin", "guest"] as const); // Record<"admin" | "guest", BoolVar>
   * m.constraint(implies(vip, flags[0]), "vip_flag");
   * ```
   */
  bool(name?: string, options?: VarNameOptions): BoolVar;
  bool(options: VarNameOptions): BoolVar;
  bool(count: number, options?: VarNameOptions): BoolVar[];
  bool<K extends string | number>(
    keys: KeyCollection<K>,
    options?: VarNameOptions
  ): Record<K, BoolVar>;
  bool(
    rows: number,
    cols: number,
    options?: VarNameOptions
  ): BoolVar[][];
  bool<C extends string | number>(
    rows: number,
    cols: KeyCollection<C>,
    options?: VarNameOptions
  ): Array<Record<C, BoolVar>>;
  bool<R extends string | number>(
    rows: KeyCollection<R>,
    cols: number,
    options?: VarNameOptions
  ): Record<R, BoolVar[]>;
  bool<R extends string | number, C extends string | number>(
    rows: KeyCollection<R>,
    cols: KeyCollection<C>,
    options?: VarNameOptions
  ): Record<R, Record<C, BoolVar>>;
  bool(arg1?: any, arg2?: any, arg3?: any): any {
    // 2D case: arg2 is number or array/iterable
    const isDim1Count = typeof arg1 === "number";
    const isDim2Count = typeof arg2 === "number";
    const isDim1Iterable = isKeyCollection(arg1);
    const isDim2Iterable = isKeyCollection(arg2);

    if (isDim2Count || isDim2Iterable) {
      if (isDim1Count) assertValidCount(arg1, "boolean");
      if (isDim2Count) assertValidCount(arg2, "boolean");
      if (!isDim1Count && !isDim1Iterable) {
        throw new Error("Invalid arguments provided for boolean variable creation");
      }
      if (arg3 !== undefined && !isPlainOptionsObject(arg3)) {
        throw new Error("Invalid arguments provided for boolean variable creation");
      }
      const rows = isDim1Count ? Array.from({ length: arg1 }, (_, i) => i) : Array.from(arg1);
      const cols = isDim2Count
        ? Array.from({ length: arg2 }, (_, i) => i)
        : arg2 === arg1
          ? rows
          : Array.from(arg2);
      const opts = arg3 || {};
      const prefix = opts.prefix || opts.name || "p";
      return this.runTransactionalBatch(() => {
        const matrix: any = isDim1Count ? [] : {};
        for (const r of rows) {
          const rowContainer: any = isDim2Count ? [] : {};
          for (const c of cols) {
            rowContainer[c as any] = this.createBoolVar(`${prefix}_${r}_${c}`);
          }
          matrix[r as any] = rowContainer;
        }
        return matrix;
      });
    }

    // 1D single variable or options object
    if (typeof arg1 === "string" || arg1 === undefined) {
      if (arg2 !== undefined && !isPlainOptionsObject(arg2)) {
        throw new Error("Invalid arguments provided for boolean variable creation");
      }
      const opts = (arg2 as { prefix?: string; name?: string }) || {};
      const explicitName = typeof arg1 === "string" ? arg1 : opts.name;
      return this.createBoolVar(explicitName, opts.prefix);
    }
    if (isPlainOptionsObject(arg1)) {
      if (arg2 !== undefined) {
        throw new Error("Invalid arguments provided for boolean variable creation");
      }
      const opts = arg1 as { prefix?: string; name?: string };
      return this.createBoolVar(opts.name, opts.prefix);
    }

    // 1D multiple variables: count (number) or keys (array/iterable)
    if (arg2 !== undefined && !isPlainOptionsObject(arg2)) {
      throw new Error("Invalid arguments provided for boolean variable creation");
    }
    const opts = (arg2 as { prefix?: string; name?: string }) || {};
    const prefix = opts.prefix || opts.name;
    if (typeof arg1 === "number") {
      assertValidCount(arg1, "boolean");
      return this.runTransactionalBatch(() => {
        const result: BoolVar[] = [];
        const p = prefix || "p";
        for (let i = 0; i < arg1; i++) {
          result.push(this.createBoolVar(undefined, p));
        }
        return result;
      });
    } else if (isKeyCollection(arg1)) {
      return this.runTransactionalBatch(() => {
        const result: Record<string, BoolVar> = {};
        for (const key of arg1) {
          const varName = prefix ? `${prefix}_${key}` : `${key}`;
          result[key] = this.createBoolVar(varName);
        }
        return result;
      });
    }

    throw new Error("Invalid arguments provided for boolean variable creation");
  }

  private hasVarName(name: string): boolean {
    return this.varMapByName.has(name) || this.boolVarMapByName.has(name);
  }

  private getNextVarName(prefix: string): string {
    let counter = this.varPrefixCounters.get(prefix) ?? 0;
    let candidate = `${prefix}_${counter}`;
    while (this.hasVarName(candidate)) {
      counter++;
      candidate = `${prefix}_${counter}`;
    }
    this.varPrefixCounters.set(prefix, counter + 1);
    return candidate;
  }

  private getNextBoolVarName(prefix: string): string {
    let counter = this.boolVarPrefixCounters.get(prefix) ?? 0;
    let candidate = `${prefix}_${counter}`;
    while (this.hasVarName(candidate) || this.hasConstraintName(candidate)) {
      counter++;
      candidate = `${prefix}_${counter}`;
    }
    this.boolVarPrefixCounters.set(prefix, counter + 1);
    return candidate;
  }

  private hasConstraintName(name: string): boolean {
    return this.constrMapByName.has(name) || this.logicalConstrMapByName.has(name);
  }

  private hasBoolVarName(name: string): boolean {
    return this.boolVarMapByName.has(name);
  }

  private getNextConstrName(prefix: string = "c"): string {
    let counter = this.constrPrefixCounters.get(prefix) ?? 1;
    let candidate = `${prefix}_${counter}`;
    while (this.hasConstraintName(candidate) || this.hasBoolVarName(candidate)) {
      counter++;
      candidate = `${prefix}_${counter}`;
    }
    this.constrPrefixCounters.set(prefix, counter + 1);
    return candidate;
  }

  private getNextLogicalConstrName(): string {
    let counter = this.logicalConstrCounter + 1;
    let candidate = `lc_${counter}`;
    while (this.hasConstraintName(candidate) || this.hasBoolVarName(candidate)) {
      counter++;
      candidate = `lc_${counter}`;
    }
    this.logicalConstrCounter = counter;
    return candidate;
  }

  private createBoolVar(name?: string, prefix?: string): BoolVar {
    const trimmed = typeof name === "string" ? name.trim() : undefined;
    const rawPrefix = typeof prefix === "string" ? prefix.trim() : "";
    const resolvedPrefix = rawPrefix.length > 0 ? rawPrefix : "p";
    const varName = trimmed && trimmed.length > 0 ? trimmed : this.getNextBoolVarName(resolvedPrefix);
    if (this.hasVarName(varName)) {
      throw new Error(`Variable with name '${varName}' already exists in model`);
    }
    if (this.hasConstraintName(varName)) {
      throw new Error(
        `Boolean variable name '${varName}' conflicts with an existing constraint in model`
      );
    }
    const bv = new BoolVar(varName);
    this._boolVars.push(bv);
    this.boolVarMapByName.set(bv.name, bv);
    this.allVarsMap.set(bv.name, bv);
    this.recordModelMutation();
    return bv;
  }

  /**
   * Internal variable creator
   */
  private addVar(options?: VarOptions): Var {
    const opts = options || {};
    const trimmed = typeof opts.name === "string" ? opts.name.trim() : undefined;
    const explicitName = trimmed && trimmed.length > 0 ? trimmed : undefined;
    const rawPrefix = typeof opts.prefix === "string" ? opts.prefix.trim() : "";
    const resolvedPrefix = rawPrefix.length > 0 ? rawPrefix : "x";
    const savedCounter = this.varPrefixCounters.get(resolvedPrefix);
    const name = explicitName ?? this.getNextVarName(resolvedPrefix);

    try {
      // Validate unique name
      if (this.hasVarName(name)) {
        throw new Error(`Variable with name '${name}' already exists in model`);
      }

      const v = new Var({ ...opts, name, prefix: resolvedPrefix });
      v.hasExplicitName = explicitName !== undefined;
      validateVarBounds(v);
      claimVarOwnership(v, this);
      v.ownerModel = this;

      this._variables.push(v);
      this.varMapByName.set(v.name, v);
      this.allVarsMap.set(v.name, v);
      this.recordModelMutation();
      return v;
    } catch (err) {
      if (explicitName === undefined) {
        if (savedCounter === undefined) {
          this.varPrefixCounters.delete(resolvedPrefix);
        } else {
          this.varPrefixCounters.set(resolvedPrefix, savedCounter);
        }
      }
      throw err;
    }
  }

  /**
   * Get the current objective expression, or set the objective function and direction (`maximize(...)` / `minimize(...)`).
   * Calling `objective(spec)` replaces any previously defined objective and returns `this` for chaining.
   *
   * **Formulation & solver capability notes**:
   * - Supports linear (`LinExpr`, `Var`, `number`, formula string) and quadratic (`QuadExpr`: `^2`, `${x} * ${y}`) expressions.
   * - Quadratic terms are supported in **objectives only** (requires a QP-capable solver such as HiGHS; throws on Pumpkin, GLPK, and Z3).
   * - Passing a comparison `Constraint` (`<=`, `>=`, `==`) throws an Error.
   *
   * @example
   * ```ts
   * const m = new Model("ObjectiveExample");
   * const chairs = m.integer("chairs", { lb: 0 });
   * const tables = m.integer("tables", { lb: 0 });
   *
   * m.objective(maximize(expr`30 * ${chairs} + 50 * ${tables}`));
   * const currentExpr = m.objective();
   * ```
   */
  objective(): LinExpr | QuadExpr;
  objective(spec: ObjectiveSpec): this;
  objective(spec?: ObjectiveSpec): LinExpr | QuadExpr | this {
    if (arguments.length === 0) {
      return this._objectiveExpr.clone();
    }
    const raw = spec as unknown;
    if (
      raw instanceof Constraint ||
      (typeof raw === "object" &&
        raw !== null &&
        "sense" in raw &&
        "lhs" in raw &&
        "rhs" in raw) ||
      (typeof raw === "string" && /(<=|>=|==|!=|=<|=>|<|>|=)/.test(raw))
    ) {
      throw new Error(
        "Cannot use a Constraint as an objective. Did you mean to use m.constraint(expr`... <= ...`)? To set an objective, wrap an unconstrained expression with maximize(...) or minimize(...), e.g. m.objective(maximize(expr`30 * ${x}`))."
      );
    }
    if (
      typeof raw !== "object" ||
      raw === null ||
      !("expr" in raw) ||
      !("sense" in raw)
    ) {
      throw new Error(
        "m.objective(...) expects an ObjectiveSpec created with maximize(...) or minimize(...), e.g. m.objective(maximize(expr`30 * ${x}`))."
      );
    }
    this.applyObjective((raw as ObjectiveSpec).expr, (raw as ObjectiveSpec).sense);
    return this;
  }

  /**
   * Internal objective setter.
   */
  private applyObjective(expr: LinExpr | QuadExpr | Var | number | string | Constraint, sense?: OptimizationSense): void {
    if (
      expr instanceof Constraint ||
      (typeof expr === "object" &&
        expr !== null &&
        "sense" in expr &&
        "lhs" in expr &&
        "rhs" in expr) ||
      (typeof expr === "string" && /(<=|>=|==|!=|=<|=>|<|>|=)/.test(expr))
    ) {
      throw new Error(
        typeof expr === "string"
          ? "Cannot use a comparison constraint as an objective. Did you mean to use m.constraint(expr`... <= ...`)? To set an objective, wrap an unconstrained expression with maximize(...) or minimize(...), e.g. m.objective(maximize(expr`30 * ${x}`))."
          : "Cannot use a Constraint as an objective. Did you mean to use m.constraint(expr`... <= ...`)? To set an objective, wrap an unconstrained expression with maximize(...) or minimize(...), e.g. m.objective(maximize(expr`30 * ${x}`))."
      );
    }

    const newSense = sense !== undefined ? normalizeSense(sense) : this.sense;

    let parsedExpr: LinExpr | QuadExpr;
    if (typeof expr === "string") {
      parsedExpr = parseExpr(expr, (name) => this.varMapByName.get(name));
    } else if (typeof expr === "number") {
      parsedExpr = new LinExpr(new Map(), expr);
    } else if (expr instanceof QuadExpr) {
      parsedExpr = expr.clone();
    } else if (expr instanceof LinExpr) {
      parsedExpr = expr.clone();
    } else if (
      typeof expr === "object" &&
      expr !== null &&
      "quadTerms" in expr &&
      (expr as { quadTerms: unknown }).quadTerms instanceof Map &&
      "linearTerms" in expr &&
      (expr as { linearTerms: unknown }).linearTerms instanceof Map &&
      typeof (expr as { constant?: unknown }).constant === "number"
    ) {
      const q = expr as unknown as QuadExpr;
      parsedExpr = new QuadExpr(q.linearTerms, q.quadTerms, q.constant, q.nonlinearTerms);
    } else if (
      typeof expr === "object" &&
      expr !== null &&
      "terms" in expr &&
      (expr as { terms: unknown }).terms instanceof Map &&
      typeof (expr as { constant?: unknown }).constant === "number"
    ) {
      const l = expr as unknown as LinExpr;
      parsedExpr = new LinExpr(l.terms, l.constant, l.nonlinearTerms);
    } else if (
      expr instanceof Var ||
      (typeof expr === "object" &&
        expr !== null &&
        "id" in expr &&
        "name" in expr &&
        "lb" in expr &&
        "ub" in expr)
    ) {
      parsedExpr = new LinExpr(new Map([[expr as Var, 1]]), 0);
    } else {
      throw new Error(
        "Invalid objective expression: expected a finite number, Var, LinExpr, QuadExpr, or arithmetic expression string."
      );
    }

    // Validate objective numeric inputs and model ownership
    validateObjectiveExpr(parsedExpr, this.name, (v) => this.varMapByName.get(v.name) === v);

    this._sense = newSense;
    this._objectiveExpr = parsedExpr;
    this.recordModelMutation();
  }

  /**
   * Register linear comparison constraint(s) (`<=`, `>=`, `==`), SMT logical constraint(s) (`BoolVar`, `BoolExpr`),
   * or constraint formula string(s) on the model, returning the registered constraint(s).
   *
   * **Formulation & solver capability notes**:
   * - Rejects raw arithmetic expressions (`LinExpr`, `QuadExpr`) without a comparison operator and quadratic constraints.
   * - Logical constraints (`BoolVar`, `and`, `or`, `not`, `implies`, `xor`) are solved natively on Pumpkin
   *   (`{ solver: "pumpkin" }`, bounded integer/boolean models) and Z3 (`{ solver: "z3" }`), and automatically
   *   linearized into 0-1 MIP constraints on HiGHS and GLPK. Comparison `Constraint`s in negated positions
   *   (`implies` antecedents, `not`, `xor`) use exact `+/- 1` integer shifts over `Integer`/`Binary`
   *   variables with integer coefficients and RHS on MIP backends (and bounded `Integer`/`Binary` models on
   *   Pumpkin); `Continuous` or non-integer negated constraints throw an Error on MIP solvers and Pumpkin
   *   (use `{ solver: "z3" }`, or rewrite explicitly with `or(expr\`... >= ... + eps\`, ...)` / `m.bool()`).
   *
   * @example
   * ```ts
   * const m = new Model("ConstraintExample");
   * const desks = m.integer("desks", { lb: 0 });
   * const chairs = m.integer("chairs", { lb: 0 });
   * const x = m.continuous(3, { lb: 0, prefix: "x" });
   *
   * const wood = m.constraint(expr`${desks} + 2 * ${chairs} <= 40`, "wood");
   * const caps = m.constraint(x.map((v) => expr`${v} <= 10`));
   * m.constraint(desks.ge(2));
   * m.constraint(chairs.ge(4));
   * ```
   */
  constraint(constraint: Constraint | LinExpr | QuadExpr | string, name?: string): Constraint;
  constraint<T extends BoolExpr>(constraint: T, name?: string): T;
  constraint(constraint: ConstraintItem | LinExpr | QuadExpr, name?: string): Constraint | BoolExpr;
  constraint(constraints: ReadonlyArray<Constraint | LinExpr | QuadExpr | string>): Constraint[];
  constraint<T extends BoolExpr>(constraints: ReadonlyArray<T>): T[];
  constraint(
    constraints: ReadonlyArray<ConstraintItem | LinExpr | QuadExpr>
  ): Array<Constraint | BoolExpr>;
  constraint(
    item: ConstraintItem | LinExpr | QuadExpr | ReadonlyArray<ConstraintItem | LinExpr | QuadExpr>,
    name?: string
  ): Constraint | BoolExpr | Array<Constraint | BoolExpr> {
    if (Array.isArray(item)) {
      return this.runTransactionalBatch(() => {
        const added: Array<Constraint | BoolExpr> = [];
        for (const elem of item) {
          added.push(this.constraint(elem));
        }
        return added;
      });
    }
    if (
      item instanceof QuadExpr ||
      (typeof item === "object" && item !== null && "quadTerms" in item)
    ) {
      throw new Error(
        "Constraint must contain a comparison operator (<=, >=, ==): cannot add a quadratic expression as a constraint."
      );
    }
    if (
      item instanceof LinExpr ||
      (typeof item === "object" && item !== null && "terms" in item)
    ) {
      throw new Error(
        "Constraint must contain a comparison operator (<=, >=, ==): cannot add a linear expression without a comparison operator. Use expr`... <= ...` or .le(), .ge(), .eq()."
      );
    }
    if (isNumericVarLike(item)) {
      throw new Error(
        `Cannot add numeric variable "${item.name}" directly as a constraint without a comparison operator (<=, >=, ==). Numeric variables require a comparison such as expr\`\${x} <= 10\` or x.le(10), whereas propositional BoolVar variables must be created with m.bool().`
      );
    }
    return this.addConstraint(item as Constraint | BoolExpr | string, name);
  }

  /**
   * Internal linear or logical constraint adder
   */
  private addConstraint(constraint: Constraint | LinExpr | QuadExpr | string, name?: string): Constraint;
  private addConstraint(constraint: BoolExpr, name?: string): BoolExpr;
  private addConstraint(constraint: Constraint | LinExpr | QuadExpr | BoolExpr | string, name?: string): Constraint | BoolExpr;
  private addConstraint(constraint: Constraint | LinExpr | QuadExpr | BoolExpr | string, name?: string): Constraint | BoolExpr {
    if (
      constraint instanceof QuadExpr ||
      (typeof constraint === "object" && constraint !== null && "quadTerms" in constraint)
    ) {
      throw new Error(
        "Constraint must contain a comparison operator (<=, >=, ==): cannot add a quadratic expression as a constraint."
      );
    }
    if (
      constraint instanceof LinExpr ||
      (typeof constraint === "object" && constraint !== null && "terms" in constraint)
    ) {
      throw new Error(
        "Constraint must contain a comparison operator (<=, >=, ==): cannot add a linear expression without a comparison operator. Use expr`... <= ...` or .le(), .ge(), .eq()."
      );
    }
    if (isNumericVarLike(constraint)) {
      throw new Error(
        `Cannot add numeric variable "${constraint.name}" directly as a constraint without a comparison operator (<=, >=, ==). Numeric variables require a comparison such as expr\`\${x} <= 10\` or x.le(10), whereas propositional BoolVar variables must be created with m.bool().`
      );
    }
    if (constraint instanceof BoolExpr) {
      const explicitName = typeof name === "string" && name.trim().length > 0 ? name.trim() : undefined;
      if (explicitName !== undefined) {
        if (this.hasConstraintName(explicitName)) {
          throw new Error(`Constraint with name '${explicitName}' already exists in model`);
        }
        if (this.hasBoolVarName(explicitName)) {
          throw new Error(
            `Constraint name '${explicitName}' conflicts with an existing Boolean variable in model`
          );
        }
      }
      const savedLogicalCounter = this.logicalConstrCounter;
      const constrName = explicitName ?? this.getNextLogicalConstrName();
      try {
        validateLogicElement(
          constraint,
          constrName,
          this.name,
          (v) => this.varMapByName.get(v.name) === v,
          (bv) => this.boolVarMapByName.get(bv.name) === bv,
          this
        );
      } catch (err) {
        if (explicitName === undefined) {
          this.logicalConstrCounter = savedLogicalCounter;
        }
        throw err;
      }

      attachLogicElementOwnership(
        constraint,
        this,
        this.batchDepth > 0 ? this.batchUndoActions : undefined
      );
      const lcEntry: LogicalConstraint = Object.freeze({
        kind: "logical" as const,
        name: constrName,
        expr: constraint,
        dual: null,
        slack: null,
      });
      this._logicalConstraints.push(lcEntry);
      this.logicalConstrMapByName.set(constrName, lcEntry);
      this.allConstrsMap.set(constrName, lcEntry);
      this.recordModelMutation();
      return constraint;
    }

    const constr =
      typeof constraint === "string"
        ? parseConstraint(constraint, (varName) => this.varMapByName.get(varName), name)
        : constraint;

    if (
      typeof constr !== "object" ||
      constr === null ||
      !("sense" in constr) ||
      !("lhs" in constr) ||
      !("rhs" in constr)
    ) {
      throw new Error(
        "Invalid constraint passed to m.constraint(...): expected a linear Constraint (e.g. expr`${x} <= 10` or x.le(10)), a propositional BoolVar/BoolExpr (created with m.bool()), or an array of constraints."
      );
    }

    if (constr.ownerModel && constr.ownerModel !== this) {
      validateLinearConstraint(constr, this.name, (v) => this.varMapByName.get(v.name) === v, constr.name);
      claimConstraintOwnership(constr, this);
    }

    const explicitName =
      typeof name === "string" && name.trim().length > 0
        ? name.trim()
        : constr.hasExplicitName
        ? constr.name.trim()
        : undefined;
    if (explicitName !== undefined) {
      if (this.hasConstraintName(explicitName)) {
        throw new Error(`Constraint with name '${explicitName}' already exists in model`);
      }
      if (this.hasBoolVarName(explicitName)) {
        throw new Error(
          `Constraint name '${explicitName}' conflicts with an existing Boolean variable in model`
        );
      }
    }

    const savedCounter = this.constrPrefixCounters.get("c");
    const resolvedName = explicitName ?? this.getNextConstrName("c");
    let prevOwnerModel: Model | undefined;
    try {
      validateLinearConstraint(constr, this.name, (v) => this.varMapByName.get(v.name) === v, resolvedName);
      prevOwnerModel = claimConstraintOwnership(constr, this);
    } catch (err) {
      if (explicitName === undefined) {
        if (savedCounter === undefined) {
          this.constrPrefixCounters.delete("c");
        } else {
          this.constrPrefixCounters.set("c", savedCounter);
        }
      }
      throw err;
    }

    const prevName = constr.name;
    const prevExplicit = constr.hasExplicitName;
    const prevOwner = constr.ownerModel;
    const savedPrevOwnerModel = prevOwnerModel;
    this.batchUndoActions.push(() => {
      constr.ownerModel = prevOwner;
      constr._assignModelName(prevName, prevExplicit);
      releaseConstraintOwnership(constr, this, savedPrevOwnerModel);
    });
    if (this.batchDepth === 0) {
      this.batchUndoActions = [];
    }
    constr._assignModelName(resolvedName, true);
    constr.ownerModel = this;
    this._constraints.push(constr);
    this.constrMapByName.set(constr.name, constr);
    this.allConstrsMap.set(constr.name, constr);
    this.recordModelMutation();
    return constr;
  }

  /**
   * Add an indicator constraint via floating-point Big-M auto-linearization:
   * `"If binVar === activeValue, then constraint holds"` (`activeValue` defaults to `1`).
   *
   * **Formulation & solver capability notes**:
   * - Automatically linearizes `<=`, `>=`, and `==` constraints for LP/MIP solvers (HiGHS, GLPK) and `toLpString()`
   *   under standard floating-point feasibility tolerances (`==` generates `_le` and `_ge` rows).
   * - When `options.M` is omitted, native logic/SMT solvers bypass Big-M linearization: Pumpkin lowers
   *   `m.indicator()` via native `implied_by` over bounded integer/binary constraints, and Z3 lowers via
   *   native `ctx.Implies` (passing explicit `{ M }` preserves Big-M rows across backends).
   * - Variables appearing in `constraint` must have finite bounds (`lb`/`ub`) to derive a safe tight Big-M
   *   automatically, unless an explicit `{ M }` override is supplied in `options`.
   * - Because Big-M rows are floating-point linear relaxations, explicit Big-M indicators do not guarantee
   *   exact rational equivalence in SMT solvers (Z3); omit `M` or use `implies(...)` with `m.bool(...)`
   *   when exact SMT diagnosis is required.
   *
   * @example
   * ```ts
   * const m = new Model("IndicatorExample");
   * const b = m.binary("b");
   * const x = m.continuous("x", { lb: 0, ub: 100 });
   * // Enforces x <= 50 when b === 1 (relaxed to x <= 100 when b === 0)
   * m.indicator(b, expr`${x} <= 50`, { activeValue: 1, name: "cap_when_b" });
   * ```
   */
  indicator(
    binVar: Var,
    constraint: Constraint | LinExpr | QuadExpr,
    options: IndicatorOptions = {}
  ): Constraint[] {
    if ((binVar as unknown) instanceof BoolExpr) {
      throw new Error(
        "Invalid binary variable passed to indicator(): received a propositional BoolVar/BoolExpr, but m.indicator() requires a 0-1 numeric binary Var created with m.binary(). For general boolean logic with m.bool(), use m.constraint(implies(flag, expr`${x} <= 10`)) with the Z3 solver."
      );
    }
    if (!(binVar instanceof Var)) {
      throw new Error(
        "Invalid binary variable passed to indicator(). Expected a 0-1 binary Var instance created with m.binary() (or use implies(flag, ...) with m.bool() and the Z3 solver for general boolean logic)."
      );
    }
    const isBinary =
      binVar.type === "Binary" ||
      (binVar.type === "Integer" && binVar.lb === 0 && binVar.ub === 1);
    if (!isBinary) {
      throw new Error(
        `Invalid variable "${binVar.name}" passed to indicator(): variable has type "${binVar.type}" with bounds [${binVar.lb}, ${binVar.ub}]. Indicator activation variable must be a Binary variable created with m.binary() (or Integer variable with bounds [0, 1]).`
      );
    }

    if (
      constraint instanceof QuadExpr ||
      (typeof constraint === "object" && constraint !== null && "quadTerms" in constraint)
    ) {
      throw new Error(
        "Quadratic expressions or constraints are not supported in indicator constraints (only linear Constraints with <=, >=, or == such as expr`${x} <= 10` are allowed)."
      );
    }
    if (
      typeof constraint !== "object" ||
      constraint === null ||
      !("sense" in constraint) ||
      !("lhs" in constraint) ||
      !("rhs" in constraint)
    ) {
      throw new Error(
        "Invalid constraint expression passed to indicator(). Expression must include a comparison operator (<=, >=, ==), e.g. m.indicator(b, expr`${x} <= 10`). For general boolean logic (such as BoolVar or implies/and/or/not), use m.constraint(implies(flag, ...)) with the Z3 solver."
      );
    }
    const resolvedConstraint = constraint as Constraint;
    if (resolvedConstraint.sense === "!=") {
      throw new Error(
        `Constraint "${resolvedConstraint.name}" uses discrete "!=", which is not supported in m.indicator(). Use m.constraint(implies(${binVar.name}.eq(1), ...)) instead.`
      );
    }
    if (resolvedConstraint.lhs.hasNonlinearTerms()) {
      throw new Error(
        `Constraint "${resolvedConstraint.name}" contains nonlinear terms (max/min/abs/at), which are not supported in m.indicator().`
      );
    }
    const activeVal = options.activeValue !== undefined ? options.activeValue : 1;
    if (activeVal !== 0 && activeVal !== 1) {
      throw new Error(
        `Invalid activeValue: ${activeVal}. Indicator activeValue must be 0 or 1.`
      );
    }
    if (this.varMapByName.get(binVar.name) !== binVar) {
      throw new Error(
        `Variable "${binVar.name}" passed to indicator() does not belong to model "${this.name}". All variables must belong to the model by object identity.`
      );
    }

    const explicitOptName =
      typeof options.name === "string" && options.name.trim().length > 0
        ? options.name.trim()
        : undefined;
    const savedCounter = this.constrPrefixCounters.get("c");
    const { lhs, sense, rhs } = resolvedConstraint;

    let baseName: string;
    let leName: string;
    let geName: string;
    if (explicitOptName !== undefined) {
      baseName = explicitOptName;
      leName = sense === "==" ? `${baseName}_le` : baseName;
      geName = sense === "==" ? `${baseName}_ge` : baseName;
    } else if (resolvedConstraint.hasExplicitName) {
      baseName = `ind_${binVar.name}_${resolvedConstraint.name.trim()}`;
      leName = sense === "==" ? `${baseName}_le` : baseName;
      geName = sense === "==" ? `${baseName}_ge` : baseName;
    } else {
      do {
        const targetConstrName = this.getNextConstrName("c");
        baseName = `ind_${binVar.name}_${targetConstrName}`;
        leName = sense === "==" ? `${baseName}_le` : baseName;
        geName = sense === "==" ? `${baseName}_ge` : baseName;
      } while (
        ((sense === "<=" || sense === "==") && (this.hasConstraintName(leName) || this.hasBoolVarName(leName))) ||
        ((sense === ">=" || sense === "==") && (this.hasConstraintName(geName) || this.hasBoolVarName(geName)))
      );
    }

    const pending: Array<[Constraint, string]> = [];
    try {
      if ((sense === "<=" || sense === "==") && (this.hasConstraintName(leName) || this.hasBoolVarName(leName))) {
        throw new Error(
          this.hasBoolVarName(leName)
            ? `Constraint name '${leName}' conflicts with an existing Boolean variable in model`
            : `Constraint with name '${leName}' already exists in model`
        );
      }
      if ((sense === ">=" || sense === "==") && (this.hasConstraintName(geName) || this.hasBoolVarName(geName))) {
        throw new Error(
          this.hasBoolVarName(geName)
            ? `Constraint name '${geName}' conflicts with an existing Boolean variable in model`
            : `Constraint with name '${geName}' already exists in model`
        );
      }
      if (options.M !== undefined) {
        validateUserBigM(options.M, baseName);
      }

      const isOwnedVar = (v: Var) => this.varMapByName.get(v.name) === v;
      for (const [v] of lhs.terms) {
        if (!isOwnedVar(v)) {
          throw new Error(
            `Variable "${v.name}" in constraint "${baseName}" does not belong to model "${this.name}". All variables must belong to the model by object identity.`
          );
        }
      }

      if (sense === "<=" || sense === "==") {
        const mLe = options.M !== undefined ? options.M : deriveBigMForLe(lhs, rhs, leName);
        const leLinearized = buildIndicatorLinearization(binVar, lhs, "<=", rhs, activeVal, mLe, leName);
        const cLe = new Constraint(leLinearized.lhs, "<=", leLinearized.rhs, leName);
        if (options.M === undefined) {
          cLe._setIndicatorOrigin({
            binVar,
            activeValue: activeVal,
            targetLhs: lhs.clone(),
            targetSense: "<=",
            targetRhs: rhs,
            derivedM: mLe,
          });
        }
        pending.push([cLe, leName]);
      }
      if (sense === ">=" || sense === "==") {
        const mGe = options.M !== undefined ? options.M : deriveBigMForGe(lhs, rhs, geName);
        const geLinearized = buildIndicatorLinearization(binVar, lhs, ">=", rhs, activeVal, mGe, geName);
        const cGe = new Constraint(geLinearized.lhs, ">=", geLinearized.rhs, geName);
        if (options.M === undefined) {
          cGe._setIndicatorOrigin({
            binVar,
            activeValue: activeVal,
            targetLhs: lhs.clone(),
            targetSense: ">=",
            targetRhs: rhs,
            derivedM: mGe,
          });
        }
        pending.push([cGe, geName]);
      }

      for (const [cRow, rowName] of pending) {
        validateLinearConstraint(cRow, this.name, isOwnedVar, rowName);
      }
    } catch (err) {
      if (savedCounter === undefined) {
        this.constrPrefixCounters.delete("c");
      } else {
        this.constrPrefixCounters.set("c", savedCounter);
      }
      throw err;
    }

    return this.runTransactionalBatch(() =>
      pending.map(([cRow, rowName]) => this.addConstraint(cRow, rowName))
    );
  }

  /**
   * Validate model integrity and serialize the model's linear/quadratic objective,
   * linear constraints, and numeric variable bounds/domains (`Continuous`, `Integer`, `Binary`) to a
   * standard CPLEX LP format string with collision-free sanitized identifiers.
   *
   * **Note**: Propositional `BoolVar`s and SMT logical constraints are not part of the CPLEX LP format.
   *
   * @example
   * ```ts
   * const m = new Model("LpExportExample");
   * const x = m.integer("x", { lb: 0, ub: 10 });
   * m.objective(maximize(expr`5 * ${x}`));
   * m.constraint(expr`${x} <= 8`, "cap");
   * const lpText = m.toLpString();
   * ```
   */
  toLpString(): string {
    this.validateIntegrityInternal();
    if (hasNonlinearOrNeq(this._objectiveExpr, this._constraints)) {
      const linResult = linearizeModelForMip(
        this._variables,
        [],
        this._constraints,
        [],
        { expr: this._objectiveExpr, sense: this.sense }
      );
      const { lpString } = generateLpString({
        name: this.name,
        sense: this.sense,
        objective: linResult.objective ?? this._objectiveExpr,
        constraints: linResult.constraints,
        variables: linResult.variables,
      });
      return lpString;
    }
    const { lpString } = generateLpString({
      name: this.name,
      sense: this.sense,
      objective: this._objectiveExpr.clone(),
      constraints: this._constraints,
      variables: this._variables,
    });
    return lpString;
  }

  /**
   * Internally validates model integrity: variable bounds, ownership, numeric sanity, and unique constraint names.
   */
  private validateIntegrityInternal(): void {
    validateModelIntegrity({
      model: this,
      name: this.name,
      variables: this._variables,
      boolVars: this._boolVars,
      constraints: this._constraints,
      logicalConstraints: this._logicalConstraints,
      objectiveExpr: this._objectiveExpr,
      getVarByName: (name) => this.varMapByName.get(name),
      getBoolVarByName: (name) => this.boolVarMapByName.get(name),
      getConstraintByName: (name) => this.constrMapByName.get(name),
      getLogicalConstraintByName: (name) => this.logicalConstrMapByName.get(name),
    });
  }

  private ensureExecutionValid(
    startRevision: number,
    opId: number,
    opName: "solve" | "check"
  ): void {
    if (this.modelRevision !== startRevision) {
      if (this.activeOperationId === opId) {
        this.clearSolutionFields();
      }
      throw new Error(
        `Model "${this.name}" was modified while ${opName}() was in progress; stale solver result was discarded.`
      );
    }
    if (this.activeOperationId !== opId) {
      throw new Error(
        `Stale ${opName}() result discarded because a newer solve or check operation was started on model "${this.name}".`
      );
    }
  }

  private wrapSolveOptions(
    activeSolver: Solver,
    activeOptions: SolveOptions,
    startRevision: number,
    opId: number,
    normalizeObjective: boolean
  ): SolveOptions {
    const userOnProgress = activeOptions.onProgress;
    if (!userOnProgress) {
      return activeOptions;
    }
    return {
      ...activeOptions,
      onProgress: (event) => {
        if (this.activeOperationId !== opId || this.modelRevision !== startRevision) {
          return;
        }
        if (
          normalizeObjective &&
          typeof event.objectiveValue === "number" &&
          Number.isFinite(event.objectiveValue)
        ) {
          const normalizedObj = this.normalizeObjectiveValue(
            event.objectiveValue,
            activeSolver,
            activeOptions
          );
          if (!Object.is(normalizedObj, event.objectiveValue)) {
            const hasBound =
              typeof event.objectiveBound === "number" && Number.isFinite(event.objectiveBound);
            const absGap = hasBound
              ? Math.abs(normalizedObj - (event.objectiveBound as number)) + 0
              : undefined;
            const nextEvent: typeof event = {
              ...event,
              objectiveValue: normalizedObj,
            };
            if (hasBound && "absoluteGap" in event && event.absoluteGap !== undefined) {
              nextEvent.absoluteGap = absGap;
            }
            if (hasBound && "relativeGap" in event && event.relativeGap !== undefined) {
              if (absGap === 0) {
                nextEvent.relativeGap = 0;
              } else if (Math.abs(normalizedObj) > 0 && absGap !== undefined) {
                nextEvent.relativeGap = absGap / Math.abs(normalizedObj);
              } else {
                delete nextEvent.relativeGap;
              }
            }
            userOnProgress(nextEvent);
            return;
          }
        }
        userOnProgress(event);
      },
    };
  }

  private hasPrimalFromResult(result: SolverResult): boolean {
    if (typeof result.hasPrimalSolution === "boolean") {
      return result.hasPrimalSolution;
    }
    const status = result.status;
    const termStatus = result.terminationStatus ?? status;
    const rawValues = result.values || {};
    const rawBoolValues = result.boolValues || {};
    return (
      status !== "Infeasible" &&
      status !== "Unsat" &&
      status !== "Unbounded" &&
      status !== "Error" &&
      status !== "NotSolved" &&
      termStatus !== "Infeasible" &&
      termStatus !== "Unsat" &&
      termStatus !== "Unbounded" &&
      termStatus !== "InfeasibleOrUnbounded" &&
      termStatus !== "Error" &&
      termStatus !== "NotSolved" &&
      (status === "Optimal" ||
        status === "Feasible" ||
        status === "Sat" ||
        termStatus === "Optimal" ||
        termStatus === "Feasible" ||
        termStatus === "Sat" ||
        (typeof result.objectiveValue === "number" && Number.isFinite(result.objectiveValue)) ||
        Object.values(rawValues).some(
          (val) => (typeof val === "number" && Number.isFinite(val)) || typeof val === "boolean"
        ) ||
        Object.values(rawBoolValues).some((val) => typeof val === "boolean"))
    );
  }

  private normalizePrimalValue(
    v: Var,
    val: number,
    activeSolver: Solver,
    activeOptions: SolverOptions
  ): number {
    const isRelaxed = (activeOptions.relax ?? activeSolver.options?.relax) === true;
    if (
      !isRelaxed &&
      isDiscreteNumericVar(v) &&
      Math.abs(val - Math.round(val)) <= 1e-5
    ) {
      return Math.round(val) + 0;
    }
    return val;
  }

  private normalizeObjectiveValue(
    val: number,
    activeSolver: Solver,
    activeOptions: SolverOptions
  ): number {
    const isRelaxed = (activeOptions.relax ?? activeSolver.options?.relax) === true;
    if (!isRelaxed && isProvablyIntegerExpr(this._objectiveExpr)) {
      const rounded = Math.round(val);
      if (Number.isSafeInteger(rounded) && Math.abs(val - rounded) <= 1e-5) {
        return rounded + 0;
      }
    }
    return val;
  }

  /**
   * Resolves the target solver and execution options without mutating caller-owned objects,
   * stripping the routing `solver` field from the returned `SolverOptions`.
   */
  private resolveSolverAndOptions(
    solverOrOptions?: Solver | string | SolveOptions,
    options?: SolveOptions
  ): { activeSolver: Solver; activeOptions: SolverOptions } {
    if (
      solverOrOptions &&
      typeof solverOrOptions === "object" &&
      "solve" in solverOrOptions &&
      typeof (solverOrOptions as any).solve === "function"
    ) {
      const { solver: _ignored, ...rest } = options || {};
      return { activeSolver: solverOrOptions as Solver, activeOptions: rest };
    }
    if (typeof solverOrOptions === "function") {
      const { solver: _ignored, ...rest } = options || {};
      return { activeSolver: new (solverOrOptions as any)(rest), activeOptions: rest };
    }
    if (typeof solverOrOptions === "string") {
      const { solver: _ignored, ...rest } = options || {};
      return { activeSolver: getSolver(solverOrOptions, rest), activeOptions: rest };
    }
    const { solver: solverChoice, ...rest } = (solverOrOptions as SolveOptions) || {};
    if (solverChoice) {
      return { activeSolver: getSolver(solverChoice, rest), activeOptions: rest };
    }
    return { activeSolver: this.solver || getSolver(), activeOptions: rest };
  }


  /**
   * Solve the continuous (LP) relaxation of the model.
   * Treats all integer and binary decision variables as continuous variables within their bounds.
   * This computes theoretical lower/upper dual bounds and extracts constraint shadow prices (duals),
   * which is the foundational building block for Column Generation, Dantzig-Wolfe, and Benders decomposition.
   *
   * @param solverOrOptions Optional solver instance, name, or solve options
   * @param options Solve options
   * @returns Solver status ("Optimal", "Infeasible", etc.)
   *
   * @example
   * ```ts
   * const m = new Model("RelaxExample");
   * const x = m.integer("x", { lb: 0, ub: 10 });
   * m.objective(maximize(x));
   * m.constraint(expr`${x} <= 5.5`, "cap");
   * const status = await m.relax();
   * if (status === "Optimal") {
   *   const bound = m.objectiveValue;
   *   const shadow = m.solution?.duals?.cap;
   * }
   * ```
   */
  async relax(
    solverOrOptions?: Solver | string | SolveOptions,
    options?: SolveOptions
  ): Promise<SolverStatus> {
    const isOptionsObj =
      typeof solverOrOptions === "object" && solverOrOptions !== null && !("solve" in solverOrOptions);
    const effectiveOptions: SolveOptions = isOptionsObj
      ? { ...solverOrOptions, relax: true }
      : { ...(options || {}), relax: true };
    const effectiveSolver = isOptionsObj ? undefined : solverOrOptions;
    return effectiveSolver
      ? this.solve(effectiveSolver, effectiveOptions)
      : this.solve(effectiveOptions);
  }

  /**
   * Solve the optimization model using the configured solver (defaults to HiGHS WASM)
   * or a solver passed dynamically (e.g., `await m.solve("pumpkin")`, `await m.solve("glpk")`, or `await m.solve({ timeLimit: 10 })`).
   *
   * **Return status (`SolverStatus`)**:
   * - Built-in optimization solvers return `"Optimal"`, `"Feasible"`, `"Infeasible"`, `"Unbounded"`,
   *   `"TimeLimit"`, `"IterationLimit"`, `"Error"`, `"Unknown"`, or `"NotSolved"` (`"Sat"` / `"Unsat"`
   *   are included in `SolverStatus` for custom/satisfiability adapters).
   * - When a time-, iteration-, or solution-limited run (or an interrupted solve) has found a valid
   *   primal incumbent, `solve()` returns `"Feasible"` (`m.hasPrimalSolution === true`, with the exact
   *   stopping reason in `m.terminationStatus`).
   * - After solving, read primal/dual values via `x.value`, `m.values`, `m.objectiveValue`,
   *   `constr.dual`, `constr.slack`, and `x.reducedCost`, and verify primal feasibility with `m.verify()`.
   *
   * **Solver capability preconditions**:
   * - Quadratic objectives (`QuadExpr`) require `supportsQP` (supported by HiGHS; throws on Pumpkin, GLPK, and Z3).
   * - Logical constraints (`BoolVar`, `and`, `or`, `not`, `implies`, `xor`) execute natively on solvers
   *   with `supportsLogicalConstraints` or `supportsSMT` (Pumpkin, Z3), and are auto-linearized for MIP solvers (HiGHS, GLPK).
   * - Primal `initialValue` warm starts require `supportsWarmStart` (supported by HiGHS and Pumpkin; throws on GLPK and Z3).
   * - Mutating the model or starting a newer `solve()` / `check()` while in flight discards the stale
   *   result and rejects the pending promise.
   *
   * @example
   * ```ts
   * const m = new Model("SolveExample");
   * const x = m.integer("x", { lb: 0, ub: 50, initialValue: 10 });
   * const y = m.integer("y", { lb: 0, ub: 50 });
   * m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
   * m.constraint(expr`${x} + 2 * ${y} <= 40`, "resource_limit");
   *
   * const status = await m.solve();
   * const report = m.verify();
   * const obj = m.objectiveValue;
   * ```
   */
  async solve(
    solverOrOptions?: Solver | string | SolveOptions,
    options?: SolveOptions
  ): Promise<SolverStatus> {
    const opId = ++this.activeOperationId;
    const startRevision = this.modelRevision;
    this.clearSolutionFields();
    this.validateIntegrityInternal();

    const { activeSolver, activeOptions } = this.resolveSolverAndOptions(solverOrOptions, options);

    // Capability check: Validate if solver supports quadratic objectives
    const hasQuadObjective =
      this._objectiveExpr instanceof QuadExpr && this._objectiveExpr.quadTerms.size > 0;
    if (hasQuadObjective && activeSolver.capabilities?.supportsQP === false) {
      throw new Error(
        `Solver "${activeSolver.name}" does not support quadratic objectives (QP). Please use a QP-capable solver such as HiGHS or Clarabel.`
      );
    }

    // Handle logical constraints:
    // If solver natively supports logical constraints or SMT (e.g. Pumpkin, Z3), pass logical constraints as-is.
    // If solver is LP/MIP (HiGHS, GLPK), auto-linearize logical constraints into binary MIP formulation.
    let modelData: SolveModelData;
    let linResult: ReturnType<typeof linearizeModelForMip> | null = null;

    const supportsNativeLogic =
      activeSolver.capabilities?.supportsLogicalConstraints === true ||
      activeSolver.capabilities?.supportsSMT === true;

    const needsMipLinearization =
      !supportsNativeLogic &&
      (this._logicalConstraints.length > 0 ||
        this._boolVars.length > 0 ||
        hasNonlinearOrNeq(this._objectiveExpr, this._constraints));

    if (needsMipLinearization) {
      linResult = linearizeModelForMip(
        this._variables,
        this._boolVars,
        this._constraints,
        this._logicalConstraints,
        { expr: this._objectiveExpr, sense: this.sense }
      );
      modelData = {
        name: this.name,
        sense: this.sense,
        objective: linResult.objective ?? this._objectiveExpr,
        constraints: linResult.constraints,
        variables: linResult.variables,
        logicalConstraints: [],
        boolVars: [],
      };
    } else {
      modelData = {
        name: this.name,
        sense: this.sense,
        objective: this._objectiveExpr,
        constraints: this._constraints,
        variables: this._variables,
        logicalConstraints: this._logicalConstraints,
        boolVars: this._boolVars,
      };
    }

    // Capability check: Validate if solver supports primal initial values (warm starts)
    if (
      this._variables.some((v) => v.initialValue !== undefined) &&
      activeSolver.capabilities?.supportsWarmStart !== true
    ) {
      throw new Error(
        `Solver "${activeSolver.name}" does not support primal initial values (initialValue). Please use a solver with warm-start support such as HiGHS or Pumpkin.`
      );
    }

    const effectiveOptions = this.wrapSolveOptions(activeSolver, activeOptions, startRevision, opId, true);

    let result: SolverResult;
    try {
      result = await activeSolver.solve(modelData, effectiveOptions);
    } catch (err) {
      if (this.activeOperationId === opId) {
        this.clearSolutionFields();
      }
      throw err;
    }

    this.ensureExecutionValid(startRevision, opId, "solve");

    this.runTime = result.runTime ?? 0;
    this.status = result.status;
    this.terminationStatus = result.terminationStatus ?? result.status;

    const hasPrimal = this.hasPrimalFromResult(result);

    this.hasPrimalSolution = hasPrimal;
    const isRelaxed = (activeOptions.relax ?? activeSolver.options?.relax) === true;
    const isProvablyIntObj = !isRelaxed && isProvablyIntegerExpr(this._objectiveExpr);
    const rawObjectiveValue =
      hasPrimal && typeof result.objectiveValue === "number" && Number.isFinite(result.objectiveValue)
        ? result.objectiveValue
        : null;
    this.objectiveValue =
      rawObjectiveValue !== null
        ? this.normalizeObjectiveValue(rawObjectiveValue, activeSolver, activeOptions)
        : null;

    const rawObjectiveBound =
      typeof result.objectiveBound === "number" && Number.isFinite(result.objectiveBound)
        ? result.objectiveBound
        : undefined;
    this.objectiveBound =
      isProvablyIntObj &&
      this.status === "Optimal" &&
      this.objectiveValue !== null &&
      rawObjectiveBound !== undefined &&
      Math.abs(rawObjectiveBound - this.objectiveValue) <= 1e-5
        ? this.objectiveValue
        : rawObjectiveBound;
    const resolvedRelativeGap =
      typeof result.relativeGap === "number" && Number.isFinite(result.relativeGap)
        ? result.relativeGap
        : undefined;
    const objectiveWasNormalized =
      rawObjectiveValue !== null &&
      this.objectiveValue !== null &&
      !Object.is(rawObjectiveValue, this.objectiveValue);
    const boundWasNormalized =
      rawObjectiveBound !== undefined &&
      this.objectiveBound !== undefined &&
      !Object.is(rawObjectiveBound, this.objectiveBound);
    this.absoluteGap =
      (objectiveWasNormalized || boundWasNormalized) &&
      this.objectiveValue !== null &&
      this.objectiveBound !== undefined
        ? Math.abs(this.objectiveValue - this.objectiveBound) + 0
        : typeof result.absoluteGap === "number" && Number.isFinite(result.absoluteGap)
          ? result.absoluteGap
          : this.objectiveValue !== null && this.objectiveBound !== undefined
            ? Math.abs(this.objectiveValue - this.objectiveBound)
            : undefined;
    this.relativeGap =
      (objectiveWasNormalized || boundWasNormalized) &&
      resolvedRelativeGap !== undefined &&
      this.objectiveValue !== null &&
      this.absoluteGap !== undefined
        ? this.absoluteGap === 0
          ? 0
          : Math.abs(this.objectiveValue) > 0
            ? this.absoluteGap / Math.abs(this.objectiveValue)
            : undefined
        : resolvedRelativeGap;

    const setOwnProperty = <T>(record: Record<string, T>, key: string, value: T) => {
      Object.defineProperty(record, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    };

    const valuesRecord: Record<string, number> = {};
    const dualsRecord: Record<string, number> = {};
    const reducedCostsRecord: Record<string, number> = {};
    const slacksRecord: Record<string, number> = {};

    this._values.clear();

    // Map variable solutions back to Var/BoolVar objects only when a feasible primal solution exists
    if (hasPrimal && result.values) {
      for (const [vName, primal] of Object.entries(result.values)) {
        if (typeof primal === "number" && Number.isFinite(primal)) {
          const v = this.varMapByName.get(vName);
          const bv = this.boolVarMapByName.get(vName);
          if (v) {
            const normalizedPrimal = this.normalizePrimalValue(
              v,
              primal,
              activeSolver,
              activeOptions
            );
            v.value = normalizedPrimal;
            setOwnProperty(valuesRecord, v.name, normalizedPrimal);
            this._values.set(v.name, normalizedPrimal);
          }
          if (bv) {
            bv.value = Boolean(primal);
            this._values.set(bv.name, primal);
          }
          if (!v && !bv && !linResult) {
            this._values.set(vName, primal);
          }
        } else if (typeof (primal as unknown) === "boolean") {
          const boolVal = primal as unknown as boolean;
          const bv = this.boolVarMapByName.get(vName);
          if (bv) {
            bv.value = boolVal;
            setOwnProperty(valuesRecord, bv.name, boolVal ? 1 : 0);
            this._values.set(bv.name, boolVal);
          } else {
            this._values.set(vName, boolVal);
          }
        }
      }
      if (linResult) {
        for (const bv of this._boolVars) {
          const binVar = linResult.boolVarToBinary.get(bv);
          if (binVar && result.values) {
            const raw = result.values[binVar.name];
            if (typeof raw === "number" && Number.isFinite(raw)) {
              const boolVal = Math.round(raw) === 1;
              bv.value = boolVal;
              setOwnProperty(valuesRecord, bv.name, boolVal ? 1 : 0);
              this._values.set(bv.name, boolVal);
            }
          }
        }
      }
    }

    if (hasPrimal && result.boolValues) {
      for (const [bName, bVal] of Object.entries(result.boolValues)) {
        if (typeof bVal !== "boolean") continue;
        const bv = this.boolVarMapByName.get(bName);
        if (bv) {
          bv.value = bVal;
          if (!this._values.has(bv.name)) {
            this._values.set(bv.name, bVal);
          }
        } else if (!this._values.has(bName)) {
          this._values.set(bName, bVal);
        }
      }
    }

    if (hasPrimal && result.reducedCosts) {
      for (const [vName, rc] of Object.entries(result.reducedCosts)) {
        if (typeof rc !== "number" || !Number.isFinite(rc)) continue;
        const v = this.varMapByName.get(vName);
        if (v) {
          v.reducedCost = rc;
          setOwnProperty(reducedCostsRecord, v.name, rc);
        }
      }
    }

    // Map row duals and slacks back to Constraint objects
    if (result.duals) {
      for (const [cName, dual] of Object.entries(result.duals)) {
        if (typeof dual !== "number" || !Number.isFinite(dual)) continue;
        const c = this.constrMapByName.get(cName);
        if (c) {
          c.dual = dual;
          setOwnProperty(dualsRecord, c.name, dual);
        }
      }
    }

    if (result.slacks) {
      for (const [cName, slack] of Object.entries(result.slacks)) {
        if (typeof slack !== "number" || !Number.isFinite(slack)) continue;
        const c = this.constrMapByName.get(cName);
        if (c) {
          c.slack = slack;
          setOwnProperty(slacksRecord, c.name, slack);
        }
      }
    }

    this.solution = {
      status: this.status,
      terminationStatus: this.terminationStatus,
      hasPrimalSolution: this.hasPrimalSolution,
      objectiveValue: this.objectiveValue,
      ...(this.objectiveBound !== undefined ? { objectiveBound: this.objectiveBound } : {}),
      ...(this.relativeGap !== undefined ? { relativeGap: this.relativeGap } : {}),
      ...(this.absoluteGap !== undefined ? { absoluteGap: this.absoluteGap } : {}),
      values: valuesRecord,
      duals: dualsRecord,
      reducedCosts: reducedCostsRecord,
      slacks: slacksRecord,
      runTime: this.runTime,
      raw: result.raw,
    };
    this.hasSolutionState = true;

    return this.status;
  }

  /**
   * Check satisfiability / feasibility of the model without requiring an objective function.
   *
   * Returns `CheckResult` (`{ status: "Sat" | "Unsat" | "Unknown", values, conflicts?, unsatCore?, runTime? }`).
   *
   * **Conflict diagnosis across HiGHS/GLPK, Pumpkin, and Z3**:
   * - **All solvers (`m.check()`)**: Works on linear arithmetic, CP global, and logical models (`BoolVar`,
   *   `and`, `or`, `not`, `implies`, `xor`) across HiGHS, Pumpkin, GLPK, and Z3. On HiGHS and GLPK, logical
   *   constraints are automatically linearized to 0-1 MIP (negated comparison `Constraint`s require
   *   integer-valued expressions; `Continuous` or non-integer negated constraints require `{ solver: "z3" }`
   *   or explicit `or(expr\`... >= ... + eps\`, ...)` / `m.bool()`), and conflicting constraints are diagnosed
   *   as `result.conflicts` via elastic slack relaxation (leaving `unsatCore: undefined`).
   * - **Zero-`COOP`/`COEP` `unsatCore` (Pumpkin)**: Bundled Pumpkin (`{ solver: "pumpkin" }`, available out of the box)
   *   extracts `result.conflicts` and `result.unsatCore` (as well as `m.conflicts` / `m.unsatCore`) over bounded
   *   integer and boolean models without `SharedArrayBuffer` or Cross-Origin Isolation headers in browsers.
   * - **Exact SMT `unsatCore` (Z3)**: Unsatisfiable-core extraction (`result.conflicts` and `result.unsatCore`,
   *   as well as `m.conflicts` / `m.unsatCore`) also supports `Continuous` and mixed real-integer SMT constraints
   *   when using Z3 (`{ solver: "z3" }` after `import "@ohtaman/washi/solvers/z3"`). Both Pumpkin and Z3 report
   *   a subset of registered constraint names that conflicts together with the model's fixed variable bounds/domains.
   * - Mutating the model or starting a newer `solve()` / `check()` while in flight discards the stale
   *   result and rejects the pending promise.
   *
   * @example
   * ```ts
   * import "@ohtaman/washi/solvers/z3";
   *
   * // 1. Linear feasibility check (works with default HiGHS via LP fallback)
   * const mLin = new Model("LinearCheck");
   * const x = mLin.continuous("x", { lb: 0, ub: 10 });
   * mLin.constraint(expr`${x} >= 4`, "min_x");
   * const linRes = await mLin.check(); // { status: "Sat", values: { x: ... } }
   *
   * // 2. SMT satisfiability & unsatCore diagnosis (requires Z3)
   * const mSmt = new Model("PolicyCheck", { solver: "z3" });
   * const vip = mSmt.bool("vip");
   * const discount = mSmt.integer("discount", { lb: 0, ub: 50 });
   * mSmt.constraint(vip, "is_vip");
   * mSmt.constraint(implies(vip, expr`${discount} >= 20`), "vip_min");
   * mSmt.constraint(expr`${discount} <= 10`, "cap");
   * const smtRes = await mSmt.check(); // { status: "Unsat", conflicts: [...], unsatCore: [...] }
   * ```
   */
  async check(
    solverOrOptions?: Solver | string | SolveOptions,
    options?: SolveOptions
  ): Promise<CheckResult> {
    const opId = ++this.activeOperationId;
    const startRevision = this.modelRevision;
    this.clearSolutionFields();
    this.validateIntegrityInternal();

    const { activeSolver, activeOptions } = this.resolveSolverAndOptions(solverOrOptions, options);

    // Guard against primal initial values if solver lacks warm-start support
    if (
      this._variables.some((v) => v.initialValue !== undefined) &&
      activeSolver.capabilities?.supportsWarmStart !== true
    ) {
      throw new Error(
        `Solver "${activeSolver.name}" does not support primal initial values (initialValue). Please use a solver with warm-start support such as HiGHS or Pumpkin.`
      );
    }

    const effectiveOptions = this.wrapSolveOptions(activeSolver, activeOptions, startRevision, opId, false);

    const setOwnProperty = <T>(record: Record<string, T>, key: string, value: T) => {
      Object.defineProperty(record, key, {
        value,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    };

    const checkModelData: CheckModelData = {
      name: this.name,
      variables: this._variables,
      boolVars: this._boolVars,
      constraints: this._constraints,
      logicalConstraints: this._logicalConstraints,
    };

    // 2. If solver implements native check() (e.g. Z3 or custom check-capable solver)
    if (typeof activeSolver.check === "function") {
      let checkResult: CheckResult;
      try {
        checkResult = await activeSolver.check(checkModelData, effectiveOptions);
      } catch (err) {
        if (this.activeOperationId === opId) {
          this.clearSolutionFields();
        }
        throw err;
      }

      this.ensureExecutionValid(startRevision, opId, "check");

      this.status = checkResult.status;
      this.terminationStatus = activeOptions.signal?.aborted ? "Interrupted" : checkResult.status;
      this.hasPrimalSolution = checkResult.status === "Sat";
      this.runTime = checkResult.runTime ?? 0;
      this.unsatCore =
        checkResult.unsatCore !== undefined ? Object.freeze([...checkResult.unsatCore]) : undefined;
      this.conflicts =
        checkResult.conflicts !== undefined
          ? Object.freeze([...checkResult.conflicts])
          : this.unsatCore;

      const values: Record<string, number | boolean> = {};
      if (checkResult.values && checkResult.status === "Sat") {
        for (const [name, val] of Object.entries(checkResult.values)) {
          if (typeof val === "number") {
            if (!Number.isFinite(val)) continue;
            const v = this.varMapByName.get(name);
            const bv = this.boolVarMapByName.get(name);
            if (v) {
              const normalizedVal = this.normalizePrimalValue(
                v,
                val,
                activeSolver,
                activeOptions
              );
              v.value = normalizedVal;
              this._values.set(v.name, normalizedVal);
              setOwnProperty(values, v.name, normalizedVal);
            }
            if (bv) {
              bv.value = Boolean(val);
              this._values.set(bv.name, bv.value);
              setOwnProperty(values, bv.name, bv.value);
            }
            if (!v && !bv) {
              this._values.set(name, val);
              setOwnProperty(values, name, val);
            }
          } else if (typeof val === "boolean") {
            const bv = this.boolVarMapByName.get(name);
            if (bv) {
              bv.value = val;
              this._values.set(bv.name, val);
              setOwnProperty(values, bv.name, val);
            } else {
              this._values.set(name, val);
              setOwnProperty(values, name, val);
            }
          }
        }
      }
      this.hasSolutionState = true;
      return {
        status: checkResult.status,
        values,
        unsatCore: this.unsatCore,
        conflicts: this.conflicts,
        runTime: this.runTime,
      };
    }

    // 3. Fallback for LP/MIP solvers (HiGHS, GLPK):
    // Auto-linearize logical constraints if needed, and solve an elastic feasibility problem
    // with non-negative slack variables (min sum s_i) to detect satisfiability and identify conflicts.
    const needsCheckMipLinearization =
      this._logicalConstraints.length > 0 ||
      this._boolVars.length > 0 ||
      constraintsHaveNonlinearOrNeq(this._constraints);
    const linResult = needsCheckMipLinearization
      ? linearizeModelForMip(this._variables, this._boolVars, this._constraints, this._logicalConstraints)
      : {
          variables: [...this._variables],
          constraints: [...this._constraints],
          boolVarToBinary: new Map<BoolVar, Var>(),
          constraintToOriginalName: new Map(this._constraints.map((c) => [c, c.name])),
        };

    // Construct elastic constraints with slack variables
    const elasticConstraints: Constraint[] = [];
    const slackVariables: Var[] = [];
    const slackTerms: [Var, number][] = [];
    const slackToOrigName = new Map<Var, string>();

    let slackCounter = 0;
    for (const c of linResult.constraints) {
      const origName = linResult.constraintToOriginalName.get(c) ?? c.name;
      const { lhs, sense, rhs } = c;

      if (sense === "<=") {
        // terms - s <= rhs  (s >= 0)
        const s = new Var({ name: `__slack_${++slackCounter}`, type: "Continuous", lb: 0, ub: Infinity });
        slackVariables.push(s);
        slackTerms.push([s, 1]);
        slackToOrigName.set(s, origName);
        const relaxedLhs = lhs.clone().add(new LinExpr(new Map([[s, -1]]), 0));
        elasticConstraints.push(new Constraint(relaxedLhs, "<=", rhs, `${c.name}_slack`));
      } else if (sense === ">=") {
        // terms + s >= rhs  (s >= 0)
        const s = new Var({ name: `__slack_${++slackCounter}`, type: "Continuous", lb: 0, ub: Infinity });
        slackVariables.push(s);
        slackTerms.push([s, 1]);
        slackToOrigName.set(s, origName);
        const relaxedLhs = lhs.clone().add(new LinExpr(new Map([[s, 1]]), 0));
        elasticConstraints.push(new Constraint(relaxedLhs, ">=", rhs, `${c.name}_slack`));
      } else {
        // ==  terms - s_p + s_n == rhs
        const sPos = new Var({ name: `__slack_${++slackCounter}_p`, type: "Continuous", lb: 0, ub: Infinity });
        const sNeg = new Var({ name: `__slack_${++slackCounter}_n`, type: "Continuous", lb: 0, ub: Infinity });
        slackVariables.push(sPos, sNeg);
        slackTerms.push([sPos, 1], [sNeg, 1]);
        slackToOrigName.set(sPos, origName);
        slackToOrigName.set(sNeg, origName);
        const relaxedLhs = lhs.clone().add(new LinExpr(new Map([[sPos, -1], [sNeg, 1]]), 0));
        elasticConstraints.push(new Constraint(relaxedLhs, "==", rhs, `${c.name}_slack`));
      }
    }

    const feasibilityModelData: SolveModelData = {
      name: `${this.name}_elastic_check`,
      sense: "Minimize" as const,
      objective: new LinExpr(new Map(slackTerms), 0),
      constraints: elasticConstraints,
      variables: [...linResult.variables, ...slackVariables],
    };

    let result: SolverResult;
    try {
      result = await activeSolver.solve(feasibilityModelData, effectiveOptions);
    } catch (err) {
      if (this.activeOperationId === opId) {
        this.clearSolutionFields();
      }
      throw err;
    }

    this.ensureExecutionValid(startRevision, opId, "check");

    this.runTime = result.runTime ?? 0;
    const rawStatus = result.status;
    const rawTermStatus = result.terminationStatus ?? rawStatus;
    const hasPrimal = this.hasPrimalFromResult(result);
    const objVal =
      typeof result.objectiveValue === "number" && Number.isFinite(result.objectiveValue)
        ? result.objectiveValue
        : Infinity;

    // Primal feasibility threshold for elastic check: sum(slack) <= 1e-5
    const isSat = (rawStatus === "Optimal" || rawStatus === "Feasible" || hasPrimal) && objVal <= 1e-5;
    const hasProvenPositiveLowerBound =
      typeof result.objectiveBound === "number" &&
      Number.isFinite(result.objectiveBound) &&
      result.objectiveBound > 1e-5;
    // Require mathematical proof before declaring Unsat:
    // Either elastic model is Infeasible, or optimal slack sum > 1e-5, or dual lower bound > 1e-5
    const isUnsat =
      !isSat &&
      (rawStatus === "Infeasible" ||
        (rawStatus === "Optimal" && objVal > 1e-5) ||
        hasProvenPositiveLowerBound);
    const checkStatus = isSat ? "Sat" : isUnsat ? "Unsat" : "Unknown";

    this.status = checkStatus;
    this.terminationStatus =
      activeOptions.signal?.aborted || rawTermStatus === "Interrupted"
        ? "Interrupted"
        : rawTermStatus === "Optimal" || rawTermStatus === "Feasible" || rawTermStatus === "Infeasible"
          ? checkStatus
          : rawTermStatus;
    this.hasPrimalSolution = isSat;
    this.objectiveValue = null;
    this.objectiveBound = undefined;
    this.relativeGap = undefined;
    this.absoluteGap = undefined;
    this.solution = null;
    this._values.clear();

    const values: Record<string, number | boolean> = {};
    if (isSat && result.values) {
      // 1. Map base numeric variables
      for (const v of this._variables) {
        const primal = result.values[v.name];
        if (typeof primal === "number" && Number.isFinite(primal)) {
          const normalizedPrimal = this.normalizePrimalValue(
            v,
            primal,
            activeSolver,
            activeOptions
          );
          v.value = normalizedPrimal;
          this._values.set(v.name, normalizedPrimal);
          setOwnProperty(values, v.name, normalizedPrimal);
        }
      }
      // 2. Map BoolVars back to boolean values from linearized binary vars
      for (const bv of this._boolVars) {
        const binVar = linResult.boolVarToBinary.get(bv);
        const binVal = binVar ? result.values[binVar.name] : result.values[bv.name];
        if (typeof binVal === "number" && Number.isFinite(binVal)) {
          const boolVal = Math.round(binVal) === 1;
          bv.value = boolVal;
          this._values.set(bv.name, boolVal);
          setOwnProperty(values, bv.name, boolVal);
        }
      }
    }

    // Identify conflicting constraint names when Unsat
    const conflictingSet = new Set<string>();
    if (isUnsat && result.values) {
      for (const [slackVar, origName] of slackToOrigName.entries()) {
        const sVal = result.values[slackVar.name];
        if (typeof sVal === "number" && sVal > 1e-5) {
          conflictingSet.add(origName);
        }
      }
    }

    this.conflicts = isUnsat ? Object.freeze(Array.from(conflictingSet)) : undefined;
    this.unsatCore = undefined; // SMT Unsat Core is undefined for MIP elastic check
    this.hasSolutionState = true;

    return {
      status: checkStatus,
      values,
      conflicts: this.conflicts,
      unsatCore: this.unsatCore,
      runTime: this.runTime,
    };
  }

  /**
   * Independently evaluate and verify variable finiteness, variable bounds (`lb`/`ub`),
   * integer/binary/boolean domains, linear constraint residuals, and logical (SMT/propositional)
   * constraints against the model's current solved values (or an explicit `options.values` map).
   *
   * Returns a `VerificationReport` (`{ valid, complete, maxViolation, violations, violationsByName, uncheckedConstraints, missingVariables, summary }`).
   *
   * **Verification notes**:
   * - Runs purely in JavaScript/TypeScript without requiring any WASM solver runtime.
   * - Verifies primal feasibility of variables and constraints; does not recompute or compare `m.objectiveValue`.
   *
   * @example
   * ```ts
   * const m = new Model("VerifyExample");
   * const x = m.integer("x", { lb: 0, ub: 10 });
   * m.objective(maximize(expr`3 * ${x}`));
   * m.constraint(expr`${x} <= 7`, "cap");
   *
   * await m.solve();
   * const report = m.verify();
   * const isFeasible = report.valid && report.maxViolation <= 1e-6;
   * ```
   */
  verify(options: VerifyOptions = {}): VerificationReport {
    return verifyModel(this, options);
  }

  /**
   * Register a linking constraint (row) that connects this subproblem model's variables
   * with decision variables in the master problem for Benders decomposition.
   *
   * @param constraint The linear constraint connecting subproblem variables with master variables
   * @returns The registered linking constraint
   *
   * @example
   * ```ts
   * const master = new Model("Master");
   * const y = master.binary("y");
   *
   * const sub = new Model("Subproblem");
   * const x = sub.continuous("x", { lb: 0 });
   * sub.link(expr`${x} <= 50 * ${y}`);
   * ```
   */
  link(constraint: Constraint | ParsedExpr): Constraint {
    if (
      constraint instanceof QuadExpr ||
      (typeof constraint === "object" && constraint !== null && "quadTerms" in constraint)
    ) {
      throw new Error(
        "Linking constraint cannot be a quadratic expression."
      );
    }
    if (
      !(constraint instanceof Constraint) &&
      (typeof constraint !== "object" ||
        constraint === null ||
        !("sense" in constraint) ||
        !("lhs" in constraint) ||
        !("rhs" in constraint))
    ) {
      throw new Error(
        "Linking constraint must contain a comparison operator (<=, >=, ==). Use expr`... <= ...` or .le(), .ge(), .eq()."
      );
    }
    if (!this._linkingConstraints) {
      this._linkingConstraints = [];
    }
    const registered = constraint as Constraint;
    this._linkingConstraints.push(registered);
    return registered;
  }

  /**
   * Linking constraints registered on this model for Benders decomposition.
   */
  get linkingConstraints(): ReadonlyArray<Constraint> {
    return this._linkingConstraints ?? [];
  }

  /**
   * Solve this model as a Master Problem using Benders Decomposition.
   *
   * Partitions the problem into a master problem (this model) and a subproblem.
   * On each iteration, the subproblem is evaluated: either automatically (generating Benders cuts
   * from a returned subproblem model and its linking constraints) or manually via a cut callback.
   *
   * @param options Benders options including subproblem callback
   * @returns BendersResult containing status, objective, bounds, gap, iterations, cuts, and decision values
   *
   * @example
   * ```ts
   * const master = new Model("FacilityMaster");
   * const y = master.binary("open");
   * master.constraint(expr`${y} >= 1`);
   * master.objective(minimize(expr`100 * ${y}`));
   *
   * const result = await master.solveBenders({
   *   subproblem: () => {
   *     const sub = new Model("Transport");
   *     const x = sub.continuous("x", { lb: 0 });
   *     sub.objective(minimize(expr`2 * ${x}`));
   *     sub.constraint(expr`${x} >= 30`, "demand");
   *     sub.link(expr`${x} <= 50 * ${y}`);
   *     return sub;
   *   },
   * });
   * ```
   */
  async solveBenders(
    options: Omit<BendersOptions, "master">
  ): Promise<BendersResult> {
    const result = await solveBenders({ master: this, ...options });
    this.decomposition = result;
    return result;
  }

  /**
   * Solve this model as a Restricted Master Problem using Column Generation (Dantzig-Wolfe decomposition).
   *
   * Solves the continuous LP relaxation to obtain dual shadow prices, evaluates the pricing subproblem
   * to dynamically generate columns with negative reduced costs, and optionally finalizes as a MIP.
   *
   * @param options Column generation options including custom pricing callback
   * @returns ColumnGenerationResult containing status, objective, iterations, columns, and values
   *
   * @example
   * ```ts
   * const master = new Model("CuttingStock");
   * master.objective(minimize(0));
   * const demand = master.constraint(expr`0 >= 10`, "demand");
   * master.column({ cost: 1, type: "Integer", coefficients: { demand: 2 } });
   *
   * const result = await master.solveColumnGeneration({
   *   finalizeAsMIP: true,
   *   pricing: async () => {
   *     const sub = new Model("Pricing");
   *     const a = sub.integer("a", { lb: 0, ub: 5 });
   *     sub.objective(maximize(expr`${(demand.dual ?? 0)} * ${a}`));
   *     sub.constraint(expr`${a} <= 5`);
   *     await sub.solve();
   *     return {
   *       cost: 1,
   *       type: "Integer",
   *       coefficients: { demand: a.value ?? 0 },
   *     };
   *   },
   * });
   * ```
   */
  async solveColumnGeneration<TColumnMeta = unknown>(
    options: Omit<ColumnGenerationOptions<TColumnMeta>, "master">
  ): Promise<ColumnGenerationResult<TColumnMeta>> {
    const result = await solveColumnGeneration({ master: this, ...options });
    this.decomposition = result;
    return result;
  }
}
