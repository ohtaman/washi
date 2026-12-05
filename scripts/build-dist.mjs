import { readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { generateLlms } from "./generate-llms.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const distRoot = path.join(repoRoot, "dist");

function cleanDistBundles() {
  for (const rel of ["lib", "browser", "solvers"]) {
    rmSync(path.join(distRoot, rel), { recursive: true, force: true });
  }
  let entries = [];
  try {
    entries = readdirSync(distRoot, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isFile() && /\.(?:js|js\.map)$/.test(entry.name)) {
      rmSync(path.join(distRoot, entry.name), { force: true });
    }
  }
}

export async function buildDist({ logLevel = "info" } = {}) {
  cleanDistBundles();

  const passes = [
    "core",
    "solvers-browser",
    "highs-browser-runtime",
    "solvers-node",
    "iife",
  ];
  const configFile = path.join(repoRoot, "vite.config.dist.ts");

  for (const pass of passes) {
    process.env.WASHI_DIST_PASS = pass;
    try {
      await build({ configFile, logLevel });
    } finally {
      delete process.env.WASHI_DIST_PASS;
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await buildDist();
  generateLlms();
}
