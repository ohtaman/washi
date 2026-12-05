/**
 * Node.js-only GLPK loader helper, isolated from browser bundles via package exports.
 */
export async function loadNodeGlpk(): Promise<any> {
  return await import(/* webpackIgnore: true */ /* @vite-ignore */ "glpk.js/node");
}
