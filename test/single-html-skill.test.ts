import { describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { fileURLToPath, pathToFileURL } from "node:url";
import { execFileSync } from "node:child_process";
import { chromium } from "playwright";
import { build as viteBuild, type Plugin } from "vite";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const skillPath = path.join(repoRoot, "skills/washi/references/single-html.md");

interface PackageJsonShape {
  files?: string[];
  bin?: Record<string, string>;
  exports?: Record<string, unknown>;
  scripts?: Record<string, string>;
}

function extractTaggedBlock(markdown: string, tag: string): string {
  const escapedTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const pattern = new RegExp(
    `<!--\\s*${escapedTag}\\s*-->[\\s\\S]*?\`\`\`[a-zA-Z0-9_-]*\\n([\\s\\S]*?)\\n\`\`\``,
  );
  const match = markdown.match(pattern);
  if (!match?.[1]) {
    throw new Error(`Missing tagged code block "${tag}" in ${skillPath}`);
  }
  return match[1];
}

function testSingleFileHtmlPlugin(): Plugin {
  return {
    name: "test-inline-js-css-singlefile",
    enforce: "post",
    generateBundle: {
      order: "post",
      handler(_options, bundle) {
      const htmlAsset = bundle["index.html"];
      if (!htmlAsset || htmlAsset.type !== "asset" || typeof htmlAsset.source !== "string") {
        return;
      }
      let html = htmlAsset.source;

      for (const [fileName, item] of Object.entries(bundle)) {
        if (fileName.endsWith(".css") && item.type === "asset") {
          const cssText = typeof item.source === "string"
            ? item.source
            : Buffer.from(item.source).toString("utf8");
          const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          html = html.replace(
            new RegExp(`<link[^>]*href=["'](?:\\.?\\/)?${escaped}["'][^>]*>`, "i"),
            () => `<style>${cssText.replaceAll("</style", "<\\/style")}</style>`,
          );
          delete bundle[fileName];
        } else if (fileName.endsWith(".js") && item.type === "chunk" && item.isEntry) {
          const escaped = fileName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          html = html.replace(
            new RegExp(`<script[^>]*src=["'](?:\\.?\\/)?${escaped}["'][^>]*><\\/script>`, "i"),
            () => `<script type="module">${item.code.replaceAll("</script", "<\\/script")}</script>`,
          );
          delete bundle[fileName];
        }
      }

      htmlAsset.source = html;
      },
    },
  };
}

describe("washi single-html reference guide", () => {
  it("provides unified single-html reference guide, guardrails, packaging, and synced doc cross-links", () => {
    expect(existsSync(skillPath), "skills/washi/references/single-html.md must exist").toBe(true);
    expect(
      existsSync(path.join(repoRoot, "skills/washi-single-html/SKILL.md")),
      "standalone skills/washi-single-html/SKILL.md must be removed after unifying under skills/washi",
    ).toBe(false);
    const skillText = readFileSync(skillPath, "utf8");

    expect(skillText).not.toMatch(/^---\n[\s\S]*?\n---\n/);
    expect(skillText).toMatch(/^# WaSHI Single-File Offline HTML App Guide\b/m);

    // Core technical guardrails for offline file:// builds
    expect(skillText).toContain("vite-plugin-singlefile");
    expect(skillText).toContain("DecompressionStream");
    expect(skillText).toContain("readAsDataURL");
    expect(skillText).toContain("useWorker: false");
    expect(skillText).toContain("COOP");
    expect(skillText).toContain("COEP");
    expect(skillText).toContain("Z3");
    expect(skillText).toContain("SharedArrayBuffer");

    // Package.json must ship the unified skill + reference and NOT expose custom washi-pack CLI/exports
    const pkg = JSON.parse(readFileSync(path.join(repoRoot, "package.json"), "utf8")) as PackageJsonShape;
    expect(pkg.files ?? []).toContain("skills/washi/SKILL.md");
    expect(pkg.files ?? []).toContain("skills/washi/references/single-html.md");
    expect(pkg.files ?? []).not.toContain("skills/washi-single-html/SKILL.md");
    expect(pkg.bin?.["washi-pack"]).toBeUndefined();
    expect(pkg.exports?.["./single-html"]).toBeUndefined();
    expect(pkg.scripts?.["build:single-html"]).toBeUndefined();

    // Synced docs and core skill cross-link the unified reference guide
    const coreSkill = readFileSync(path.join(repoRoot, "skills/washi/SKILL.md"), "utf8");
    const aiAgents = readFileSync(path.join(repoRoot, "docs/getting-started/ai-agents.md"), "utf8");
    const runtimesEn = readFileSync(path.join(repoRoot, "docs/getting-started/runtimes.md"), "utf8");
    const runtimesJa = readFileSync(path.join(repoRoot, "docs/ja/getting-started/runtimes.md"), "utf8");
    const runtimesZh = readFileSync(path.join(repoRoot, "docs/zh/getting-started/runtimes.md"), "utf8");

    expect(coreSkill).toContain("references/single-html.md");
    expect(aiAgents).toContain("skills/washi/references/single-html.md");
    expect(runtimesEn).toContain("skills/washi/references/single-html.md");
    expect(runtimesJa).toContain("skills/washi/references/single-html.md");
    expect(runtimesZh).toContain("skills/washi/references/single-html.md");
  });

  it("extracts valid TypeScript hydration helpers and builds a single-file offline HTML app with KaTeX and WaSHI", async () => {
    const skillText = readFileSync(skillPath, "utf8");
    const vitePluginJs = extractTaggedBlock(skillText, "washi-single-html:vite-plugin");
    const runtimeHelperTs = extractTaggedBlock(skillText, "washi-single-html:runtime-helper");

    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "washi-single-html-skill-"));
    try {
      mkdirSync(path.join(tmpDir, "src"), { recursive: true });
      const pluginPath = path.join(tmpDir, "vite-washi-offline.mjs");
      const helperPath = path.join(tmpDir, "src/washi-offline.ts");
      writeFileSync(pluginPath, vitePluginJs, "utf8");
      writeFileSync(helperPath, runtimeHelperTs, "utf8");

      // 1. Strictly type-check and compile extracted runtime helper TypeScript snippet via repo's tsc
      const compiledDir = path.join(tmpDir, "compiled");
      const dtsShimPath = path.join(tmpDir, "src/washi-shims.d.ts");
      writeFileSync(
        dtsShimPath,
        `declare module "@ohtaman/washi/solvers/highs" {
  export function setHighsWasmUrl(url: string | null): void;
}
declare module "@ohtaman/washi/solvers/pumpkin" {
  export function setPumpkinWasmUrl(url: string | null): void;
}
`,
        "utf8",
      );
      const tsconfigPath = path.join(tmpDir, "tsconfig.helper.json");
      writeFileSync(
        tsconfigPath,
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            lib: ["ES2022", "DOM"],
            module: "ESNext",
            moduleResolution: "bundler",
            strict: true,
            skipLibCheck: true,
            rootDir: path.join(tmpDir, "src"),
            outDir: compiledDir,
          },
          files: [dtsShimPath, helperPath],
        }),
        "utf8",
      );
      const tscBin = path.join(repoRoot, "node_modules/.bin/tsc");
      try {
        execFileSync(tscBin, ["-p", tsconfigPath], { encoding: "utf8", stdio: "pipe" });
      } catch (err) {
        const execErr = err as { stdout?: string; stderr?: string };
        throw new Error(`tsc failed:\n${execErr.stdout ?? ""}\n${execErr.stderr ?? ""}`);
      }

      // 2. Unit-test inflateGzipBase64ToBytes + bytesToWasmDataUrl with gzipped WASM header
      const compiledJs = readFileSync(path.join(compiledDir, "washi-offline.js"), "utf8");
      const helperTestMjs = path.join(tmpDir, "helper-test.mjs");
      writeFileSync(
        helperTestMjs,
        compiledJs
          .replace(/import\s+\{[^}]*\}\s+from\s+["']@ohtaman\/washi\/solvers\/highs["'];?/, "const setHighsWasmUrl = () => {};")
          .replace(/import\s+\{[^}]*\}\s+from\s+["']@ohtaman\/washi\/solvers\/pumpkin["'];?/, "const setPumpkinWasmUrl = () => {};"),
        "utf8",
      );

      const helperMod = (await import(pathToFileURL(helperTestMjs).href)) as {
        inflateGzipBase64ToBytes: (b64: string) => Promise<Uint8Array>;
        bytesToWasmDataUrl: (bytes: Uint8Array) => Promise<string>;
      };

      const { gzipSync } = await import("node:zlib");
      const rawSample = new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]); // \0asm v1
      const b64Gz = gzipSync(rawSample).toString("base64");
      const inflated = await helperMod.inflateGzipBase64ToBytes(b64Gz);
      expect(Array.from(inflated)).toEqual(Array.from(rawSample));

      const prevFileReader = globalThis.FileReader;
      class MockFileReader {
        result: string | ArrayBuffer | null = null;
        error: DOMException | null = null;
        onload: (() => void) | null = null;
        onerror: (() => void) | null = null;
        readAsDataURL(blob: Blob): void {
          void blob.arrayBuffer().then((buf) => {
            const b64 = Buffer.from(buf).toString("base64");
            this.result = `data:${blob.type || "application/octet-stream"};base64,${b64}`;
            this.onload?.();
          });
        }
      }
      globalThis.FileReader = MockFileReader as unknown as typeof FileReader;
      try {
        const dataUrl = await helperMod.bytesToWasmDataUrl(inflated);
        expect(dataUrl).toBe(`data:application/wasm;base64,${Buffer.from(rawSample).toString("base64")}`);
      } finally {
        globalThis.FileReader = prevFileReader;
      }

      // 3. Build a real single-file HTML combining @ohtaman/washi + katex via Vite
      writeFileSync(
        path.join(tmpDir, "index.html"),
        `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8" /><title>WaSHI Offline Test</title></head>
  <body>
    <div id="app">Loading...</div>
    <script type="module" src="/src/main.ts"></script>
  </body>
</html>
`,
        "utf8",
      );
      writeFileSync(
        path.join(tmpDir, "src/main.ts"),
        `import katex from "katex";
import "katex/dist/katex.min.css";
import { Model, expr, maximize } from "@ohtaman/washi";
import { hydrateOfflineWashiSolvers } from "./washi-offline";

async function main() {
  await hydrateOfflineWashiSolvers(["highs", "pumpkin"]);

  const lp = new Model({ name: "lp" });
  const x = lp.continuous("x", { lb: 0, ub: 4 });
  const y = lp.continuous("y", { lb: 0, ub: 6 });
  lp.constraint(expr\`\${x} + \${y} <= 7\`, "cap");
  lp.objective(maximize(expr\`3 * \${x} + 2 * \${y}\`));
  const lpStatus = await lp.solve({ useWorker: false });
  const lpReport = lp.verify();

  const cp = new Model({ name: "cp" });
  const a = cp.integer("a", { lb: 1, ub: 3 });
  const b = cp.integer("b", { lb: 1, ub: 3 });
  cp.constraint(a.ne(b), "distinct");
  cp.constraint(expr\`\${a} + \${b} == 5\`, "sum");
  const cpRes = await cp.check({ solver: "pumpkin", useWorker: false });
  const cpReport = cp.verify();

  const unsat = new Model({ name: "unsat" });
  const u = unsat.integer("u", { lb: 0, ub: 1 });
  unsat.constraint(expr\`\${u} == 1\`, "must_be_one");
  unsat.constraint(expr\`\${u} == 0\`, "must_be_zero");
  const unsatRes = await unsat.check({ solver: "pumpkin", useWorker: false });

  const mathHtml = katex.renderToString("\\\\max\\\\; 3x + 2y");
  const root = document.getElementById("app");
  if (root) {
    root.innerHTML = \`<div id="math">\${mathHtml}</div>\`;
    const katexRendered = Boolean(root.querySelector("#math .katex"));
    const outEl = document.createElement("pre");
    outEl.id = "out";
    outEl.textContent = JSON.stringify({
      origin: window.origin,
      katexRendered,
      lpStatus,
      lpObjective: lp.objectiveValue,
      lpX: x.value,
      lpY: y.value,
      lpValid: lpReport.valid,
      cpStatus: cpRes.status,
      cpA: a.value,
      cpB: b.value,
      cpValid: cpReport.valid,
      unsatStatus: unsatRes.status,
      unsatCore: unsatRes.unsatCore ?? [],
    });
    root.appendChild(outEl);
  }
}
void main();
`,
        "utf8",
      );

      const pluginModule = (await import(pathToFileURL(pluginPath).href)) as {
        washiSingleHtmlWasmPlugin: (opts?: { wasmDir?: string; solvers?: Array<"highs" | "pumpkin"> }) => Plugin;
      };

      await viteBuild({
        root: tmpDir,
        logLevel: "silent",
        resolve: {
          alias: [
            { find: "@ohtaman/washi/solvers/highs", replacement: path.join(repoRoot, "src/modeler/solvers/highs.ts") },
            { find: "@ohtaman/washi/solvers/pumpkin", replacement: path.join(repoRoot, "src/modeler/solvers/pumpkin.ts") },
            { find: "@ohtaman/washi", replacement: path.join(repoRoot, "src/index.ts") },
            { find: "katex/dist/katex.min.css", replacement: path.join(repoRoot, "node_modules/katex/dist/katex.min.css") },
            { find: "katex", replacement: path.join(repoRoot, "node_modules/katex/dist/katex.mjs") },
          ],
        },
        plugins: [
          pluginModule.washiSingleHtmlWasmPlugin({
            wasmDir: path.join(repoRoot, "public/solvers"),
            solvers: ["highs", "pumpkin"],
          }),
          testSingleFileHtmlPlugin(),
        ],
        build: {
          outDir: "dist",
          emptyOutDir: true,
          assetsInlineLimit: 100_000_000,
          cssCodeSplit: false,
          minify: true,
          rolldownOptions: {
            output: {
              codeSplitting: false,
            },
          },
        },
      });

      const outDir = path.join(tmpDir, "dist");
      const files = readdirSync(outDir);
      const assetFiles = existsSync(path.join(outDir, "assets")) ? readdirSync(path.join(outDir, "assets")) : [];
      expect({ files, assetFiles }).toEqual({ files: ["index.html"], assetFiles: [] });

      const htmlBytes = readFileSync(path.join(outDir, "index.html"));
      expect(htmlBytes.byteLength).toBeLessThan(5 * 1024 * 1024);

      const html = htmlBytes.toString("utf8");
      // Raw WASM must NOT be statically inlined as uncompressed Base64 in JS; only gzipped payloads in #washi-wasm-*-gz
      expect(html).not.toContain("data:application/wasm;base64,");
      // Check injected compressed WASM blocks match source WASM byte-for-byte
      const highsMatch = html.match(/<script[^>]*id=["']washi-wasm-highs-gz["'][^>]*>([\s\S]*?)<\/script>/);
      const pumpkinMatch = html.match(/<script[^>]*id=["']washi-wasm-pumpkin-gz["'][^>]*>([\s\S]*?)<\/script>/);
      expect(highsMatch?.[1]).toBeTruthy();
      expect(pumpkinMatch?.[1]).toBeTruthy();

      expect(gunzipSync(Buffer.from(highsMatch![1].trim(), "base64"))).toEqual(
        readFileSync(path.join(repoRoot, "public/solvers/highs.wasm")),
      );
      expect(gunzipSync(Buffer.from(pumpkinMatch![1].trim(), "base64"))).toEqual(
        readFileSync(path.join(repoRoot, "public/solvers/pumpkin.wasm")),
      );

      // Must contain KaTeX CSS/font data URIs (inlined third-party library) and no external URLs in HTML/tags
      expect(html).toContain(".katex");
      expect(html).not.toMatch(/<(?:script|link|img)[^>]+(?:src|href)=["']https?:\/\//i);

      // 4. Execute the generated single-file HTML over file:// in headless Chromium and verify solver results
      const browser = await chromium.launch({
        ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH
          ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH }
          : {}),
        headless: true,
        args: ["--no-sandbox", "--disable-setuid-sandbox"],
      });
      try {
        const page = await browser.newPage();
        const externalRequests: string[] = [];
        const consoleErrors: string[] = [];
        const pageErrors: string[] = [];

        page.on("request", (req) => {
          const url = req.url();
          if (/^https?:\/\//i.test(url)) {
            externalRequests.push(url);
          }
        });
        page.on("console", (msg) => {
          if (msg.type() === "error") {
            consoleErrors.push(msg.text());
          }
        });
        page.on("pageerror", (err) => {
          pageErrors.push(err.message);
        });

        await page.goto(pathToFileURL(path.join(outDir, "index.html")).href, {
          waitUntil: "load",
        });
        await page.waitForSelector("#out", { timeout: 30_000 });

        const outText = await page.textContent("#out");
        expect(outText).toBeTruthy();
        const parsed = JSON.parse(outText!) as {
          origin: string;
          katexRendered: boolean;
          lpStatus: string;
          lpObjective: number;
          lpX: number;
          lpY: number;
          lpValid: boolean;
          cpStatus: string;
          cpA: number;
          cpB: number;
          cpValid: boolean;
          unsatStatus: string;
          unsatCore: string[];
        };

        expect(externalRequests).toEqual([]);
        expect(consoleErrors).toEqual([]);
        expect(pageErrors).toEqual([]);
        expect(parsed.origin).toBe("null");
        expect(parsed.katexRendered).toBe(true);

        // Independent analytical optimum: max 3x + 2y s.t. x+y<=7, 0<=x<=4, 0<=y<=6 => (4, 3) = 18
        expect(parsed.lpStatus).toBe("Optimal");
        expect(parsed.lpObjective).toBeCloseTo(18, 6);
        expect(parsed.lpX).toBeCloseTo(4, 6);
        expect(parsed.lpY).toBeCloseTo(3, 6);
        expect(parsed.lpValid).toBe(true);

        // Pumpkin CP assignment: a, b in {1, 2, 3}, a != b, a + b == 5 => (2, 3) or (3, 2)
        expect(parsed.cpStatus).toBe("Sat");
        expect(parsed.cpValid).toBe(true);
        expect([1, 2, 3]).toContain(parsed.cpA);
        expect([1, 2, 3]).toContain(parsed.cpB);
        expect(parsed.cpA).not.toBe(parsed.cpB);
        expect(parsed.cpA + parsed.cpB).toBe(5);

        // Pumpkin Unsat conflict diagnosis over file://
        expect(parsed.unsatStatus).toBe("Unsat");
        expect(parsed.unsatCore).toContain("must_be_one");
        expect(parsed.unsatCore).toContain("must_be_zero");
      } finally {
        await browser.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 90_000);
});
