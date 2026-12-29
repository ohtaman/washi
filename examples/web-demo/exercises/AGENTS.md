# Optimization N Exercises — Authoring & Style Guidelines (`AGENTS.md`)

Conventions that every exercise (`#000`–`#100`) in `examples/web-demo/exercises/` must follow for uniform clarity, low cognitive noise, and idiomatic WaSHI / PuLP (`HiGHS`) code.

---

## 1. Problem Design & Low-Noise Statements

- **1 Problem = 1 Core Concept**: Each exercise should isolate one clear modeling idea or idiom rather than repeating nearly identical scenarios or introducing unrelated boilerplate.
- **Minimal Input Schema**: Avoid splitting constants into excessive scalar fields (e.g., do not expose 8 separate camelCase coefficients for a 2-variable LP). Keep inputs to the essential dimensions (`2`–`4` clean fields, concise vectors, or a single matrix).
- **Concise Problem Tab (`locales/{en,ja,zh}.md`)**:
  - Header `# #NNN. <Title>` followed by:
    - `<!-- section:scenario -->`: 2–4 crisp sentences (or a brief intro plus a concise bulleted list when there are 3 or more distinct conditions) stating decision quantities, rules, and objective. Prefer plain language over formulas; avoid fenced code blocks and code-level constraint recipes (`<=`, `>=`, `==`, `sum(`, `dot(` — enforced by tests), as well as variable recipes, algorithm step lists, or repetitive UI/terminology tutorials. Light inline notation is fine when it genuinely removes ambiguity, as long as the scenario states *what* must hold rather than *how* to model or compute it. When the technique itself is the learning objective (e.g., column generation or Benders in Chapter 10), name the technique and what it must produce, and leave the steps to the hints.
    - `<!-- section:io -->`: `### Input` and `### Output` using clean GFM tables (`Field | Type | Description`). Keep `### Input` **data-first**: lead with each field's domain meaning, units, indexing/axis order, and input bounds. Short inline notation (such as dimension preconditions or interval ranges) is acceptable when it clarifies the data contract, but avoid stuffing decision-variable definitions, solver/constraint jargon, or full modeling equations into field descriptions—state rules in `section:scenario` and reserve mathematical formulations for `editorial`.
    - `<!-- section:example -->`: Minimal `json` Input and Output blocks matching `cases.json[0]`, plus a concise 1-sentence arithmetic check confirming constraint satisfaction and objective value calculation (do not reveal modeling intuition, trade-offs, or why greedy/heuristic rules fail; reserve those for the Editorial tab).
  - Keep `caseNames` in `locales/{en,ja,zh}.json` descriptive and neutral—never embed expected optimal values or solution-strategy hints.
  - Target 3–5 test cases per exercise (with 5 cases as the standard for Chapter 1+) covering boundary, binding-constraint, rectangular/dimension-varying, and fractional/zero-activity cases.
  - Keep `#000` as the sole onboarding exercise explaining the workbook `solve()` submission contract (`P000Input` / `P000Output` in TS, unpacked input fields and `dict` output in Python); keep `#001`–`#100` purely focused on optimization modeling.
  - Keep cross-exercise definitions (decision variables, bounds, verdicts, LP vs. MIP, solver statuses) in `src/guide/locales/{en,ja,zh}.md` rather than repeating them in every problem.
  - Keep judge messages (`locales/*.json` → `judge.m*`) diagnostic: report what is wrong with the output, not which cuts, variables, or steps to add.

### Scaffolding & Hint Ladder (Chapter 2+)

Difficulty must come from *deciding* the model, not from transcribing comments. Chapter 1 keeps its onboarding-style starters; from Chapter 2 onward, scaffolding decreases monotonically and guidance lives in collapsible problem-tab hints instead of starter comments (enforced by `test/helpers/exercises-scaffold-policy.ts` via `enforceScaffoldPolicy: true` in each chapter suite):

| Chapter | `meta.scaffold` | Starter may provide |
| --- | --- | --- |
| 2 | `fill-in` | Interfaces, size derivations, `Model` / `LpProblem`, and decision-variable declarations |
| 3–5 | `fill-in` or `scratch` | Interfaces, size derivations, and `Model` / `LpProblem` — **no decision-variable declarations** |
| 6–10 | `scratch` | Imports, interfaces, non-modeling helpers outside `solve()`, and a `solve()` body containing only a TODO comment plus `throw new Error("Not implemented")` / `raise NotImplementedError` |

- **Starter comments**: at most 3 comment lines per starter, written as goals in words (e.g., "Build and solve the model, then return the output."). Never include formulas or code-level recipes (`<=`, `>=`, `==`, `!=`, `sum(`, `dot(`, `lpSum(`, `lpDot(`, `` expr` ``), step-by-step algorithms, or variable lists.
- **Hint ladder** in every `locales/{en,ja,zh}.md`, appended after `section:example`:
  - `<!-- section:hint1 -->` (Decision Variables & Structure): which decisions to model and how the model is organized (per item, per period, master vs. subproblem), in words. No formulas.
  - `<!-- section:hint2 -->` (Key Constraints & Pitfalls): the non-obvious modeling idea or trap, plus WaSHI / PuLP API names when the exercise depends on one (e.g., `m.relax()`, `solveColumnGeneration`). Short inline math is acceptable; no fenced code blocks and no complete formulation.
  - Leave `section:formulation` empty: the complete model and implementation belong to the Editorial tab.
- **Calibration**: keep `difficulty` and `estimatedMinutes` consistent with the scaffold level (a `scratch` exercise takes longer than the same model as `fill-in`).

---

## 2. Editorial Format (`editorial/locales/{en,ja,zh}.md`)

Every exercise uses a consistent 4-section editorial loaded lazily into the `Editorial` tab (`editorial/locales/{en,ja,zh}.md`):

1. **Approach**: 2–3 sentences stating the decision variables, constraints, and objective up front.
2. **Mathematical Model**: One clean `$$ ... $$` KaTeX block whose symbol names align naturally with the input/output names.
3. **Key Points**: 2–3 bullets explaining *why* the formulation works, common pitfalls, and any newly introduced modeling terms, with anchor link(s) to the built-in Guide (`?view=guide&lang=<locale>#<anchor>`).
4. **Key Implementation**: Short core snippet only (never paste the full boilerplate). **Always** precede each fenced block with explicit bold labels:
   - `**WaSHI (TypeScript)**` above the `` ```ts `` block
   - `**PuLP (Python)**` above the `` ```python `` block (omit when `meta.runtimes` is `["washi"]` only, such as CP / SMT / QP / Decomposition exercises)

---

## 3. Code & TypeScript / Python Idioms

- **Reference Solution Comments (`washi/solution.ts`, `pulp/solution.py`)**: Unlike starters (which forbid modeling recipes), reference solutions should include concise English comments explaining what decision variables represent, what each constraint/objective block models, and why non-obvious formulations, linearizations, or multi-phase steps are needed.
- **Strict `solve()` Module Contract**:
  - TypeScript (`washi/{starter,solution}.ts`): declare `export interface PNNNInput`, `export interface PNNNOutput`, and `export async function solve(input: PNNNInput): Promise<PNNNOutput>`.
  - Python (`pulp/{starter,solution}.py`): declare `def solve(<snake_case_input_fields...>) -> dict:` accepting the problem's camelCase input fields mapped to `snake_case` parameters and returning a `dict` with `snake_case` keys matching `PNNNOutput`, with a concise `"""Return {...}."""` schema docstring.
- **Idiomatic WaSHI (TypeScript)**:
  - **Prefer `.map()` + batch `m.constraint([...])` over C-style `for (let i = 0; ...)` loops**:
    ```ts
    m.constraint(
      input.capacities.map((cap, k) => expr`dot(${input.usages[k]}, ${quantities}) <= ${cap}`)
    );
    ```
    When named constraints are useful (e.g. dual/conflict inspection), prefer `.forEach(...)`:
    ```ts
    input.capacities.forEach((cap, k) =>
      m.constraint(expr`dot(${input.usages[k]}, ${quantities}) <= ${cap}`, `resource_${k}`)
    );
    ```
  - **Use vector/matrix helpers (`sum`, `dot`, array `m.continuous(n, ...)`, `.map()`, `.flatMap()`)** rather than imperative accumulator loops.
  - **Clean outputs**: Read `v.value!` and `m.objectiveValue!` directly. WaSHI automatically normalizes solved `Integer`/`Binary` variable values and provably-integer `m.objectiveValue` (rounding within `1e-5` of an integer and converting `-0` to `0` when not LP-relaxed), so do **not** wrap them in redundant `Math.round(...) || 0`. Reserve `Math.round(...) || 0` for `Continuous` variables whose optimum is guaranteed integral only by problem structure (e.g., McCormick `[0, 1]` product variables or continuous epigraph variables).
  - Omit unnecessary `if (status !== "Optimal")` throw scaffolding unless multi-status branching is part of the problem; both the WaSHI runner (`washi-runner.ts`) and the Python runner (`pyodide-worker.ts`) report `solverStatus` (`Infeasible`, `Unbounded`, `NotSolved`) directly to `applySolverStatusToVerdict()`.
- **Idiomatic PuLP (Python) + HiGHS**:
  - Model problems using `pulp.LpProblem(...)`, `pulp.LpVariable(...)`, `pulp.lpSum(...)` / `pulp.lpDot(...)`, and solve silently with `prob.solve(pulp.HiGHS(msg=False))` (the browser Pyodide worker also defaults `prob.solve()` to `pulp.HiGHS(msg=False)`).
  - Read continuous outputs with `float(pulp.value(v))`, integer/binary outputs with `round(pulp.value(v))`, and the objective with `float(pulp.value(prob.objective))`.

---

## 4. Judging & Localization Invariants

- **Honest Verdict Classification (`judge.ts`)**: Never return `VIOLATION` for missing/non-finite fields or malformed output shapes — use `runtimeError(...)` (`RUNTIME_ERROR`). Reserve `VIOLATION` for broken constraints/bounds and `SUBOPTIMAL` for feasible non-optimal objectives (`sense`-aware).
- **Source Language Purity**: Keep all `.ts`, `.py`, `cases.json`, `meta.json`, and root/docs English `.md` files free of Japanese Kana; localized content belongs exclusively under `/locales/{en,ja,zh}.{json,md}` (including `editorial/locales/` and `src/guide/locales/`).
- **Per-Exercise Discussions**: Link every exercise (`#000`–`#100`) in `meta.json` to its dedicated GitHub Discussions thread via `"discussionNumber"` (`https://github.com/ohtaman/washi/discussions/<number>`) so learners and reviewers can easily leave feedback (the workspace omits the Discussions link cleanly if `discussionNumber` is absent).
- **Runtime Selection (`meta.runtimes`)**: Use `["washi", "pulp"]` for LP / MIP exercises expressible in both WaSHI and PuLP. Use `["washi"]` for WaSHI-specific paradigms (CP global constraints, SMT / Unsat Core, convex QP, and decomposition orchestrators); omit the `pulp/` directory when `runtimes` is `["washi"]`, and the workbench UI hides `#tab-pulp` and displays `washiOnlyHint`.
- **Pre-PR Verification**:
  - `REQUIRE_HIGHSPY_PYTHON=1 npx vitest run test/exercises-ch1.test.ts test/exercises-platform.test.ts test/source-language-purity.test.ts`
  - `npm test`
  - `npm run build && npm run test:site && node scripts/check-exercises-browser.mjs`

---

## 5. Close-Reading & Prose Review Guidelines

When reviewing or polishing existing exercise text (`locales/{en,ja,zh}.md` and `editorial/locales/{en,ja,zh}.md`), align on the following criteria before editing:

- **Read paragraph-by-paragraph in full-section context**: Evaluate each paragraph (or full I/O table) together with surrounding sections rather than inspecting isolated sentences or single table cells. Narrow sentence-level checks invite tunnel vision—such as patching an undefined symbol inside one table row without noticing it belongs in `editorial` or is already stated in `scenario`.
- **Verify section ownership first**: Before rewriting awkward phrasing, check whether the content sits in the right section:
  - `section:scenario`: *what* is decided, domain rules, and objective.
  - `section:io`: data shapes, units, indexing, and field contracts.
  - `section:example`: concrete sample plus a 1-sentence arithmetic check.
  - `section:hint1` / `section:hint2`: progressive modeling guidance (structure in words first; key idea/API/pitfall second).
  - `editorial`: full mathematical model, modeling rationale, and key code snippets.
- **Cut, simplify, or relocate before adding**: When spotting an awkward expression or an undefined symbol, do **not** reflexively bolt on parenthetical definitions or extra clauses to make that single line "formally self-contained." First ask whether the symbol or detail should be dropped, rewritten in plain words, or moved to `section:scenario` / `editorial`.
- **Prioritize first-read clarity over mechanical rules**: Aim for natural, idiomatic phrasing in each locale (`en`, `ja`, `zh`) with consistent terminology and units across all tabs. Judge inline math or compact bounds by whether they genuinely reduce ambiguity for a first-time reader—avoid both rigid blanket bans and unnecessary formalization.
- **Do not toggle human review metadata**: Automated close-reading or prose cleanups must never set `"reviewed": true` in `meta.json`; that flag strictly records human review.
