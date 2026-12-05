import { build } from "vite";

// 1. Core ESM (washi.js)
delete process.env.WASHI_BROWSER_FORMAT;
process.env.WASHI_BROWSER_TARGET = "core";
await build({ configFile: "vite.config.browser.ts" });

// 2. Core IIFE (washi.min.js — bundles both HiGHS and Pumpkin)
process.env.WASHI_BROWSER_FORMAT = "iife";
process.env.WASHI_BROWSER_TARGET = "core";
await build({ configFile: "vite.config.browser.ts" });

// 3. Bundled HiGHS ESM (solvers/highs.js, solvers/highs-worker.js, solvers/highs.wasm)
delete process.env.WASHI_BROWSER_FORMAT;
process.env.WASHI_BROWSER_TARGET = "highs";
await build({ configFile: "vite.config.browser.ts" });

// 4. Bundled Pumpkin ESM (solvers/pumpkin.js, solvers/pumpkin-worker.js, solvers/pumpkin.wasm)
delete process.env.WASHI_BROWSER_FORMAT;
process.env.WASHI_BROWSER_TARGET = "pumpkin";
await build({ configFile: "vite.config.browser.ts" });

// 5. Optional GLPK ESM wrapper (solvers/glpk.js; glpk.js stays external peerDependency)
delete process.env.WASHI_BROWSER_FORMAT;
process.env.WASHI_BROWSER_TARGET = "glpk";
await build({ configFile: "vite.config.browser.ts" });

// 6. Optional Z3 ESM wrapper (solvers/z3.js; z3-solver & z3-built.{js,wasm} stay external peerDependency)
delete process.env.WASHI_BROWSER_FORMAT;
process.env.WASHI_BROWSER_TARGET = "z3";
await build({ configFile: "vite.config.browser.ts" });
