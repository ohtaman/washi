---
name: washi
description: Formulate, inspect, solve, verify, and package mathematical optimization (LP, MILP/MIP, convex QP, CP/LCG, column generation, Benders decomposition) and SMT satisfiability or unsat-core models in TypeScript, JavaScript, and offline single-file HTML apps using @ohtaman/washi (HiGHS, Pumpkin, Z3, GLPK) for shift scheduling, timetabling, resource allocation, bin packing, routing, portfolio optimization, and rule conflict diagnosis.
---

# WaSHI Modeling & Verification Skill

Use this skill when building, debugging, or verifying mathematical optimization (LP, MIP, convex QP, CP) or satisfiability (SMT / SAT) models with `@ohtaman/washi`. For the full API reference and browser/bundler deployment rules, see [`docs/getting-started/ai-agents.md`](https://github.com/ohtaman/washi/blob/main/docs/getting-started/ai-agents.md) (available locally at `node_modules/@ohtaman/washi/docs/getting-started/ai-agents.md` in consumer projects or `docs/getting-started/ai-agents.md` in the repository).

---

## 1. Problem & Solver Selection

Select the solver engine and execution method that match the problem class:

| Problem Class | Recommended Solver | Setup & Import | Execution Method |
| :--- | :--- | :--- | :--- |
| **LP / MIP / Convex QP** (`m.indicator()` Big-M, `initialValue` warm starts; only HiGHS supports `QuadExpr` objectives) | **HiGHS** (default) | Bundled (`import { Model } from "@ohtaman/washi"`) | `await m.solve()` |
| **CP / Lazy Clause Generation (LCG) Bounded Integer, Scheduling & Global Constraints** (`distinct`, `disjoint`, `cumulative`, `allowed`, `at`, `max`/`min`/`abs`, `!=`, `initialValue` warm starts; integer bounds `[-(2^30 - 1), 2^30 - 1]`, throws on `Continuous`/fractional) | **Pumpkin** | Bundled (`import { Model } from "@ohtaman/washi"`, no extra import) | `await m.solve({ solver: "pumpkin" })` or `await m.check({ solver: "pumpkin" })` |
| **SMT Propositional Logic** (`BoolVar`, `and`, `or`, `not`, `implies`, `xor`) | **HiGHS** (auto 0-1 MIP), **Pumpkin** (bounded int), or **Z3** (native SMT incl. `Continuous`) | Bundled for HiGHS & Pumpkin; `npm install z3-solver` + `import "@ohtaman/washi/solvers/z3"` for Z3 | `await m.solve()` or `await m.check()` |
| **Infeasibility / Conflict Diagnosis** (`conflicts` / `unsatCore`) | **HiGHS** (relaxation `conflicts`), **Pumpkin** (bounded int/bool `unsatCore`), or **Z3** (`unsatCore`) | Bundled for HiGHS & Pumpkin; `import "@ohtaman/washi/solvers/z3"` for Z3 | `await m.check()` |
| **LP / MIP with GLPK** (GPL-3.0; no QP, `initialValue`, or `useWorker: true`) | **GLPK** plugin | `npm install glpk.js` + `import "@ohtaman/washi/solvers/glpk"` | `await m.solve({ solver: "glpk" })` |
| **Decomposition** (`solveColumnGeneration`, `solveBenders`, `m.relax()`) | **HiGHS** (default) or **GLPK** (required for LP duals / `relax: true` in `solveColumnGeneration`, `m.relax()`, and auto-cut `sub.link()`; `Pumpkin` and `Z3` lack LP duals) | Bundled for HiGHS; `import "@ohtaman/washi/solvers/glpk"` for GLPK | `await master.solveColumnGeneration(...)` / `await master.solveBenders(...)` |

- **Browser runtime notes**:
  - **HiGHS** and **Pumpkin** load bundled `.wasm` assets relative to the bundle (no external CDN fallback) and run on the calling thread by default (`useWorker: false`) across both browsers and Node.js. Pass `{ useWorker: true }` in browsers to offload interactive UIs or long-running solves to a Web Worker (throws in Node.js or when browser Web Workers are unavailable).
  - **HiGHS**, **Pumpkin**, and **GLPK** all run without `COOP`/`COEP` headers (**GLPK** is an optional peer dependency that rejects `useWorker: true`).
  - **Z3** uses `SharedArrayBuffer` pthreads and requires `window.isSecureContext === true`, `window.crossOriginIsolated === true` (`Cross-Origin-Opener-Policy: same-origin` and `Cross-Origin-Embedder-Policy: require-corp`), and explicit browser asset URLs via `registerZ3Solver({ z3JsUrl, z3WasmUrl })` (or per-call options), since `z3-solver` / `z3-built.{js,wasm}` are not bundled inside `@ohtaman/washi`.
  - **Single-file / CSP-restricted AI sandboxes (blocked `fetch()`)**: Environments such as Claude.ai Artifacts (edit & published links), ChatGPT inline visualizations, and Codex inline visualizations allow CDN scripts (`script-src`) while blocking `fetch()` (`connect-src 'none'`). Prefer **ESM `<script type="module">` + `solvers/highs-inline.js` / `solvers/pumpkin-inline.js`** (with a `timeLimit` on non-trivial solves) before the first `solve()` / `check()` call (see Recipe 5 below). Note that embedded previews omitting `'wasm-unsafe-eval'` from `script-src` (such as Antigravity's HTML artifact preview) cannot compile WebAssembly; export `.html` and open in Chrome/Safari or via a local server.
  - **Zero-build online single-file HTML (`file://` or static page)**: When the user asks for a lightweight no-build HTML file that runs online (including double-clicking via `file://`), emit a single `.html` importing `https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.js` (ESM) or `<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.min.js"></script>` (IIFE) with default `useWorker: false`—no build script, local server, or `*-inline.js` pack is required.
  - **Single-file offline HTML + npm packages (`file://`)**: To bundle `@ohtaman/washi` (HiGHS and/or Pumpkin) alongside arbitrary third-party npm packages (React, Chart.js, KaTeX, Tailwind) into one zero-network, double-clickable offline `file://` HTML file using Vite + `vite-plugin-singlefile` + gzipped WASM, follow [`references/single-html.md`](./references/single-html.md) (`node_modules/@ohtaman/washi/skills/washi/references/single-html.md`).

---

## 2. Algebraic Formulation Workflow

1. **Define decision variables on `Model`**:
   - Numeric (`Var`): `m.continuous(nameOrDims, { lb, ub, initialValue })`, `m.integer(...)`, `m.binary(...)`
   - Propositional boolean (`BoolVar`): `m.bool(nameOrDims)`
   - Indexed containers: pass a count (`number` -> `Var[]` / `Var[][]`) or key array (`readonly string[]` -> `Record<K, Var>` / `Record<R, Record<C, Var>>`).
   - Provide finite `lb` and `ub` bounds whenever known—especially on variables used in `m.indicator()` so WaSHI can automatically derive a tight Big-M when `M` is omitted.
2. **Build expressions (`expr`, `sum`, `dot`, `max`, `min`, `abs`, `at`)**:
   - Linear expression (`LinExpr`): `` expr`30 * ${x} + 50 * ${y} - 10` ``, `` expr`dot(${profit}, ${qty}) - 20 * ${lineOpen}` ``
   - Piecewise-linear & element lookup: `abs(...)`, `max(...)`, `min(...)`, and 0-based `at(array, index)` work standalone or inside `expr` (including element-wise containers such as `` expr`sum(abs(${w} - ${target}))` `` and `` expr`max(abs(${pred} - ${actual}))` ``).
   - Piecewise lowering: Convex directions (`minimize`/`<=` on `max`/`abs`, `maximize`/`>=` on `min`) lower to pure LP epigraphs with zero binaries on HiGHS/GLPK. Non-convex or equality contexts require finite bounds in MIP, and map natively to Pumpkin (`maximum`/`minimum`/`absolute`/`element`) and Z3 (`If`).
   - Quadratic expression (`QuadExpr`, **objectives only**): `` expr`${x}^2 + 2 * ${x} * ${y} + ${y}^2` ``, `` expr`sum((${xVec} - ${target})^2)` `` (purely continuous models on HiGHS; `Pumpkin`, `Z3`, and `GLPK` throw, and MIQP with integer/binary/boolean variables is not supported).
   - Constraint (`Constraint`): `` expr`${x} + 2 * ${y} <= 40` ``, `` expr`sum(${qty}) <= 100` `` (supports `<=`, `>=`, `==`, `=`, plus discrete integer-only `<`, `>`, `!=` and `.lt()`, `.gt()`, `.ne()`).
   - Vector & Record aggregations: `sum(containerOrItems, mapper?)` accepts 1D/2D `Array`, `Iterable`, and `Record` directly (no `Object.values()` needed), and `expr` supports element-wise container arithmetic (`+`, `-`, `*`, `/`, `^2`). `dot(a, b)` computes 1D inner products or 2D Frobenius inner products.
   - CP global constraints & logic: `distinct(...)`, `disjoint(tasks)`, `cumulative(tasks, capacity)`, and `allowed(vars, tuples)` return composable `BoolExpr`s alongside `and(...)`, `or(...)`, `not(...)`, `implies(a, b)`, and `xor(a, b)`.
   - Backend lowering: Z3 and Pumpkin solve global/logical constraints natively, while HiGHS/GLPK auto-linearize them into MIP (`cumulative` enforces a MIP horizon memory guard above 5,000 span or 25,000 pulse variables and recommends `{ solver: "pumpkin" }`).
3. **Register objective and named constraints**:
   - Constructing an `expr` or `.le()` / `.ge()` / `.eq()` / `.lt()` / `.gt()` / `.ne()` object does **not** attach it to the model.
   - Register the objective with `m.objective(maximize(e))` or `m.objective(minimize(e))`.
   - Named constraints: Register every constraint with a descriptive name via `const limit = m.constraint(c, "resource_limit")` (returns the registered `Constraint` / `BoolExpr`, or an array for batch inputs). Names are essential for LP inspection and conflict diagnosis (`conflicts` / `unsatCore`).
   - Indicator constraints: Register conditional constraints via `m.indicator(binVar, c, { activeValue: 1, name: "cap_when_open" })`. When `options.M` is omitted, HiGHS/GLPK and `toLpString()` derive a tight Big-M from finite bounds, while Pumpkin lowers natively via `implied_by` and Z3 via `ctx.Implies`.

### Decomposition API Contracts (Column Generation & Benders)

For full examples, see [`docs/guide/decomposition.md`](https://github.com/ohtaman/washi/blob/main/docs/guide/decomposition.md) (`node_modules/@ohtaman/washi/docs/guide/decomposition.md`). `solveColumnGeneration()`, `m.relax()`, and `solveBenders()` auto-cut `sub.link(...)` mode require an LP-dual solver (**HiGHS** or **GLPK**; `Pumpkin` and `Z3` lack LP duals); manual `BendersCut` mode only calls `master.solve()`. Both helpers are also exported standalone.

- **Column Generation**: `await master.solveColumnGeneration({ pricing, finalizeAsMIP?, autoPhaseI?, artificialPenalty?, reducedCostTolerance?, maxIterations?, solver?, solverOptions?, onIteration? })`
  - `pricing` receives `{ duals, getDual, iteration, master, masterSolution, reducedCostTolerance }` and returns `ColumnProposal | ColumnProposal[] | null` (`{ cost, coefficients, type?, lb?, ub?, name?, reducedCost?, meta? }`).
  - Reduced cost (`cost - sum(pi_i * a_i)`) is checked automatically when `proposal.reducedCost` is omitted; `proposal.type` defaults to `"Continuous"`, so pass `type: "Integer"` or `"Binary"` for integer columns.
  - Automatic Phase-I (`autoPhaseI: true`, default) injects temporary penalized artificial slacks when the initial RMP is empty or infeasible and removes them before finalizing (reporting `"Infeasible"` honestly if any artificial remains positive); `finalizeAsMIP: true` (default) runs a root-node Price-and-Branch heuristic rather than exact Branch-and-Price.
- **Benders Decomposition**: `await master.solveBenders({ subproblem, theta?, gapTolerance?, maxIterations?, solver?, solverOptions?, onIteration? })`
  - `subproblem` receives `{ iteration, masterValues, getMasterValue, masterObjective, masterDirectObjective, lowerBound, upperBound, master }` and returns a continuous LP `Model` with `sub.link(constraint)` or manual `BendersCut | BendersCut[] | null` (`{ kind: "optimality" | "feasibility", constraint, name?, stage2Objective?, totalObjective?, subproblemObjective? }`).
  - Auto-cut `sub.link(...)` mode generates both optimality cuts and automatic Phase-I elastic LP feasibility cuts when a master candidate makes the LP subproblem infeasible (reporting `"Infeasible"` honestly if no master decision is feasible).
  - Auto-`theta` assumes a `Minimize` master with `lb: 0` (injecting `__benders_theta` unless `theta` exists); for `Maximize` or negative subproblem costs, declare `theta` on `master`, add it to `master.objective(...)`, and pass `{ theta }` (master and subproblem must share the same objective sense).
  - For manual optimality cuts, prefer `stage2Objective` (Stage-2 cost alone; `solveBenders()` adds `masterDirectObjective` automatically) or `totalObjective` (combined Stage-1 excluding `theta` + Stage-2); legacy `subproblemObjective` remains an alias for `totalObjective`.
- **Low-level primitives**: `await m.relax()` (LP relaxation for duals), `c.dual` (or `m.solution?.duals[name]`), `m.column({ cost, coefficients, type?, lb?, ub?, name? })`, and `c.addTerm(v, coeff)` / `c.setTerm(v, coeff)`.

---

## 3. Model Inspection (`toLpString`)

`m.solve()` and `m.check()` already run model integrity validation automatically (variable ownership across `Model` instances, `lb <= ub`, finite `initialValue` within bounds/integrality tolerance `1e-6`, and finite coefficients), so `m.toLpString()` is an **optional debugging utility** rather than a routine step in every solve:

- **Avoid dumping large models**: Do **not** print `m.toLpString()` to stdout or return `lpText` unconditionally on realistic or large models (hundreds or thousands of variables/constraints)—full LP dumps bloat your context window. For production-sized models, read the TypeScript modeling code directly and rely on `m.verify()` and `m.check()`.
- **Targeted debugging on small reproductions**: Use `m.toLpString()` selectively on a **small toy reproduction** (or write it to a file and inspect specific lines) when diagnosing subtle objective sense, sign, coefficient, or RHS bugs via CPLEX LP format (`Maximize` / `Minimize`, `Subject To`, `Bounds`, `General`, `Binary`, `End`).
- **Scope caveat**: Propositional `BoolVar`s and logical/CP constraints (`BoolExpr`) are omitted from CPLEX LP output.

---

## 4. Execution & Mandatory Self-Verification

Never report a model solution as final without executing the verification step:

1. **After `const status = await m.solve(options?)`**:
   - Verify `status === "Optimal"` (or `status === "Feasible"` / `m.hasPrimalSolution === true` when solver limits apply).
   - Call `const report = m.verify()` and assert `report.valid === true`.
   - If `report.valid === false`, inspect `report.violations`, `report.missingVariables`, `report.uncheckedConstraints`, and `report.maxViolation`.
   - Note: `m.verify()` independently checks variable finiteness, variable bounds (`lb`/`ub`), integrality (`Integer`, `Binary`, `BoolVar`), linear constraint residuals, and logical constraints. It does **not** recompute `m.objectiveValue` or verify natural-language problem coverage. On decomposed models, `master.verify()` checks only the master model's constraints, bounds, and integrality; verify end-to-end invariants outside the master (e.g., TSP single-tour connectivity or full subproblem demand satisfaction) with explicit domain assertions.
2. **When a model is infeasible (`"Infeasible"` or `"Unsat"`)**:
   - Run `const res = await m.check()` for built-in HiGHS diagnosis (single-solve elastic slack relaxation), `await m.check({ solver: "pumpkin" })` for bounded integer/boolean `unsatCore`, or `await m.check({ solver: "z3" })` for exact SMT `unsatCore` including `Continuous`/fractional constraints.
   - When `res.status === "Unsat"`, inspect `res.conflicts` (also stored on `m.conflicts`). On Z3 and Pumpkin, both `res.unsatCore` and `res.conflicts` report a contradictory subset of constraints.
   - On HiGHS, `res.conflicts` lists constraints whose relaxation restores feasibility, and `res.unsatCore` is intentionally `undefined` because an elastic relaxation repair set is not an unsatisfiable core proof.
   - Because Z3 and Pumpkin assert variable bounds (`lb`/`ub`) and binary `{0, 1}` domains directly while tracking named constraints, `res.conflicts` returns a subset of registered constraint names that conflicts *together with the model's fixed variable bounds/domains* (not guaranteed minimal).

---

## 5. Executable Workflow Recipes

### Recipe 1: MIP Formulation & `verify()` Verification

```ts
import { Model, expr, dot, sum, maximize } from "@ohtaman/washi";

export async function solveAndVerifyMip() {
  const m = new Model("ProductionMIP");
  const products = ["desk", "chair"] as const;
  const profit = { desk: 30, chair: 50 };
  const woodPerUnit = { desk: 1, chair: 2 };
  const laborPerUnit = { desk: 2, chair: 1 };

  const qty = m.integer(products, { lb: 0, ub: 100 });
  const lineOpen = m.binary("lineOpen");

  m.objective(maximize(expr`dot(${profit}, ${qty}) - 20 * ${lineOpen}`));
  m.constraint(expr`dot(${woodPerUnit}, ${qty}) <= 40`, "wood_limit");
  m.constraint(expr`dot(${laborPerUnit}, ${qty}) <= 50`, "labor_limit");
  m.indicator(lineOpen, expr`sum(${qty}) <= 0`, {
    activeValue: 0,
    name: "closed_line_zero_output",
  });

  // 1. Solve with default HiGHS solver (runs integrity checks automatically)
  const status = await m.solve();

  // 2. Mandatory independent solution verification
  const report = m.verify();

  return {
    status,
    objectiveValue: m.objectiveValue,
    quantities: { desk: qty.desk.value, chair: qty.chair.value },
    lineOpen: lineOpen.value,
    valid: report.valid,
    maxViolation: report.maxViolation,
  };
}
```

### Recipe 2: Convex Quadratic Programming (QP) & Verification

```ts
import { Model, expr, minimize } from "@ohtaman/washi";

export async function solveAndVerifyQp() {
  const m = new Model("AllocationQP");
  const x = m.continuous("x", { lb: 0 });
  const y = m.continuous("y", { lb: 0 });

  m.objective(minimize(expr`${x}^2 + ${y}^2`));
  m.constraint(expr`${x} + ${y} >= 4`, "target_total");

  const status = await m.solve();
  const report = m.verify();

  return {
    status,
    objectiveValue: m.objectiveValue,
    x: x.value,
    y: y.value,
    valid: report.valid,
  };
}
```

### Recipe 3: Z3 Propositional Logic, `unsatCore` Conflict Diagnosis & Verification

```ts
import { Model, expr, implies } from "@ohtaman/washi";
import "@ohtaman/washi/solvers/z3";

export async function diagnoseAndVerifyWithZ3() {
  // Part A: Diagnose conflicting rules with Z3 unsatCore / conflicts
  const unsatModel = new Model("PolicyConflict", { solver: "z3" });
  const vip = unsatModel.bool("vip");
  const discount = unsatModel.integer("discount", { lb: 0, ub: 50 });

  unsatModel.constraint(vip, "customer_is_vip");
  unsatModel.constraint(implies(vip, expr`${discount} >= 20`), "vip_min_discount");
  unsatModel.constraint(expr`${discount} <= 10`, "campaign_cap");

  const unsatRes = await unsatModel.check();

  // Part B: Relax the conflicting cap and verify the satisfiable assignment
  const satModel = new Model("PolicyResolved", { solver: "z3" });
  const vipSat = satModel.bool("vip");
  const discountSat = satModel.integer("discount", { lb: 0, ub: 50 });

  satModel.constraint(vipSat, "customer_is_vip");
  satModel.constraint(implies(vipSat, expr`${discountSat} >= 20`), "vip_min_discount");
  satModel.constraint(expr`${discountSat} <= 25`, "campaign_cap");

  const satRes = await satModel.check();
  const report = satModel.verify();

  return {
    unsatStatus: unsatRes.status,
    conflicts: unsatRes.conflicts,
    unsatCore: unsatRes.unsatCore,
    satStatus: satRes.status,
    resolvedDiscount: discountSat.value,
    valid: report.valid,
  };
}
```

### Recipe 4: Pumpkin CP Scheduling (`disjoint`, `distinct`) & `unsatCore` Verification

```ts
import { Model, expr, disjoint, distinct, implies, minimize } from "@ohtaman/washi";

export async function solveAndDiagnoseWithPumpkin() {
  // Part A: Bounded-integer CP scheduling with native global propagators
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
  const report = cpModel.verify();

  // Part B: Bounded-integer & boolean unsatCore diagnosis
  const unsatModel = new Model("PolicyConflict", { solver: "pumpkin" });
  const vip = unsatModel.bool("vip");
  const discount = unsatModel.integer("discount", { lb: 0, ub: 50 });

  unsatModel.constraint(vip, "customer_is_vip");
  unsatModel.constraint(implies(vip, expr`${discount} >= 20`), "vip_min_discount");
  unsatModel.constraint(expr`${discount} <= 10`, "campaign_cap");

  const unsatRes = await unsatModel.check();

  return {
    status,
    makespan: cpModel.objectiveValue,
    starts: { cut: start.cut.value, weld: start.weld.value, paint: start.paint.value },
    benches: { cut: bench.cut.value, weld: bench.weld.value, paint: bench.paint.value },
    valid: report.valid,
    unsatStatus: unsatRes.status,
    conflicts: unsatRes.conflicts,
    unsatCore: unsatRes.unsatCore,
  };
}
```

### Recipe 5: Single-File HTML & CSP-Restricted AI Sandboxes (No `fetch`)

Hosted AI preview environments—including **Claude.ai Artifacts** (edit and published links), **ChatGPT inline visualizations**, and **Codex inline visualizations**—allow CDN scripts (`script-src`) while blocking `.wasm` `fetch()` (`connect-src 'none'`). Meanwhile, **Gemini Canvas** and **Google Sites** allow both `fetch()` and Web Workers (use classic `dist/washi.min.js` for cross-origin `{ useWorker: true }`, or keep default `useWorker: false` with ESM `dist/washi.js`), while embedded previews that omit `'wasm-unsafe-eval'` from `script-src` (such as Antigravity's HTML artifact preview) cannot run WebAssembly at all.

Load the self-registering inline WASM packs (`solvers/highs-inline.js` / `@ohtaman/washi/solvers/highs-inline` and `solvers/pumpkin-inline.js` / `@ohtaman/washi/solvers/pumpkin-inline`) **before** the first `solve()`, `check()`, or `warmup*()` call—no manual base64 decoding or binary setters are needed, and the same `*-inline.js` file works in both ESM and classic `<script>` mode (use default `useWorker: false` for cross-origin CDN ESM, or `dist/washi.min.js` if you need cross-origin `{ useWorker: true }`):

```html
<!-- Recommended: ESM (<script type="module">) -->
<!-- Works across Claude Artifacts, ChatGPT/Codex inline visualizations, Gemini Canvas, Google Sites & file:// -->
<script type="module">
  import { Model, expr, maximize } from "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.js";
  import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/highs-inline.js";
  import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/pumpkin-inline.js";

  const m = new Model("CspSafeMIP");
  const x = m.integer("x", { lb: 0 });
  const y = m.integer("y", { lb: 0 });
  m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
  m.constraint(expr`${x} + 2 * ${y} <= 40`, "wood");
  m.constraint(expr`2 * ${x} + ${y} <= 50`, "labor");
  await m.solve({ timeLimit: 5 });

  const cp = new Model("CspSafeCP", { solver: "pumpkin" });
  const k = cp.integer("k", { lb: 0, ub: 6 });
  cp.objective(maximize(expr`10 * ${k}`));
  await cp.solve({ timeLimit: 5 });
</script>

<!-- Classic <script> fallback (prefer ESM above: dynamically injected sandboxes can race external <script src> tags) -->
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/highs-inline.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/pumpkin-inline.js"></script>
<script>
  (async () => {
    const { Model, expr, maximize } = Washi;
    const m = new Model("CspSafeClassic");
    const x = m.integer("x", { lb: 0 });
    m.objective(maximize(x));
    m.constraint(expr`${x} <= 10`, "cap");
    await m.solve({ timeLimit: 5 }); // Zero fetch(), zero Blob URLs, zero Workers
  })();
</script>
```

- **Why ESM (`<script type="module">`) is recommended over Classic `<script>`**: In dynamically injected sandboxes (such as ChatGPT inline visualizations), classic `<script src="...">` tags may race with subsequent inline `<script>` blocks or miss `window` `load`, whereas ESM `import` strictly awaits all module dependencies before running.
- **Initialization semantics without `fetch()`**: Load `*-inline.js` before the first `solve()`, `check()`, or `warmup*()` (order between core and `*-inline.js` before init does not matter; late registration after first init is ignored to keep main-thread and Worker behavior consistent). When `{ useWorker: true }` is enabled, WaSHI passes the embedded bytes via `postMessage` once per Worker instance without calling `fetch()`.
- **Other solvers**: **GLPK** (`solvers/glpk.js`) is an unbundled optional peer whose `glpk.js` package embeds its own WASM inline. **Z3** requires `z3-solver` (`z3JsUrl` / `z3WasmUrl`) plus `SharedArrayBuffer` / `COOP`+`COEP` headers and is out of scope for standalone CSP-restricted artifacts.

---

## 6. Guardrails & Common Pitfalls

- **No quadratic constraints or MIQP**: Quadratic terms (`${x}^2`, `${x} * ${y}`) are only valid in `m.objective(...)` (using them in `m.constraint(...)` throws `"Quadratic constraints are not supported"`). Only HiGHS supports `QuadExpr` objectives (`Pumpkin`, `Z3`, and `GLPK` throw), and HiGHS requires Convex QP models to contain only continuous variables (`m.continuous`).
- **Do not confuse `LinExpr` and `Constraint`**: `m.objective(maximize(...))` requires a `LinExpr`, `QuadExpr`, `Var`, or `number` (never a `Constraint`). `m.constraint(...)` requires a `Constraint` (with `<=`, `>=`, `==`, `=`, or integer-only `<`, `>`, `!=`) or `BoolExpr` (`distinct`, `disjoint`, `cumulative`, `allowed`, `and`, `or`, `not`, `implies`, `xor`), never a bare `LinExpr`.
- **Do not mutate during async solve/check**: Modifying variables, bounds, constraints, or the objective while `await m.solve()` or `await m.check()` is pending invalidates the in-flight run and rejects the promise.
- **Practical OR formulation guardrails**:
  - **Prefer inequalities (`>=` / `<=`) over `==`** for demand coverage and capacity limits when costs are non-negative; reserve `==` for flow conservation or normalization identities.
  - **Provide finite `lb` and `ub` bounds** on variables inside `m.indicator(...)` and omit `M`: WaSHI derives a tight Big-M from finite bounds and **throws an error** if any required bound is infinite.
  - **Use soft constraints (non-negative slack variables)** with tiered objective penalties for non-rigid business targets (preferred staffing, safety stock, day-off requests) so minor data contention produces a prioritized trade-off rather than `"Infeasible"`.

### Retired Aliases (Do Not Use)

| Use | Avoid (Retired) |
| :--- | :--- |
| `expr` | `c` |
| `m.constraint(...)` | `m.constrain`, `m.add` |
| `m.objective(maximize(...))` / `m.objective()` | `m.maximize`, `m.setObjective`, `m.objectiveExpr` |
| `await m.solve()` | `m.optimize` |
| `m.verify()` | `m.validateSolution()` |
| `m.column(...)` | `m.addColumn(...)` |
| `.le()` / `.ge()` / `.eq()` / `.lt()` / `.gt()` / `.ne()` | `.lessThanOrEqual()` |
| `.value` | `m.getValues(...)`, `.getValue()` |
| `m.variables` / `m.constraints` (`ReadonlyMap` with `.get(...)` / `.size`) | `m.vars`, `m.constrs`, `m.boolVars`, `m.logicalConstraints`, `m.numVars`, `m.numConstrs`, `get*ByName()` |
| `relativeGap` / `absoluteGap` | `relGap`, `mipGap`, `absGap` |
| Automatic validation in `solve()`, `check()`, `toLpString()` | `m.validateIntegrity()` |
