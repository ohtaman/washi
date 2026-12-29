# AI Coding Agent Quick-Reference Guide

> **Scope Note**: This document is the **modeling quick reference** for AI coding agents and developers building optimization or satisfiability models with `@ohtaman/washi`.
>
> - **Portable Agent Skill**: Install the WaSHI Agent Skill ([`skills/washi/SKILL.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/SKILL.md), also shipped at `node_modules/@ohtaman/washi/skills/washi/SKILL.md`) for an end-to-end modeling, verification, and conflict-diagnosis workflow:
>   ```bash
>   # Install directly via the skills CLI (skills.sh / vercel-labs/skills)
>   npx skills add ohtaman/washi
>
>   # Or copy the packaged skill into your project's agent skills directory
>   mkdir -p .agents/skills/washi
>   cp node_modules/@ohtaman/washi/skills/washi/SKILL.md .agents/skills/washi/SKILL.md
>   ```
> - **Repository Development & Code Review Guidelines**: See [`AGENTS.md`](https://github.com/ohtaman/washi/blob/main/AGENTS.md) in the repository root.

---

## 1. Package Imports & Deployment

### Node.js, Bun, & Bundlers (Vite, Webpack, Next.js)

```ts
import {
  Model,
  expr,
  sum,
  dot,
  abs,
  max,
  min,
  at,
  distinct,
  disjoint,
  cumulative,
  allowed,
  maximize,
  minimize,
  and,
  or,
  not,
  implies,
  xor,
} from "@ohtaman/washi";

// Bundled solvers: HiGHS (default) and Pumpkin (`{ solver: "pumpkin" }`) work out of the box with zero extra imports.
// Import solver subpaths only when configuring engine-specific classes or custom WASM URLs:
// import { HighsSolver, setHighsWasmUrl } from "@ohtaman/washi/solvers/highs";
// import { PumpkinSolver, setPumpkinWasmUrl } from "@ohtaman/washi/solvers/pumpkin";

// Optional solver plugins (require installing peer dependencies first):
// npm install z3-solver
import "@ohtaman/washi/solvers/z3";
// npm install glpk.js
import "@ohtaman/washi/solvers/glpk";
```

### Browser ESM & Classic Script Tags

Classic `<script>` tags load immediately invoked function expression (`IIFE`) bundles that attach a global namespace to `window` (optional `glpk.js` and `z3-solver` peer plugins use ESM with an Import Map or bundler rather than IIFE binaries). Assuming `dist/` is hosted at `./washi/`:

| Solver | Browser ESM (`<script type="module">`) | Classic `<script>` IIFE |
| --- | --- | --- |
| **Core (HiGHS & Pumpkin)** | `import { Model, expr, maximize } from "./washi/washi.js";` | `<script src="./washi/washi.min.js"></script>` (global `Washi`) |
| **HiGHS** *(subpath API)* | `import { HighsSolver, setHighsWasmUrl } from "./washi/solvers/highs.js";` | Bundled in `washi.min.js` (pass `{ wasmUrl }` per call) |
| **HiGHS Inline WASM** *(no `fetch`)* | `import "./washi/solvers/highs-inline.js";` | `<script src="./washi/solvers/highs-inline.js"></script>` (`@ohtaman/washi/solvers/highs-inline`) |
| **Pumpkin** *(subpath API)* | `import { PumpkinSolver, setPumpkinWasmUrl } from "./washi/solvers/pumpkin.js";` | Bundled in `washi.min.js` (pass `{ wasmUrl }` per call) |
| **Pumpkin Inline WASM** *(no `fetch`)* | `import "./washi/solvers/pumpkin-inline.js";` | `<script src="./washi/solvers/pumpkin-inline.js"></script>` (`@ohtaman/washi/solvers/pumpkin-inline`) |
| **GLPK** *(optional peer)* | `import "./washi/solvers/glpk.js";` *(with Import Map for `"glpk.js"`)* | — *(use ESM + Import Map or a bundler)* |
| **Z3** *(optional peer)* | `import { registerZ3Solver } from "./washi/solvers/z3.js";` *(with Import Map for `"z3-solver"` + `{ z3JsUrl, z3WasmUrl }`)* | — *(use ESM + Import Map or a bundler)* |

### WebAssembly Asset & Runtime Rules

#### Bundled WASM & Custom Asset URLs

- **Automatic resolution**: In Node.js and bundler builds, WaSHI resolves bundled HiGHS and Pumpkin `.wasm` assets under `solvers/` relative to the module with no CDN fallback. Optional `glpk.js` and `z3-solver` (`z3-built.{js,wasm}`) are not bundled in `@ohtaman/washi`.
- **Browser self-hosting**: Deploy `dist/` intact (entry scripts, `core-*.js` chunks, and `solvers/` runtime/worker/HiGHS+Pumpkin WASM assets). Requests that hit missing URLs or HTML SPA fallbacks fail immediately and report the attempted URL.
- **Cross-origin ESM vs IIFE**: Cross-origin CDN ESM (`dist/washi.js`) works on callers' threads with default `useWorker: false`, whereas browsers block cross-origin `new Worker(url)` for ESM Workers; use classic `dist/washi.min.js` (or self-host `dist/` same-origin) if you need `{ useWorker: true }`.
- **Custom browser URLs & Z3 registration**: Call `setHighsWasmUrl(url)` (from `@ohtaman/washi/solvers/highs`) or `setPumpkinWasmUrl(url)` (from `@ohtaman/washi/solvers/pumpkin`), or pass `{ wasmUrl }` to `m.solve()` / `m.check()`. This override is ignored for HiGHS in Node.js, while Pumpkin accepts `file://` URLs in Node.js. For browser **Z3**, configure `registerZ3Solver({ z3JsUrl, z3WasmUrl })` (from `@ohtaman/washi/solvers/z3`, using e.g. `new URL("z3-solver/build/z3-built.*", import.meta.url).href` in Vite/webpack or CDN URLs) or pass `{ z3JsUrl, z3WasmUrl }` per call.

#### Fetch-Free Loading in CSP-Restricted Pages (Inline WASM)

- **When `fetch()` is blocked (`connect-src 'none'`)**: Hosted AI sandboxes—including **Claude.ai Artifacts** (edit and published links), **ChatGPT inline visualizations**, and **Codex inline visualizations**—allow CDN scripts (`script-src`) while blocking `fetch()` via `connect-src`. Load the self-registering inline WASM packs (`solvers/highs-inline.js` / `@ohtaman/washi/solvers/highs-inline` and `solvers/pumpkin-inline.js` / `@ohtaman/washi/solvers/pumpkin-inline`) **before** your first `solve()`, `check()`, or `warmup*()` call—zero base64 or binary-setter boilerplate is required.
- **Dual ESM & Classic `<script>` support (prefer ESM)**: Each `*-inline.js` file has no `import`/`export` statements, so the exact same file works via ESM `import` and classic `<script src="...">`, and default loaders (`washi.js`, `washi.node.js`, `washi.min.js`) never reference it. Prefer **ESM (`<script type="module">`)** in dynamically injected sandboxes (such as ChatGPT inline visualizations), where classic `<script src>` tags can race with inline scripts on cold loads.
- **Initialization semantics**: Load the inline pack **before** the first solver initialization (`solve()`, `check()`, or `warmup*()`). Before first initialization, load order between core (`washi.js` / `washi.min.js`) and `*-inline.js` does not matter. Once a solver's default WASM source is selected on first initialization, WaSHI latches it and does not switch on late pack loads (keeping main-thread and Worker behavior consistent). Explicit `set*WasmUrl()` / `{ wasmUrl }` still override the embedded pack when provided.
- **Sandbox notes (`timeLimit`, Workers, & CSP)**: Set a `timeLimit` on main-thread UI solves so long runs do not freeze rendering; if opting into `{ useWorker: true }` on same-origin `http(s):` apps (or via classic `washi.min.js`), `*-inline.js` also transfers embedded bytes via `postMessage` without calling `fetch()`. Embedded previews whose CSP omits `'wasm-unsafe-eval'` (such as Antigravity's HTML artifact preview) cannot compile WebAssembly; open exported HTML in Chrome/Safari or via a local server.

```html
<!-- Recommended: ESM (<script type="module">) -->
<!-- Works across Claude Artifacts, ChatGPT/Codex inline visualizations, Gemini Canvas, Google Sites & file:// -->
<script type="module">
  import { Model, expr, maximize } from "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.js";
  import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/highs-inline.js";
  // import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/pumpkin-inline.js";

  const m = new Model("CspFreeEsm");
  const x = m.integer("x", { lb: 0 });
  m.objective(maximize(x));
  m.constraint(expr`${x} <= 10`, "cap");
  await m.solve({ timeLimit: 5 }); // Default calling thread works cross-origin; use same-origin ESM or washi.min.js for { useWorker: true }
</script>

<!-- Classic <script> fallback (prefer ESM above in dynamically injected sandboxes) -->
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/highs-inline.js"></script>
<script>
  (async () => {
    const { Model, expr, maximize } = Washi;
    const m = new Model("CspFreeClassic");
    const x = m.integer("x", { lb: 0 });
    m.objective(maximize(x));
    m.constraint(expr`${x} <= 10`, "cap");
    await m.solve({ timeLimit: 5 });
  })();
</script>
```

> **Single-file offline HTML (`file://` with npm packages)**: Use the CDN `*-inline.js` packs above for zero-build hosted CSP sandboxes (`connect-src 'none'`). When building a zero-network, double-clickable offline `file://` HTML app that bundles `@ohtaman/washi` (HiGHS / Pumpkin) together with third-party npm packages (React, KaTeX, Chart.js, Tailwind) via Vite + `vite-plugin-singlefile` and gzipped WASM, follow [`skills/washi/references/single-html.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/references/single-html.md) (included inside the unified `washi` skill at `node_modules/@ohtaman/washi/skills/washi/references/single-html.md`).

#### Browser Security & Cross-Origin Isolation

- **HiGHS, Pumpkin, and GLPK**: Run in standard browser contexts without `SharedArrayBuffer` or isolation headers.
- **Z3 browser preconditions**: Z3 uses `SharedArrayBuffer` multithreading, so browsers require a Secure Context (`window.isSecureContext === true`, HTTPS or `localhost`) and `window.crossOriginIsolated === true`.
- **Required Z3 headers**: Serve the document with `Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp` (`COOP`/`COEP`). Cross-origin script and WASM assets also require `Cross-Origin-Resource-Policy: cross-origin` (`CORP`) or valid CORS headers (`Access-Control-Allow-Origin`), depending on the request mode.
- **Fail-fast check & no auto-injected Service Worker**: Importing `@ohtaman/washi` never injects a Service Worker. `m.solve()` and `m.check()` with Z3 reject immediately if a secure context or Cross-Origin Isolation is missing.

#### Web Workers & Cancellation (`AbortSignal`)

- **Default Execution (`useWorker: false`)**: HiGHS and Pumpkin run on the calling thread by default in both browsers and Node.js, so `file://`, CSP-restricted environments (`worker-src 'none'`), and sandboxed iframes work without configuration. Pass `{ useWorker: true }` in browser environments to offload interactive UIs or long-running solves to a Web Worker (throws if browser Web Workers are unavailable).
- **Worker cancellation**: Pre-solve cancellation (`signal.aborted`) works on all solvers, and `{ signal }` with `{ useWorker: true }` terminates in-flight HiGHS and Pumpkin Workers immediately.
- **Main-thread & Node.js cancellation**: On the default calling thread (`useWorker: false`), HiGHS checks `signal` during `onProgress` callbacks, Pumpkin polls `signal` at search checkpoints, and GLPK/Z3 only check `signal` before starting.

#### Solver Capabilities, Options, & Validation Errors

| Solver | Problem Classes | Accepted Options | Throws On |
| --- | --- | --- | --- |
| **HiGHS** *(default)* | Linear (`LP`), mixed-integer (`MIP`), and convex quadratic (`QP`) | `timeLimit`, `presolve`, `relativeGap`, `absoluteGap`, `outputFlag`, `relax`, `useWorker`, `wasmUrl`, `signal`, `onProgress` | `threads`, `verbose` (use `outputFlag`), unknown keys, MIQP (quadratic objective with integer/binary/boolean variables) |
| **Pumpkin** | Constraint Programming (`CP`), bounded discrete `unsatCore` | `timeLimit`, `useWorker`, `wasmUrl`, `signal`, `onProgress` | `relax: true`, `presolve`, `relativeGap`, `absoluteGap`, `threads`, `verbose`, `outputFlag`, unknown keys, `Continuous` variables, unbounded variables or bounds outside `[-(2^30 - 1), 2^30 - 1]`, fractional coefficients/RHS, `QuadExpr` |
| **Z3** | Satisfiability Modulo Theories (`SMT`), continuous/discrete `unsatCore` | `signal`, `onProgress`, `z3JsUrl`, `z3WasmUrl` | `relax: true`, `useWorker: true`, `timeLimit`, `presolve`, `relativeGap`, `absoluteGap`, `threads`, `verbose`, `outputFlag`, unknown keys, `QuadExpr`, variable `initialValue` |
| **GLPK** | `LP`, `MIP` | `timeLimit`, `presolve`, `relativeGap`, `verbose`, `relax`, `signal`, `onProgress` | `useWorker: true`, `absoluteGap`, `threads`, `outputFlag` (use `verbose`), unknown keys, `QuadExpr`, variable `initialValue` |

Warm-start hints live on variables (`initialValue`), not `solve()`/`check()` options; see Step 1 below for solver support.

---

## 2. Canonical Modeling Workflow

Formulating and solving a model consists of four distinct steps:

### Step 1: Create Model & Decision Variables

```ts
const m = new Model("ExampleModel");

// Scalar variables
const x = m.continuous("x", { lb: 0, ub: 100 });
const y = m.continuous("y", { lb: 0, ub: 100 });
const n = m.integer("n", { lb: 0, ub: 10 });
const b = m.binary("b");
const flag = m.bool("flag"); // Propositional boolean (auto 0-1 MIP on HiGHS/GLPK, native CP/SMT on Pumpkin/Z3)

// Indexed variable containers:
// - Numeric dimension -> Array
// - Key-array dimension -> Record
const vec = m.continuous(4, { lb: 0, prefix: "v" }); // Var[] (length 4)
const grid = m.binary(2, 3, { prefix: "g" }); // Var[][] (2x3)
const byItem = m.integer(["desk", "chair"] as const, { lb: 0 }); // Record<"desk" | "chair", Var>
const mixed = m.binary(["A", "B"] as const, 3); // Record<"A" | "B", Var[]>
```

- **Primal hints**: Numeric variable constructors and `v.initialValue` accept a finite starting value, validated against `[lb, ub]` and checked for integrality (tolerance `1e-6`), and kept distinct from the solved `v.value`.
- **Hint semantics**: Complete or partial warm starts do not fix variables, add hard constraints, or guarantee solver acceptance or speedup.
- **Warm-start support**: Supported by HiGHS and Pumpkin (`supportsWarmStart: true`). GLPK and Z3 throw if any variable has `initialValue` set.

### Step 2: Build Expressions (`expr`, `sum`, `dot`, `max`, `min`, `abs`, `at`)

#### Unified `expr` Template Tag

| Form | Examples | Notes |
| --- | --- | --- |
| Linear (`LinExpr`) | `` expr`30 * ${x} + 50 * ${n} - 10` ``, `` expr`dot(${profit}, ${byItem}) - 20 * ${b}` `` | Also supports `` expr`sum((${price} - ${cost}) * ${byItem})` ``. |
| Piecewise & element | `` expr`max(${vec}) + sum(abs(${vec} - ${target}))` ``, `` expr`at(${costs}, ${idx})` `` | `at()` enforces `0 <= idx < costs.length` on 0-based integer `idx`. Convex uses (e.g., minimizing `max`/`abs`) stay pure LP on HiGHS/GLPK; non-convex contexts require finite bounds. |
| Quadratic (`QuadExpr`) | `` expr`${x}^2 + 2 * ${x} * ${y} + ${y}^2` ``, `` expr`sum((${vec} - ${target})^2)` `` | Supported on HiGHS for convex QP objectives over continuous variables (`m.continuous`); MIQP and quadratic constraints are rejected, and other solvers reject `QuadExpr`. |
| Constraint (`Constraint`) | `` expr`${x} + 2 * ${n} <= 40` ``, `` expr`sum(${byItem}) <= 100` `` | Supports `<=`, `>=`, `==`, `=`, plus integer-only `<`, `>`, `!=`. |

#### Aggregations & Fluent Methods

- **`sum(containerOrItems, mapper?)`**: Sums a 1D/2D `Array`, `Iterable`, or plain object (`Record`) of variables, expressions, or numbers, optionally transforming each item with `mapper`. Inside `` expr`sum(...)` ``, element-wise `+`, `-`, `*`, `/`, `^2`, and `abs(...)` also work.
- **`dot(a, b)`**: Computes the inner product of matching 1D arrays, 2D arrays (Frobenius inner product $\sum_{i,j} A_{i,j} B_{i,j}$), plain objects, or mixed `Array`/`Record` containers.
- **Fluent arithmetic & comparisons**: `.add()`, `.sub()`, `.mul()`, `.div(scalar)`, `.neg()`, plus `.le()`, `.ge()`, `.eq()`, and integer-only `.lt()`, `.gt()`, `.ne()` (all taking `(rhs, name?)`; continuous/fractional operands throw on strict/not-equal comparisons).

#### CP Global Constraints & Boolean Logic

| Helper | Purpose | Solver Lowering |
| --- | --- | --- |
| `distinct(...args)` | All variables take pairwise distinct values | Native on Pumpkin and Z3; pairwise `!=` on HiGHS/GLPK. |
| `disjoint(tasks)` | Non-overlapping intervals (`{ start, duration }`) | Native scheduling propagator on Pumpkin; linearized on MIP solvers. |
| `cumulative(tasks, capacity)` | Shared resource capacity (`{ start, duration, demand }`) | Native propagator on Pumpkin; MIP time-indexed encoding enforces a horizon memory guard. |
| `allowed(vars, tuples)` | Restrict variable tuples to an allowed table | Native table propagator on Pumpkin; linearized on MIP solvers. |
| `and`, `or`, `not`, `implies`, `xor` | Composable boolean logic (standalone or fluent) | Native on Pumpkin and Z3; linearized to 0-1 MIP on HiGHS/GLPK (negated continuous constraints throw on MIP—use `{ solver: "z3" }` or reformulate with boolean variables). |

### Step 3: Register Objective & Constraints on the Model

Constructing an expression or constraint via `expr` or `.le()` does **not** attach it to the model until you call `m.constraint(...)` or `m.objective(...)`. In `m.indicator()`, omitting `options.M` derives tight Big-M bounds for MIP solvers while keeping native indicator lowering on Pumpkin and Z3:

```ts
// Set objective using maximize() or minimize()
m.objective(maximize(expr`30 * ${x} + 50 * ${n}`));

// Register constraints on the model (returns the registered Constraint / BoolExpr or array)
const limit = m.constraint(expr`${x} + 2 * ${n} <= 40`, "resource_limit");

// Indicator constraint (b === 1 => x <= 50; Big-M on MIP, native on Pumpkin/Z3)
m.indicator(b, expr`${x} <= 50`, { activeValue: 1, name: "cap_when_b" });
```

### Step 4: Execute (`solve` or `check`) & Verify (`verify`)

#### Optimization (`await m.solve(options?)`)

- **Return value**: Returns `SolverStatus` (`"Optimal"`, `"Feasible"`, `"Infeasible"`, `"Unbounded"`, `"TimeLimit"`, `"IterationLimit"`, `"Error"`, `"Unknown"`, `"NotSolved"`, `"Sat"`, or `"Unsat"`).
- **Status semantics**: Optimization solvers return `"Feasible"` when a limit or abort terminates the solve with a valid primal incumbent. `"Sat"` and `"Unsat"` apply to satisfiability or custom solver adapters.
- **Reading results**: Check `m.hasPrimalSolution`, then read `x.value`, `` expr`...`.value ``, `m.objectiveValue`, `constr.dual`, `constr.slack`, and `x.reducedCost`. `m.values` (like `m.variables` and `m.constraints`) is a `ReadonlyMap<string, number | boolean>` (use `.get(name)`), unlike `CheckResult.values` and `m.solution.values` (`Record`).
- **Independent verification**: `m.verify()` checks primal feasibility—finiteness, bounds, integrality, and constraints—returning `VerificationReport` (`{ valid, complete, maxViolation, violations }`) without recomputing `m.objectiveValue`. On decomposed models, `master.verify()` checks only the master model's constraints and integrality, so end-to-end invariants outside the master (such as TSP single-tour connectivity or full subproblem demand satisfaction) still require domain assertions.

#### Satisfiability & Conflict Diagnosis (`await m.check(options?)`)

- **Return value**: Returns `CheckResult` (`{ status: "Sat" | "Unsat" | "Unknown", values: Record<string, number | boolean>, conflicts?: readonly string[], unsatCore?: readonly string[], runTime?: number }`).
- **HiGHS & GLPK**: Diagnose linear and logical conflicts in `conflicts` via slack relaxation, leaving `unsatCore` as `undefined`.
- **Pumpkin & Z3**: Extract an exact unsatisfiable core into both `unsatCore` and `conflicts`. Use Pumpkin for bounded integer/boolean models and Z3 when continuous or fractional constraints are present.
- **Bounds caveat**: Variable bounds `lb`/`ub` and binary domains are asserted directly, so `unsatCore` reports constraint names that conflict *together with those variable bounds* (not guaranteed minimal).

#### Concurrent Mutation Rule

- Mutating variables, constraints, or the objective while an `m.solve()` or `m.check()` call is pending invalidates the in-flight run and rejects the stale promise.

### Decomposition APIs (Column Generation & Benders)

For full examples, see [`docs/guide/decomposition.md`](https://github.com/ohtaman/washi/blob/main/docs/guide/decomposition.md). `master.solveColumnGeneration(...)`, `m.relax()`, and `master.solveBenders(...)` auto-cut `sub.link(...)` mode require an LP-dual solver (**HiGHS** or **GLPK**; `Pumpkin` and `Z3` do not support LP duals or `relax: true`); manual `BendersCut` mode only calls `master.solve()`. Both helpers are also exported standalone.

- **Column Generation**: `await master.solveColumnGeneration({ pricing, finalizeAsMIP?, autoPhaseI?, artificialPenalty?, reducedCostTolerance?, maxIterations?, solver?, solverOptions?, onIteration? })`
  - `pricing` receives `{ duals, getDual, iteration, master, masterSolution, reducedCostTolerance }` and returns `ColumnProposal | ColumnProposal[] | null`.
  - Reduced cost (`cost - sum(pi_i * a_i)`) is computed and filtered automatically when `proposal.reducedCost` is omitted; `proposal.type` defaults to `"Continuous"`.
  - Automatic Phase-I (`autoPhaseI: true`, default) injects temporary penalized artificial slacks when the initial RMP is empty or infeasible and removes them before finalizing (reporting `"Infeasible"` honestly if any artificial remains positive); `finalizeAsMIP: true` (default) runs a root-node Price-and-Branch heuristic rather than exact Branch-and-Price.
- **Benders Decomposition**: `await master.solveBenders({ subproblem, theta?, gapTolerance?, maxIterations?, solver?, solverOptions?, onIteration? })`
  - `subproblem` receives `{ iteration, masterValues, getMasterValue, masterObjective, masterDirectObjective, lowerBound, upperBound, master }` and returns either a continuous LP `Model` using `sub.link(constraint)` (automatically generating both optimality cuts and Phase-I feasibility cuts when infeasible) or manual `BendersCut | BendersCut[] | null` (`{ kind: "optimality" | "feasibility", constraint, name?, stage2Objective?, totalObjective?, subproblemObjective? }`).
  - Auto-`theta` assumes a `Minimize` master with `lb: 0`; for `Maximize` or negative subproblem costs, declare `theta` on `master`, include it in `master.objective(...)`, and pass `{ theta }` (master and subproblem must share the same objective sense).
  - For manual optimality cuts, prefer `stage2Objective` (Stage-2 cost alone; `solveBenders()` adds `masterDirectObjective` automatically) or `totalObjective` (combined Stage-1 excluding `theta` + Stage-2); legacy `subproblemObjective` remains an alias for `totalObjective`.
- **Low-level primitives**: `await m.relax()` (LP relaxation for duals), `c.dual` / `m.solution?.duals[name]`, `m.column({ cost, coefficients, type?, lb?, ub?, name? })`, and `c.addTerm(v, coeff)` / `c.setTerm(v, coeff)`.

---

## 3. Executable Examples

### Example A: Mixed-Integer Linear Programming (MIP) with Indexed Containers & Solution Verification

```ts
import { Model, expr, dot, sum, maximize } from "@ohtaman/washi";

export async function runMipExample() {
  const m = new Model("ProductionMIP");
  const products = ["desk", "chair"] as const;
  const profit = { desk: 30, chair: 50 };
  const woodPerUnit = { desk: 1, chair: 2 };
  const laborPerUnit = { desk: 2, chair: 1 };

  const qty = m.integer(products, { lb: 0, ub: 100 });
  const setup = m.binary("setup");

  m.objective(maximize(expr`dot(${profit}, ${qty}) - 20 * ${setup}`));
  m.constraint(expr`dot(${woodPerUnit}, ${qty}) <= 40`, "wood_cap");
  m.constraint(expr`dot(${laborPerUnit}, ${qty}) <= 50`, "labor_cap");
  m.indicator(setup, expr`sum(${qty}) <= 0`, {
    activeValue: 0,
    name: "require_setup",
  });

  const status = await m.solve();
  const report = m.hasPrimalSolution ? m.verify() : null;
  const values = m.hasPrimalSolution
    ? { desk: qty.desk.value, chair: qty.chair.value }
    : null;

  return {
    status,
    objectiveValue: m.objectiveValue,
    values,
    setup: m.hasPrimalSolution ? setup.value : null,
    valid: report?.valid ?? false,
    maxViolation: report?.maxViolation ?? null,
  };
}
```

### Example B: Convex Quadratic Programming (QP)

Products of two variables (`${x} * ${y}`) and squares (`${x}^2`) are supported in `expr` for quadratic objectives:

```ts
import { Model, expr, minimize } from "@ohtaman/washi";

export async function runQpExample() {
  const m = new Model("PortfolioQP");
  const x = m.continuous("x", { lb: 0 });
  const y = m.continuous("y", { lb: 0 });

  // Minimize x^2 + y^2 subject to x + y >= 4
  m.objective(minimize(expr`${x}^2 + ${y}^2`));
  m.constraint(expr`${x} + ${y} >= 4`, "budget");

  const status = await m.solve();
  const report = m.hasPrimalSolution ? m.verify() : null;

  return {
    status,
    objectiveValue: m.objectiveValue,
    x: m.hasPrimalSolution ? x.value : null,
    y: m.hasPrimalSolution ? y.value : null,
    valid: report?.valid ?? false,
  };
}
```

### Example C: Z3 Feasibility Check & Unsat Core Diagnosis

```ts
import { Model, expr, implies } from "@ohtaman/washi";
import "@ohtaman/washi/solvers/z3";

export async function runZ3Example() {
  const m = new Model("PolicyCheck", { solver: "z3" });
  const vip = m.bool("vip");
  const discount = m.integer("discount", { lb: 0, ub: 50 });

  m.constraint(vip, "customer_is_vip");
  m.constraint(implies(vip, expr`${discount} >= 20`), "vip_min_discount");
  m.constraint(expr`${discount} <= 10`, "campaign_cap");

  const unsatResult = await m.check();
  return {
    status: unsatResult.status,
    conflicts: unsatResult.conflicts,
    unsatCore: unsatResult.unsatCore,
  };
}
```

### Example D: Pumpkin CP Scheduling & Discrete Unsat Core

```ts
import { Model, expr, disjoint, distinct, implies, minimize } from "@ohtaman/washi";

export async function runPumpkinExample() {
  // Part 1: Bounded-integer CP scheduling with native global propagators
  const cpModel = new Model("WorkshopSchedule", { solver: "pumpkin" });
  const start = cpModel.integer(["cut", "weld", "paint"] as const, { lb: 0, ub: 20, prefix: "start" });
  const bench = cpModel.integer(["cut", "weld", "paint"] as const, { lb: 1, ub: 3, prefix: "bench" });

  cpModel.constraint(
    disjoint([
      { start: start.cut, duration: 4 },
      { start: start.weld, duration: 3 },
      { start: start.paint, duration: 2 },
    ]),
    "single_line"
  );
  cpModel.constraint(expr`${start.cut} + 4 <= ${start.weld}`, "cut_before_weld");
  cpModel.constraint(expr`${start.weld} + 3 <= ${start.paint}`, "weld_before_paint");
  cpModel.constraint(distinct(bench), "unique_benches");
  cpModel.objective(minimize(expr`${start.paint} + 2`));

  const status = await cpModel.solve();
  const report = cpModel.hasPrimalSolution ? cpModel.verify() : null;
  const starts = cpModel.hasPrimalSolution
    ? { cut: start.cut.value, weld: start.weld.value, paint: start.paint.value }
    : null;
  const benches = cpModel.hasPrimalSolution
    ? { cut: bench.cut.value, weld: bench.weld.value, paint: bench.paint.value }
    : null;

  // Part 2: Discrete unsatCore diagnosis on bounded integers & booleans
  const unsatModel = new Model("DiscreteConflict", { solver: "pumpkin" });
  const vip = unsatModel.bool("vip");
  const discount = unsatModel.integer("discount", { lb: 0, ub: 50 });

  unsatModel.constraint(vip, "customer_is_vip");
  unsatModel.constraint(implies(vip, expr`${discount} >= 20`), "vip_min_discount");
  unsatModel.constraint(expr`${discount} <= 10`, "campaign_cap");

  const unsatResult = await unsatModel.check();
  return {
    status,
    makespan: cpModel.objectiveValue,
    starts,
    benches,
    valid: report?.valid ?? false,
    unsatStatus: unsatResult.status,
    conflicts: unsatResult.conflicts,
    unsatCore: unsatResult.unsatCore,
  };
}
```

---

## 4. Negative Examples & Common Pitfalls

Avoid these invalid patterns and retired aliases:

```ts
import { Model, expr, maximize } from "@ohtaman/washi";

export function verifyNegativePatterns() {
  const m = new Model("NegativeExamples");
  const x = m.continuous("x", { lb: 0 });
  const y = m.continuous("y", { lb: 0 });

  // 1. DO NOT pass a Constraint to m.objective() or arithmetic methods:
  // WRONG: m.objective(maximize(expr`${x} <= 10` as any)); -> throws Error
  // WRONG: expr`${x} + 1`.add(expr`${y} <= 5` as any); -> throws Error

  // 2. DO NOT pass a bare arithmetic expression without a comparison operator (<=, >=, ==, etc.) to m.constraint():
  // WRONG: m.constraint(expr`${x} + ${y}` as any); -> throws Error

  // 3. DO NOT use quadratic terms in constraints:
  // WRONG: expr`${x}^2 <= 10`; -> throws Error ("Quadratic constraints are not supported")

  // 4. DO NOT use retired aliases:
  // - Use `expr` instead of retired `c` template tag
  // - Use `m.constraint(...)` instead of `m.constrain(...)` or `m.add(...)`
  // - Use `m.objective(maximize(...))` / `m.objective(minimize(...))` / `m.objective()` instead of `m.maximize(...)` / `m.minimize(...)` / `m.setObjective(...)` / `m.objectiveExpr`
  // - Use `await m.solve()` instead of `await m.optimize()`
  // - Use `m.verify()` instead of `m.validateSolution()` (and rely on automatic integrity validation in `solve()` / `check()` / `toLpString()` instead of `m.validateIntegrity()`)
  // - Use `m.column(...)` instead of `m.addColumn(...)`
  // - Use `.le()`, `.ge()`, `.eq()` instead of `.lessThanOrEqual()`, `.greaterThanOrEqual()`, `.equalTo()`
  // - Use `.value` instead of `m.getValues(...)` or `expr.getValue()`
  // - Use `m.variables` / `m.constraints` (`ReadonlyMap` with `.get()` / `.size`) instead of `m.vars` / `m.constrs` / `m.boolVars` / `m.logicalConstraints` / `m.numVars` / `m.numConstrs` / `get*ByName()`
  // - Use `relativeGap` / `absoluteGap` instead of `relGap` / `mipGap` / `absGap`
  return { m, x, y, maximize };
}
```

### Practical OR Modeling Guardrails

- **Prefer inequalities over equalities**: Use `>=` for demand coverage (when minimizing positive costs) and `<=` for resource caps (when maximizing positive returns). Reserve `==` for conservation laws such as flow balance or weights summing to `1`.
- **Provide finite bounds for `m.indicator()`**: Give referenced variables finite `lb` and `ub` bounds and omit `M` so WaSHI derives a tight Big-M. Omitting `M` when any referenced variable has an infinite bound throws an error.
- **Model flexible targets as soft constraints**: Add a non-negative slack variable (`lb: 0`) penalized in the objective for preferences like safety stock or day-off requests. Reserve hard constraints for physical or legal invariants.
