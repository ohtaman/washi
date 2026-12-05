/**
 * WaSHI: Modern Mathematical Optimization Modeler for TypeScript & JavaScript
 *
 * Domain-pure algebraic modeling with WebAssembly (HiGHS, Pumpkin, Z3, GLPK) and pluggable solvers.
 * Supports LP (Linear Programming), MIP (Mixed-Integer Programming), QP (Quadratic Programming), CP (Constraint Programming), and SMT.
 */

export * from "./core.js";

// Auto-register bundled zero-dependency solvers (HiGHS as default; Pumpkin ready under "pumpkin")
import "./modeler/solvers/highs.js";
import "./modeler/solvers/pumpkin.js";
