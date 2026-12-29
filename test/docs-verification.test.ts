import { describe, it, expect, afterAll } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { stripTypeScriptTypes } from "node:module";
import * as Washi from "../src/index.js";
import * as HighsMod from "../src/modeler/solvers/highs/index.js";
import * as PumpkinMod from "../src/modeler/solvers/pumpkin/index.js";
import * as GlpkMod from "../src/modeler/solvers/glpk/index.js";
import * as Z3Mod from "../src/modeler/solvers/z3/index.js";
import { killZ3Threads } from "../src/modeler/solvers/z3/index.js";

const REPO_ROOT = process.cwd();
const DOCS_DIR = path.resolve(REPO_ROOT, "docs");

function walkMarkdownFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".vitepress" || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkMarkdownFiles(full));
    } else if (entry.name.endsWith(".md") && entry.name !== "RUBRIC.md") {
      results.push(full);
    }
  }
  return results.sort();
}

interface ExtractedBlock {
  file: string;
  blockIndex: number;
  code: string;
}

function stripNegativeExampleSection(relPath: string, content: string): string {
  if (relPath.endsWith("getting-started/ai-agents.md")) {
    return content.split(/^## 4\./m)[0];
  }
  return content;
}

function extractStandaloneTsBlocks(files: string[]): ExtractedBlock[] {
  const blocks: ExtractedBlock[] = [];
  const fenceRe = /```(?:ts|typescript)\n([\s\S]*?)```/g;
  for (const absPath of files) {
    const relPath = path.relative(REPO_ROOT, absPath);
    const content = stripNegativeExampleSection(relPath, fs.readFileSync(absPath, "utf8"));
    let match: RegExpExecArray | null;
    let idx = 0;
    while ((match = fenceRe.exec(content)) !== null) {
      idx++;
      const code = match[1];
      if (/^\s*import\s+[\s\S]*?["']@ohtaman\/washi/m.test(code)) {
        blocks.push({ file: relPath, blockIndex: idx, code });
      }
    }
  }
  return blocks;
}

function extractCodeRunnerBlock(mdPath: string): string {
  const content = fs.readFileSync(mdPath, "utf8");
  const match = content.match(
    /<CodeRunner[\s\S]*?>[\s\S]*?```(?:ts|typescript|js|javascript)?\n([\s\S]*?)```[\s\S]*?<\/CodeRunner>/
  );
  if (!match) {
    throw new Error(`No <CodeRunner> code block found in ${path.relative(REPO_ROOT, mdPath)}`);
  }
  return match[1];
}

function rewriteWashiImportsForTsc(code: string, fromDir: string): string {
  const relTo = (targetRelFromRoot: string): string => {
    const r = path.relative(fromDir, path.resolve(REPO_ROOT, targetRelFromRoot)).replaceAll(path.sep, "/");
    return r.startsWith(".") ? r : `./${r}`;
  };

  return code
    .replaceAll('"@ohtaman/washi/solvers/highs-inline"', `"${relTo("src/modeler/solvers/inline-pack.d.ts")}"`)
    .replaceAll("'@ohtaman/washi/solvers/highs-inline'", `'${relTo("src/modeler/solvers/inline-pack.d.ts")}'`)
    .replaceAll('"@ohtaman/washi/solvers/pumpkin-inline"', `"${relTo("src/modeler/solvers/inline-pack.d.ts")}"`)
    .replaceAll("'@ohtaman/washi/solvers/pumpkin-inline'", `'${relTo("src/modeler/solvers/inline-pack.d.ts")}'`)
    .replaceAll('"@ohtaman/washi/solvers/highs"', `"${relTo("src/modeler/solvers/highs/index.ts")}"`)
    .replaceAll("'@ohtaman/washi/solvers/highs'", `'${relTo("src/modeler/solvers/highs/index.ts")}'`)
    .replaceAll('"@ohtaman/washi/solvers/pumpkin"', `"${relTo("src/modeler/solvers/pumpkin/index.ts")}"`)
    .replaceAll("'@ohtaman/washi/solvers/pumpkin'", `'${relTo("src/modeler/solvers/pumpkin/index.ts")}'`)
    .replaceAll('"@ohtaman/washi/solvers/z3"', `"${relTo("src/modeler/solvers/z3/index.ts")}"`)
    .replaceAll("'@ohtaman/washi/solvers/z3'", `'${relTo("src/modeler/solvers/z3/index.ts")}'`)
    .replaceAll('"@ohtaman/washi/solvers/glpk"', `"${relTo("src/modeler/solvers/glpk/index.ts")}"`)
    .replaceAll("'@ohtaman/washi/solvers/glpk'", `'${relTo("src/modeler/solvers/glpk/index.ts")}'`)
    .replaceAll('"@ohtaman/washi"', `"${relTo("src/index.ts")}"`)
    .replaceAll("'@ohtaman/washi'", `'${relTo("src/index.ts")}'`);
}

function wrapSnippetForTsc(rewrittenCode: string): string {
  const lines = rewrittenCode.split("\n");
  const importLines: string[] = [];
  const bodyLines: string[] = [];
  let inMultilineImport = false;

  for (const line of lines) {
    if (inMultilineImport) {
      importLines.push(line);
      if (/from\s+["'][^"']+["']/.test(line) || /;\s*$/.test(line)) {
        inMultilineImport = false;
      }
      continue;
    }
    if (/^\s*import\s+/.test(line)) {
      importLines.push(line);
      if (
        !/from\s+["'][^"']+["']/.test(line) &&
        !/^\s*import\s+["'][^"']+["']/.test(line)
      ) {
        inMultilineImport = true;
      }
      continue;
    }
    bodyLines.push(line);
  }

  const body = bodyLines.join("\n");
  // If snippet declares top-level exports or classes/interfaces/functions alongside top-level await,
  // wrap executable statements inside an async function while keeping imports at module top level.
  if (/\bexport\s+/.test(body)) {
    return `${importLines.join("\n")}\n\n${body}\n`;
  }
  return `${importLines.join("\n")}\n\nexport async function __doc_snippet__(): Promise<void> {\n${body}\n}\n`;
}

async function runSnippetAndCaptureLogs(code: string): Promise<string[]> {
  const logs: string[] = [];
  const stripped = stripTypeScriptTypes(code, { mode: "strip" });
  const withoutImports = stripped
    .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^\s*import\s+["'][^"']+["'];?\s*$/gm, "")
    .replace(/^([a-zA-Z_$][\w$]*\(\));?\s*$/gm, "await $1;");

  const scope: Record<string, unknown> = {
    ...Washi,
    HighsSolver: HighsMod.HighsSolver,
    setHighsWasmUrl: HighsMod.setHighsWasmUrl,
    warmupHighs: HighsMod.warmupHighs,
    PumpkinSolver: PumpkinMod.PumpkinSolver,
    setPumpkinWasmUrl: PumpkinMod.setPumpkinWasmUrl,
    warmupPumpkin: PumpkinMod.warmupPumpkin,
    GLPKSolver: GlpkMod.GLPKSolver,
    registerZ3Solver: Z3Mod.registerZ3Solver,
    killZ3Threads: () => {},
    console: {
      ...console,
      log: (...args: unknown[]) => logs.push(args.map((a) => String(a)).join(" ")),
      warn: (...args: unknown[]) => logs.push(args.map((a) => String(a)).join(" ")),
      error: (...args: unknown[]) => logs.push(args.map((a) => String(a)).join(" ")),
    },
  };

  const keys = Object.keys(scope);
  const vals = keys.map((k) => scope[k]);
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
    ...args: string[]
  ) => (...vals: unknown[]) => Promise<void>;
  const fn = new AsyncFunction(...keys, withoutImports);
  await fn(...vals);
  return logs;
}

function extractOptionKeysFromMarkdownTable(mdRelPath: string): string[] {
  const content = fs.readFileSync(path.resolve(REPO_ROOT, mdRelPath), "utf8");
  const tableMatch = content.match(
    /\|\s*(?:Option|\u30aa\u30d7\u30b7\u30e7\u30f3|\u9009\u9879)\s*\|[\s\S]*?\n\|[\s:|-]+\|\n((?:\|[^\n]+\n)+)/
  );
  if (!tableMatch) return [];
  const rows = tableMatch[1].trim().split("\n");
  const keys: string[] = [];
  for (const row of rows) {
    const cellMatch = row.match(/^\|\s*`([^`]+)`\s*\|/);
    if (cellMatch) keys.push(cellMatch[1]);
  }
  return keys;
}

afterAll(() => {
  killZ3Threads();
});

describe("Documentation Automated Verification Suite (#395)", () => {
  describe("1. Full-docs TypeScript type-checking (en, ja, zh)", () => {
    it("type-checks all standalone TypeScript code blocks across docs/ with tsc --noEmit and verifies package export subpaths", () => {
      const pkg = JSON.parse(fs.readFileSync(path.resolve(REPO_ROOT, "package.json"), "utf8"));
      const exportSubpaths = new Set<string>(
        Object.keys(pkg.exports).map((k) =>
          k === "." ? "@ohtaman/washi" : `@ohtaman/washi/${k.replace(/^\.\//, "")}`
        )
      );

      const mdFiles = walkMarkdownFiles(DOCS_DIR);
      const standaloneBlocks = extractStandaloneTsBlocks(mdFiles);
      expect(standaloneBlocks.length).toBeGreaterThanOrEqual(150);

      // Verify every @ohtaman/washi* import specifier in docs/ matches package.json exports
      for (const block of standaloneBlocks) {
        const specRe = /from\s+["'](@ohtaman\/washi[^"']*)["']|import\s+["'](@ohtaman\/washi[^"']*)["']/g;
        let m: RegExpExecArray | null;
        while ((m = specRe.exec(block.code)) !== null) {
          const spec = m[1] ?? m[2];
          expect(
            exportSubpaths.has(spec),
            `Invalid package subpath "${spec}" in ${block.file} block #${block.blockIndex}`
          ).toBe(true);
        }
      }

      // Skip browser-only CDN URLs, Vite ?url imports, and illustrative multi-file tutorial imports (e.g. ./cloud-solver.js)
      const typecheckBlocks = standaloneBlocks.filter(
        (b) =>
          !/from\s+["']https?:\/\//.test(b.code) &&
          !/from\s+["'][^"']+\?url["']/.test(b.code) &&
          !/from\s+["'](?:your-|my-)/.test(b.code) &&
          !/(?:from|import)\s+["']\.\/cloud-solver\.js["']/.test(b.code) &&
          !/\/\/\s*no-typecheck/.test(b.code)
      );
      expect(typecheckBlocks.length).toBeGreaterThanOrEqual(140);

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "washi-docs-tsc-"));
      try {
        const fileMap = new Map<string, ExtractedBlock>();
        const generatedFiles: string[] = [];

        for (let i = 0; i < typecheckBlocks.length; i++) {
          const b = typecheckBlocks[i];
          const safeName = `${String(i).padStart(3, "0")}-${b.file.replace(/[^a-zA-Z0-9]+/g, "_")}-b${b.blockIndex}.ts`;
          const outFile = path.join(tmpDir, safeName);
          const rewritten = rewriteWashiImportsForTsc(b.code, tmpDir);
          fs.writeFileSync(outFile, wrapSnippetForTsc(rewritten), "utf8");
          fileMap.set(safeName, b);
          generatedFiles.push(outFile);
        }

        const tsconfigPath = path.join(tmpDir, "tsconfig.json");
        fs.writeFileSync(
          tsconfigPath,
          JSON.stringify(
            {
              compilerOptions: {
                target: "ESNext",
                module: "ESNext",
                moduleResolution: "bundler",
                strict: true,
                noEmit: true,
                skipLibCheck: true,
                allowImportingTsExtensions: true,
                lib: ["ESNext", "DOM"],
                types: ["node"],
                typeRoots: [path.resolve(REPO_ROOT, "node_modules/@types")],
              },
              include: generatedFiles,
            },
            null,
            2
          ),
          "utf8"
        );

        const tscBin = path.resolve(REPO_ROOT, "node_modules/.bin/tsc");
        try {
          execFileSync(tscBin, ["-p", tsconfigPath, "--noEmit"], {
            cwd: REPO_ROOT,
            encoding: "utf8",
            stdio: "pipe",
          });
        } catch (err: unknown) {
          const e = err as { stdout?: string; stderr?: string; message?: string };
          const rawOut = `${e.stdout ?? ""}\n${e.stderr ?? ""}`.trim();
          const annotated = rawOut
            .split("\n")
            .map((line) => {
              for (const [safeName, meta] of fileMap.entries()) {
                if (line.includes(safeName)) {
                  return `[${meta.file} block #${meta.blockIndex}] ${line}`;
                }
              }
              return line;
            })
            .join("\n");
          throw new Error(`TypeScript type-checking failed for docs snippets:\n${annotated}`);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    }, 60_000);
  });

  describe("2. Examples parity (examples/node/*.ts vs docs/{,ja/,zh/}examples/*.md) & live outputs", () => {
    const exampleMappings: Array<{
      slug: string;
      nodeFile: string;
      expectedPatterns: RegExp[];
    }> = [
      {
        slug: "production",
        nodeFile: "examples/node/01-production-planning.ts",
        expectedPatterns: [/Optimal/, /2200/, /Chairs:\s*24/, /Tables:\s*14/],
      },
      {
        slug: "knapsack",
        nodeFile: "examples/node/02-knapsack-problem.ts",
        expectedPatterns: [/Optimal/, /120/, /Camera/, /Drone/, /FirstAid/],
      },
      {
        slug: "portfolio-qp",
        nodeFile: "examples/node/03-portfolio-qp.ts",
        expectedPatterns: [/Optimal/, /0\.014229/],
      },
      {
        slug: "smt-security",
        nodeFile: "examples/node/04-smt-security-rules.ts",
        expectedPatterns: [/Sat/],
      },
      {
        slug: "unsat-core",
        nodeFile: "examples/node/05-unsat-core-diagnosis.ts",
        expectedPatterns: [/Unsat/, /budget_limit/, /rush_required/, /rush_staffing_rule/, /strict_board_budget_cap/],
      },
      {
        slug: "transportation",
        nodeFile: "examples/node/09-transportation-problem.ts",
        expectedPatterns: [/\$880/, /\$940/],
      },
      {
        slug: "diet-sensitivity",
        nodeFile: "examples/node/10-diet-sensitivity.ts",
        expectedPatterns: [/Optimal/, /Oats/],
      },
      {
        slug: "shift-scheduling",
        nodeFile: "examples/node/11-shift-scheduling.ts",
        expectedPatterns: [/Optimal/, /Unsat/],
      },
      {
        slug: "ecommerce-coupons",
        nodeFile: "examples/node/12-ecommerce-coupon-optimizer.ts",
        expectedPatterns: [/Optimal/],
      },
      {
        slug: "vehicle-routing",
        nodeFile: "examples/node/13-vehicle-routing-column-generation.ts",
        expectedPatterns: [/Optimal/, /19/],
      },
      {
        slug: "traveling-salesperson",
        nodeFile: "examples/node/14-traveling-salesperson-benders.ts",
        expectedPatterns: [/Optimal/, /7\.236/],
      },
      {
        slug: "project-scheduling",
        nodeFile: "examples/node/15-project-scheduling-cp.ts",
        expectedPatterns: [/Optimal/, /Unsat/, /rush_ship_deadline/],
      },
    ];

    it("ensures every docs/examples/*.md page links to an existing examples/node/*.ts script and matches across en/ja/zh", () => {
      for (const { slug, nodeFile } of exampleMappings) {
        expect(fs.existsSync(path.resolve(REPO_ROOT, nodeFile))).toBe(true);
        for (const localePrefix of ["", "ja/", "zh/"]) {
          const mdPath = path.resolve(DOCS_DIR, `${localePrefix}examples/${slug}.md`);
          expect(fs.existsSync(mdPath), `Missing localized example doc ${mdPath}`).toBe(true);
          const content = fs.readFileSync(mdPath, "utf8");
          expect(
            content,
            `Expected ${mdPath} to link to ${nodeFile}`
          ).toContain(nodeFile);
          // Every localized example must contain a non-empty <CodeRunner> block
          const snippet = extractCodeRunnerBlock(mdPath);
          expect(snippet.trim().length).toBeGreaterThan(50);
        }
      }
    });

    it("executes all 12 docs/examples/*.md snippets and verifies live outputs match documented numeric/status expectations", async () => {
      for (const { slug, expectedPatterns } of exampleMappings) {
        const mdPath = path.resolve(DOCS_DIR, `examples/${slug}.md`);
        const code = extractCodeRunnerBlock(mdPath);
        const logs = await runSnippetAndCaptureLogs(code);
        const joined = logs.join("\n");
        for (const pattern of expectedPatterns) {
          expect(
            joined,
            `docs/examples/${slug}.md live output did not match ${pattern}:\n${joined}`
          ).toMatch(pattern);
        }
      }
    }, 60_000);

    it("executes corresponding examples/node/*.ts scripts and verifies parity with docs/examples/*.md expectations", async () => {
      const exportedEntrypoints: Record<string, string> = {
        "examples/node/13-vehicle-routing-column-generation.ts": "runCVRP",
        "examples/node/14-traveling-salesperson-benders.ts": "runTSP",
        "examples/node/15-project-scheduling-cp.ts": "runProjectSchedulingCP",
      };

      for (const { slug, nodeFile, expectedPatterns } of exampleMappings) {
        const rawTs = fs.readFileSync(path.resolve(REPO_ROOT, nodeFile), "utf8");
        const stripped = stripTypeScriptTypes(rawTs, { mode: "strip" })
          .replace(/^\s*import\s+[\s\S]*?from\s+["'][^"']+["'];?\s*$/gm, "")
          .replace(/^\s*import\s+["'][^"']+["'];?\s*$/gm, "")
          .replace(/^\s*export\s+(?=(?:async\s+)?function\b|const\b|let\b|class\b)/gm, "")
          .replace(/^\s*(?:const\s+isDirectRun|if\s*\([^\n]*(?:isDirectRun|import\.meta\.url|process\.argv\[1\]))[\s\S]*$/m, "")
          .replace(/^\s*main\(\)\.catch\([\s\S]*$/m, "await main();");

        const entryFn = exportedEntrypoints[nodeFile];
        const runnable = entryFn ? `${stripped}\nawait ${entryFn}();\n` : stripped;

        const logs: string[] = [];
        const scope: Record<string, unknown> = {
          ...Washi,
          HighsSolver: HighsMod.HighsSolver,
          PumpkinSolver: PumpkinMod.PumpkinSolver,
          GLPKSolver: GlpkMod.GLPKSolver,
          registerZ3Solver: Z3Mod.registerZ3Solver,
          console: {
            ...console,
            log: (...args: unknown[]) => logs.push(args.map((a) => String(a)).join(" ")),
            warn: (...args: unknown[]) => logs.push(args.map((a) => String(a)).join(" ")),
            error: (...args: unknown[]) => logs.push(args.map((a) => String(a)).join(" ")),
          },
        };
        const keys = Object.keys(scope);
        const vals = keys.map((k) => scope[k]);
        const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (
          ...args: string[]
        ) => (...vals: unknown[]) => Promise<void>;
        await new AsyncFunction(...keys, runnable)(...vals);

        const joined = logs.join("\n");
        for (const pattern of expectedPatterns) {
          expect(
            joined,
            `${nodeFile} (paired with docs/examples/${slug}.md) live output did not match ${pattern}:\n${joined}`
          ).toMatch(pattern);
        }
      }
    }, 60_000);
  });

  describe("3. Key docs/guide/ & docs/solvers/ live doctest execution", () => {
    it("executes standalone solver guide snippets (highs.md, pumpkin.md, glpk.md, z3.md) and asserts expected outputs", async () => {
      // highs.md LP example (block #1)
      const highsBlocks = extractStandaloneTsBlocks([path.resolve(DOCS_DIR, "solvers/highs.md")]);
      expect(highsBlocks.length).toBeGreaterThanOrEqual(3);
      const highsLpLogs = (await runSnippetAndCaptureLogs(highsBlocks[0].code)).join("\n");
      expect(highsLpLogs).toMatch(/Optimal/);

      // highs.md MIP example (block #2)
      const highsMipLogs = (await runSnippetAndCaptureLogs(highsBlocks[1].code)).join("\n");
      expect(highsMipLogs).toMatch(/Optimal/);

      // highs.md QP example (block #3)
      const highsQpLogs = (await runSnippetAndCaptureLogs(highsBlocks[2].code)).join("\n");
      expect(highsQpLogs).toMatch(/Optimal/);

      // pumpkin.md CP scheduling example (block #1) & unsatCore example (block #2)
      const pumpkinBlocks = extractStandaloneTsBlocks([path.resolve(DOCS_DIR, "solvers/pumpkin.md")]);
      expect(pumpkinBlocks.length).toBeGreaterThanOrEqual(2);
      const pumpkinCpLogs = (await runSnippetAndCaptureLogs(pumpkinBlocks[0].code)).join("\n");
      expect(pumpkinCpLogs).toMatch(/Optimal/);
      const pumpkinCoreLogs = (await runSnippetAndCaptureLogs(pumpkinBlocks[1].code)).join("\n");
      expect(pumpkinCoreLogs).toMatch(/vip_active/);
      expect(pumpkinCoreLogs).toMatch(/vip_seats/);
      expect(pumpkinCoreLogs).toMatch(/room_cap/);

      // glpk.md LP example (block #1)
      const glpkBlocks = extractStandaloneTsBlocks([path.resolve(DOCS_DIR, "solvers/glpk.md")]);
      expect(glpkBlocks.length).toBeGreaterThanOrEqual(1);
      const glpkLogs = (await runSnippetAndCaptureLogs(glpkBlocks[0].code)).join("\n");
      expect(glpkLogs).toMatch(/Optimal/);

      // z3.md SMT + unsatCore examples (blocks #1 & #2)
      const z3Blocks = extractStandaloneTsBlocks([path.resolve(DOCS_DIR, "solvers/z3.md")]);
      expect(z3Blocks.length).toBeGreaterThanOrEqual(2);
      const z3Logs1 = (await runSnippetAndCaptureLogs(z3Blocks[0].code)).join("\n");
      expect(z3Logs1).toMatch(/Optimal/);
      const z3Logs2 = (await runSnippetAndCaptureLogs(z3Blocks[1].code)).join("\n");
      expect(z3Logs2).toMatch(/req_A/);
      expect(z3Logs2).toMatch(/req_B/);
    }, 60_000);

    it("executes standalone guide snippets (variables, expressions, objectives, constraints, constraint-programming, unsat-core)", async () => {
      const guideFiles = [
        "guide/variables.md",
        "guide/expressions.md",
        "guide/objectives.md",
        "guide/constraints.md",
        "guide/constraint-programming.md",
        "guide/unsat-core.md",
      ];
      for (const rel of guideFiles) {
        const blocks = extractStandaloneTsBlocks([path.resolve(DOCS_DIR, rel)]).filter(
          (b) => !/useWorker:\s*true|wasmUrl|z3JsUrl|registerZ3Solver/.test(b.code)
        );
        expect(blocks.length, `Expected executable standalone blocks in ${rel}`).toBeGreaterThan(0);
        for (const b of blocks) {
          await expect(
            runSnippetAndCaptureLogs(b.code),
            `Doctest failed for ${b.file} block #${b.blockIndex}`
          ).resolves.toBeDefined();
        }
      }
    }, 60_000);
  });

  describe("4. Solver option & sensitivity contract verification against implementations", () => {
    it("keeps solver option tables synchronized across en, ja, and zh for highs.md, pumpkin.md, and glpk.md", () => {
      for (const solverPage of ["highs.md", "pumpkin.md", "glpk.md"]) {
        const enKeys = extractOptionKeysFromMarkdownTable(`docs/solvers/${solverPage}`);
        const jaKeys = extractOptionKeysFromMarkdownTable(`docs/ja/solvers/${solverPage}`);
        const zhKeys = extractOptionKeysFromMarkdownTable(`docs/zh/solvers/${solverPage}`);
        expect(enKeys.length, `No option table parsed from docs/solvers/${solverPage}`).toBeGreaterThan(0);
        expect(jaKeys, `ja/${solverPage} option keys drifted from en`).toEqual(enKeys);
        expect(zhKeys, `zh/${solverPage} option keys drifted from en`).toEqual(enKeys);
      }
    });

    it("verifies HiGHS documented options, throwing unsupported options, and populated LP sensitivity fields (dual, slack, reducedCost)", async () => {
      const { Model, expr, maximize } = Washi;
      const m = new Model("HighsContract");
      const x = m.continuous("x", { lb: 0 });
      const y = m.continuous("y", { lb: 0 });
      m.objective(maximize(expr`3 * ${x} + 2 * ${y}`));
      const cap = m.constraint(expr`${x} + ${y} <= 10`, "cap");
      const xLim = m.constraint(expr`${x} <= 6`, "x_lim");

      const status = await m.solve({
        solver: "highs",
        timeLimit: 10,
        relativeGap: 1e-4,
        absoluteGap: 1e-6,
        presolve: "on",
        outputFlag: false,
        relax: false,
        useWorker: false,
        signal: new AbortController().signal,
        onProgress: () => {},
      });
      expect(status).toBe("Optimal");
      expect(m.objectiveValue).toBeCloseTo(26, 6);
      // LP sensitivity fields populated on HiGHS
      expect(cap.dual).toBeCloseTo(2, 6);
      expect(xLim.dual).toBeCloseTo(1, 6);
      expect(cap.slack).toBeCloseTo(0, 6);
      expect(xLim.slack).toBeCloseTo(0, 6);
      expect(x.reducedCost).not.toBeNull();
      expect(y.reducedCost).not.toBeNull();

      // Verify onProgress callback fires on MIP solve
      const mip = new Model("HighsProgressMip");
      const b = mip.binary(12);
      mip.objective(maximize(expr`sum(${b})`));
      mip.constraint(expr`sum(${b}) <= 7`);
      let mipProgressCount = 0;
      const mipStatus = await mip.solve({
        solver: "highs",
        onProgress: () => {
          mipProgressCount++;
        },
      });
      expect(mipStatus).toBe("Optimal");
      expect(mipProgressCount).toBeGreaterThanOrEqual(1);

      // Documented unsupported options on HiGHS must throw
      await expect(m.solve({ solver: "highs", verbose: true } as any)).rejects.toThrow(/verbose|outputFlag/i);
      await expect(m.solve({ solver: "highs", useWorker: true })).rejects.toThrow(/useWorker|Worker/i);
    });

    it("verifies GLPK documented options, throwing unsupported options, and sensitivity contract (dual populated; slack & reducedCost null)", async () => {
      const { Model, expr, maximize } = Washi;
      const m = new Model("GlpkContract");
      const x = m.continuous("x", { lb: 0 });
      const y = m.continuous("y", { lb: 0 });
      m.objective(maximize(expr`3 * ${x} + 2 * ${y}`));
      const cap = m.constraint(expr`${x} + ${y} <= 10`, "cap");
      m.constraint(expr`${x} <= 6`, "x_lim");

      const status = await m.solve({
        solver: "glpk",
        timeLimit: 10,
        relativeGap: 1e-4,
        presolve: "on",
        verbose: false,
        relax: false,
        signal: new AbortController().signal,
        onProgress: () => {},
      });
      expect(status).toBe("Optimal");
      expect(m.objectiveValue).toBeCloseTo(26, 6);
      // GLPK contract: dual populated, slack & reducedCost remain null
      expect(cap.dual).toBeCloseTo(2, 6);
      expect(cap.slack).toBeNull();
      expect(x.reducedCost).toBeNull();

      // Documented unsupported options on GLPK must throw
      await expect(m.solve({ solver: "glpk", outputFlag: true } as any)).rejects.toThrow(/outputFlag|verbose/i);
      await expect(m.solve({ solver: "glpk", absoluteGap: 1e-4 } as any)).rejects.toThrow(/absoluteGap/i);
      await expect(m.solve({ solver: "glpk", threads: 2 } as any)).rejects.toThrow(/threads/i);
      await expect(m.solve({ solver: "glpk", useWorker: true })).rejects.toThrow(/useWorker/i);
    });

    it("verifies Pumpkin documented options, throwing unsupported options/features, and null LP sensitivity / undefined MIP gaps", async () => {
      const { Model, expr, maximize } = Washi;
      const m = new Model("PumpkinContract");
      const x = m.integer("x", { lb: 0, ub: 6 });
      const y = m.integer("y", { lb: 0, ub: 10 });
      m.objective(maximize(expr`3 * ${x} + 2 * ${y}`));
      const cap = m.constraint(expr`${x} + ${y} <= 10`, "cap");

      const status = await m.solve({
        solver: "pumpkin",
        timeLimit: 10,
        useWorker: false,
        signal: new AbortController().signal,
        onProgress: () => {},
      });
      expect(status).toBe("Optimal");
      expect(m.objectiveValue).toBe(26);
      // Pumpkin contract: LP sensitivity null, MIP dual bounds undefined
      expect(cap.dual).toBeNull();
      expect(cap.slack).toBeNull();
      expect(x.reducedCost).toBeNull();
      expect(m.objectiveBound).toBeUndefined();
      expect(m.relativeGap).toBeUndefined();
      expect(m.absoluteGap).toBeUndefined();

      // Documented unsupported options on Pumpkin must throw
      for (const badOpt of [
        { relax: true },
        { presolve: "on" },
        { relativeGap: 0.01 },
        { absoluteGap: 0.01 },
        { threads: 2 },
        { verbose: true },
        { outputFlag: true },
      ]) {
        await expect(m.solve({ solver: "pumpkin", ...badOpt } as any)).rejects.toThrow();
      }
      await expect(m.solve({ solver: "pumpkin", useWorker: true })).rejects.toThrow(/useWorker|Worker/i);
    });

    it("verifies Z3 documented throwing options/features and null LP sensitivity / undefined MIP bounds", async () => {
      const { Model, expr, maximize } = Washi;
      const m = new Model("Z3Contract");
      const x = m.integer("x", { lb: 0, ub: 6 });
      const y = m.integer("y", { lb: 0, ub: 10 });
      m.objective(maximize(expr`3 * ${x} + 2 * ${y}`));
      const cap = m.constraint(expr`${x} + ${y} <= 10`, "cap");

      const status = await m.solve({ solver: "z3" });
      expect(status).toBe("Optimal");
      expect(m.objectiveValue).toBe(26);
      expect(cap.dual).toBeNull();
      expect(cap.slack).toBeNull();
      expect(x.reducedCost).toBeNull();
      expect(m.objectiveBound).toBeUndefined();
      expect(m.relativeGap).toBeUndefined();
      expect(m.absoluteGap).toBeUndefined();

      // Documented unsupported options on Z3 must throw
      for (const badOpt of [
        { timeLimit: 5 },
        { relativeGap: 0.01 },
        { absoluteGap: 0.01 },
        { presolve: "on" },
        { threads: 2 },
        { verbose: true },
        { outputFlag: true },
        { relax: true },
        { useWorker: true },
      ]) {
        await expect(m.solve({ solver: "z3", ...badOpt } as any)).rejects.toThrow();
      }
    });
  });
});
