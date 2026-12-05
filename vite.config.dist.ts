import { defineConfig } from "vite";
import { resolve } from "node:path";
import {
  browserSolverPackageAssets,
  iifeBrowserAssets,
  nodeSolverPackageAssets,
  unifiedCoreAssets,
} from "./build/distribution.js";

export type DistBuildPass =
  | "core"
  | "solvers-browser"
  | "highs-browser-runtime"
  | "solvers-node"
  | "iife";

export default defineConfig(() => {
  const pass = (process.env.WASHI_DIST_PASS || "core") as DistBuildPass;

  if (pass === "solvers-browser") {
    return {
      publicDir: false,
      plugins: [browserSolverPackageAssets()],
      build: {
        outDir: "dist/solvers",
        emptyOutDir: false,
        target: "es2022",
        lib: {
          entry: {
            "highs": resolve(import.meta.dirname, "src/modeler/solvers/highs/index.ts"),
            "highs-worker": resolve(import.meta.dirname, "src/modeler/solvers/highs/worker.ts"),
            "pumpkin": resolve(import.meta.dirname, "src/modeler/solvers/pumpkin/index.ts"),
            "pumpkin-worker": resolve(import.meta.dirname, "src/modeler/solvers/pumpkin/worker.ts"),
            "glpk": resolve(import.meta.dirname, "src/modeler/solvers/glpk/index.ts"),
            "z3": resolve(import.meta.dirname, "src/modeler/solvers/z3/index.ts"),
          },
          formats: ["es"],
          fileName: (_format, entryName) => `${entryName}.js`,
        },
        rollupOptions: {
          output: { chunkFileNames: "browser-[name]-[hash].js" },
          external: ["@ohtaman/washi", "glpk.js", "z3-solver"],
        },
      },
    };
  }

  if (pass === "highs-browser-runtime") {
    return {
      publicDir: false,
      define: {
        global: "globalThis",
        process: "undefined",
        "globalThis.process": "undefined",
        __filename: "undefined",
        __dirname: "undefined",
        "import.meta.url": "undefined",
      },
      build: {
        outDir: "dist/solvers",
        emptyOutDir: false,
        target: "es2022",
        lib: {
          entry: resolve(import.meta.dirname, "src/modeler/solvers/highs/browser-runtime.ts"),
          name: "WashiHiGHSRuntime",
          formats: ["es"],
          fileName: () => "highs-browser-runtime.js",
        },
        rollupOptions: {
          output: { chunkFileNames: "highs-browser-[name]-[hash].js" },
        },
      },
    };
  }

  if (pass === "solvers-node") {
    return {
      publicDir: false,
      plugins: [nodeSolverPackageAssets()],
      build: {
        outDir: "dist/solvers",
        emptyOutDir: false,
        target: "es2022",
        lib: {
          entry: {
            "highs.node": resolve(import.meta.dirname, "src/modeler/solvers/highs/index.ts"),
            "pumpkin.node": resolve(import.meta.dirname, "src/modeler/solvers/pumpkin/index.ts"),
            "glpk.node": resolve(import.meta.dirname, "src/modeler/solvers/glpk/index.ts"),
          },
          formats: ["es"],
          fileName: (_format, entryName) => `${entryName}.js`,
        },
        rollupOptions: {
          output: { chunkFileNames: "node-[name]-[hash].js" },
          external: [
            "@ohtaman/washi",
            "glpk.js",
            "glpk.js/node",
            "z3-solver",
            "node:fs",
            "node:fs/promises",
            "node:path",
            "node:url",
            "fs",
            "path",
            "url",
          ],
        },
      },
    };
  }

  if (pass === "iife") {
    return {
      publicDir: false,
      plugins: [iifeBrowserAssets()],
      define: {
        global: "globalThis",
        process: "undefined",
        "globalThis.process": "undefined",
        __filename: "undefined",
        __dirname: "undefined",
        "import.meta": "{}",
      },
      build: {
        outDir: "dist",
        emptyOutDir: false,
        target: "es2022",
        lib: {
          entry: resolve(import.meta.dirname, "src/index.ts"),
          name: "Washi",
          formats: ["iife"],
          fileName: () => "washi.min.js",
        },
        rollupOptions: {
          output: { codeSplitting: false },
        },
      },
    };
  }

  // Default pass: "core" -> dist/washi.js + dist/washi.node.js sharing dist/core-*.js
  return {
    publicDir: false,
    plugins: [unifiedCoreAssets()],
    build: {
      outDir: "dist",
      emptyOutDir: false,
      target: "es2022",
      lib: {
        entry: {
          "washi": resolve(import.meta.dirname, "src/index.ts"),
          "washi.node": "virtual:washi-node-entry",
        },
        formats: ["es"],
        fileName: (_format, entryName) => `${entryName}.js`,
      },
      rollupOptions: {
        output: { chunkFileNames: "[name]-[hash].js" },
      },
    },
  };
});
