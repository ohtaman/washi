let cachedWashi: typeof import("../../../../src/index.js") | null = null;
let z3Registered = false;

export async function getWashiClient(needZ3 = false) {
  if (!cachedWashi) {
    cachedWashi = await import("../../../../src/index.js");
  }
  if (needZ3 && !z3Registered) {
    const { registerZ3Solver } = await import("../../../../src/modeler/solvers/z3/index.ts");
    if (typeof window !== "undefined") {
      registerZ3Solver({
        z3JsUrl: new URL("/solvers/z3-built.js", window.location.origin).href,
        z3WasmUrl: new URL("/solvers/z3-built.wasm", window.location.origin).href,
      });
    } else {
      registerZ3Solver();
    }
    z3Registered = true;
  }
  return cachedWashi;
}
