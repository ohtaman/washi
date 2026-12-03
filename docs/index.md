---
layout: home
title: "WaSHI — Browser & Node.js Mathematical Optimization in TypeScript (WebAssembly)"
titleTemplate: false

hero:
  text: "Mathematical Optimization Modeler in TypeScript"
  tagline: "A TypeScript alternative to Python's PuLP. Write LP, MIP, Convex QP, CP, and SMT models with infix expressions, then solve via WebAssembly using bundled HiGHS and Pumpkin or optional Z3 and GLPK."
  actions:
    - theme: brand
      text: Getting Started
      link: /getting-started/
    - theme: alt
      text: Optimization N
      link: /exercises/
    - theme: alt
      text: Showcase
      link: /showcase/

features:
  - icon: 🌐
    title: WebAssembly & Zero Native Setup
    details: No Python runtime or native C/C++ builds required. Run optimization models directly in Node.js, browsers, and Web Workers.
    link: /getting-started/runtimes
    linkText: Runtime Environments
  - icon: ✍️
    title: Algebraic Modeling
    details: Write LP, MIP, Convex QP, CP, and SMT models using natural infix expressions instead of assembling matrices or LP text by hand.
    link: /guide/expressions
    linkText: Expressions
  - icon: 🧩
    title: Type-Safe Modeling in TypeScript
    details: Bind decision variables to your application's data types to catch key typos, index mismatches, and type mix-ups at compile time.
    link: /guide/variables
    linkText: Variables & Domains
  - icon: 🔍
    title: Infeasibility & Conflict Diagnosis
    details: When constraints conflict and no feasible solution exists, pinpoint the contradicting rules with bundled HiGHS or Pumpkin, or optional Z3.
    link: /guide/unsat-core
    linkText: Conflict Diagnosis, Validation & Debugging
  - icon: ⚙️
    title: Pluggable Solver Backends
    details: Formulate once and switch among compatible backends—bundled HiGHS and Pumpkin, optional Z3 and GLPK plugins, or a custom solver.
    link: /solvers/
    linkText: Solvers Overview
  - icon: 🔀
    title: Large-Scale Decomposition
    details: Built-in support for Column Generation, Benders Decomposition, LP relaxations, and dual values (shadow prices) for large-scale models.
    link: /guide/decomposition
    linkText: Decomposition Methods
---

<div class="washi-home-sections">

<div class="washi-home-showcase">
<div class="washi-home-showcase-head">
<h2>Built with WaSHI</h2>
<a href="/showcase/" class="washi-home-all-link">View All Showcase →</a>
</div>
<p class="washi-home-showcase-sub">
Decision-support apps and optimization puzzles running locally in the browser, with zero server round-trips.
</p>
<div class="washi-home-showcase-grid">
<div class="washi-showcase-card">
<div class="washi-showcase-thumb">
<img src="/showcase/thumb-ai-timetable.png" alt="" width="960" height="540" class="washi-showcase-thumb-img" loading="lazy" />
</div>
<div class="washi-showcase-card-body">
<div>
<div class="washi-showcase-card-top">
<span class="washi-showcase-icon" aria-hidden="true">🎓</span>
<span class="washi-showcase-badge">Gemini Nano × HiGHS MIP</span>
</div>
<div class="washi-showcase-title">
<a href="/apps/ai-timetable/" target="_self" class="washi-showcase-title-link">AI University Timetabling Copilot</a>
</div>
<p class="washi-showcase-desc">
Coordinate 4 student cohorts, 10 faculty schedules, and 7 specialized rooms from CSV data or natural-language rules.
</p>
</div>
<span class="washi-home-card-cta" aria-hidden="true">Open App →</span>
</div>
</div>
<div class="washi-showcase-card">
<div class="washi-showcase-thumb">
<img src="/showcase/thumb-titan-pack.png" alt="" width="640" height="360" class="washi-showcase-thumb-img" loading="lazy" />
</div>
<div class="washi-showcase-card-body">
<div>
<div class="washi-showcase-card-top">
<span class="washi-showcase-icon" aria-hidden="true">⚡</span>
<span class="washi-showcase-badge">2D Strip Packing MIP</span>
</div>
<div class="washi-showcase-title">
<a href="/games/titan-pack/" target="_self" class="washi-showcase-title-link">TITAN PACK</a>
</div>
<p class="washi-showcase-desc">
2D sheet-metal cutting puzzle powered by live MIP solving. Pack parts with zero scrap void and zero guillotine fault lines.
</p>
</div>
<span class="washi-home-card-cta" aria-hidden="true">Play Game →</span>
</div>
</div>
<div class="washi-showcase-card">
<div class="washi-showcase-thumb">
<img src="/showcase/thumb-mofumofu-sheep.png" alt="" width="960" height="540" class="washi-showcase-thumb-img" loading="lazy" />
</div>
<div class="washi-showcase-card-body">
<div>
<div class="washi-showcase-card-top">
<span class="washi-showcase-icon" aria-hidden="true">🐑</span>
<span class="washi-showcase-badge">Network Cut &amp; Enclosure MIP</span>
</div>
<div class="washi-showcase-title">
<a href="/games/mofumofu-sheep/" target="_self" class="washi-showcase-title-link">Fluffy Sheep Pasture Enclosure</a>
</div>
<p class="washi-showcase-desc">
Block wolf entry paths with limited wooden fences while maximizing safe pasture rewards using exact graph-cut MIP.
</p>
</div>
<span class="washi-home-card-cta" aria-hidden="true">Play Game →</span>
</div>
</div>
</div>
</div>

<div class="washi-home-docs-dir">

## Explore Documentation

<div class="tip custom-block" style="padding-top: 8px;">

- **Getting Started**: [Introduction & Installation](/getting-started/) · [Coding with AI Agents](/getting-started/coding-agents) · [Runtime Environments](/getting-started/runtimes) · [Cross-Origin Isolation](/getting-started/cross-origin)
- **Modeling Basics**: [Variables & Domains](/guide/variables) · [Expressions](/guide/expressions) (`expr`, `sum`, `dot`) · [Constraints](/guide/constraints) · [Objectives & Solving](/guide/objectives)
- **Advanced Modeling**: [Conflict Diagnosis, Validation & Debugging](/guide/unsat-core) · [Constraint Programming (CP) Modeling](/guide/constraint-programming) · [Decomposition Methods](/guide/decomposition) · [Formulation Patterns & Tips](/guide/formulation-tips)
- **Solver Backends**: [Solvers Overview](/solvers/) · [HiGHS](/solvers/highs) · [Pumpkin](/solvers/pumpkin) · [Z3](/solvers/z3) · [GLPK](/solvers/glpk) · [Custom Solvers](/solvers/custom-solver)
- **Examples — LP, MIP & QP**: [Examples & API Finder](/examples/) · [Production Planning](/examples/production) · [0-1 Knapsack Problem](/examples/knapsack) · [Transportation & Allocation Network](/examples/transportation) · [Diet Problem & Sensitivity Analysis](/examples/diet-sensitivity) · [Portfolio Optimization (QP)](/examples/portfolio-qp)
- **Examples — Scheduling, Indicator MIP & CP**: [Staff Shift Scheduling](/examples/shift-scheduling) · [E-Commerce Cart & Coupon Optimizer](/examples/ecommerce-coupons) · [Project Scheduling (CP)](/examples/project-scheduling)
- **Examples — SMT, Diagnosis & Decomposition**: [SMT Security Policies](/examples/smt-security) · [Conflict Diagnosis (Unsat Core)](/examples/unsat-core) · [Vehicle Routing (CVRP)](/examples/vehicle-routing) · [Traveling Salesperson (TSP)](/examples/traveling-salesperson)
- **Playground & Apps**: [Showcase](/showcase/) · <a href="/demo/" target="_self">WaSHI Playground</a> · <a href="/exercises/" target="_self">Optimization N</a> · <a href="/apps/ai-shift/" target="_self">AI Nurse Shift Copilot</a> · <a href="/apps/ai-timetable/" target="_self">AI University Timetabling Copilot</a>
- **Optimization Games**: <a href="/games/demon-castle-shift/" target="_self">Demon Castle 24-Hour Guard Shift</a> · <a href="/games/mofumofu-sheep/" target="_self">Fluffy Sheep Pasture Enclosure</a> · <a href="/games/titan-pack/" target="_self">TITAN PACK</a>

</div>

</div>

</div>
