import { describe, it, expect, afterEach } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const REPO_ROOT = process.cwd();
const WORKFLOW_PATH = path.join(REPO_ROOT, ".github/workflows/context7-refresh.yml");
const CONFIG_PATH = path.join(REPO_ROOT, "context7.json");

interface WorkflowStep {
  name: string;
  env?: Record<string, string>;
  run?: string;
}

function extractWorkflowSteps(yamlText: string): WorkflowStep[] {
  const stepsIdx = yamlText.indexOf("\n    steps:\n");
  if (stepsIdx === -1) throw new Error("Could not find steps section in workflow");
  const lines = yamlText.slice(stepsIdx + "\n    steps:\n".length).split(/\r?\n/);
  const steps: WorkflowStep[] = [];
  let i = 0;

  while (i < lines.length) {
    const stepStart = lines[i].match(/^      - name:\s*(.+?)\s*$/);
    if (!stepStart) {
      i++;
      continue;
    }

    const step: WorkflowStep = { name: stepStart[1] };
    i++;

    while (i < lines.length && !lines[i].startsWith("      - ")) {
      const l = lines[i];
      const runSingleMatch = l.match(/^        run:\s*(.+?)\s*$/);
      if (l.trim() === "env:") {
        step.env = {};
        i++;
        while (i < lines.length && lines[i].startsWith("          ")) {
          const kv = lines[i].match(/^          ([^:]+):\s*(.*?)\s*$/);
          if (kv) step.env[kv[1]] = kv[2];
          i++;
        }
      } else if (runSingleMatch && runSingleMatch[1] === "|") {
        const blockLines: string[] = [];
        i++;
        while (i < lines.length && (lines[i].startsWith("          ") || lines[i].trim() === "")) {
          blockLines.push(lines[i].startsWith("          ") ? lines[i].slice(10) : "");
          i++;
        }
        step.run = blockLines.join("\n").trimEnd();
      } else if (runSingleMatch) {
        step.run = runSingleMatch[1];
        i++;
      } else {
        i++;
      }
    }

    steps.push(step);
  }

  return steps;
}

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

interface FakeCurlSpec {
  httpCode?: string;
  responseBody?: string;
  exitCode?: number;
  stderr?: string;
}

interface RecordedCurlCall {
  args: string[];
}

function createFakeCurlEnv(spec: FakeCurlSpec) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "washi-fake-curl-"));
  tempDirs.push(tmpDir);
  const logFile = path.join(tmpDir, "curl-invocations.jsonl");
  const fakeCurlPath = path.join(tmpDir, "curl");

  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ args }) + "\\n");
const spec = ${JSON.stringify(spec)};
if (spec.stderr) {
  process.stderr.write(spec.stderr);
}
if (spec.exitCode && spec.exitCode !== 0) {
  process.exit(spec.exitCode);
}
const outIdx = args.indexOf("-o");
if (outIdx !== -1 && args[outIdx + 1]) {
  fs.writeFileSync(args[outIdx + 1], spec.responseBody ?? "");
} else if (spec.responseBody) {
  process.stdout.write(spec.responseBody);
}
const writeOutIdx = args.indexOf("-w");
if (writeOutIdx !== -1 && args[writeOutIdx + 1]) {
  const rendered = args[writeOutIdx + 1].replace("%{http_code}", spec.httpCode ?? "200");
  process.stdout.write(rendered);
}
process.exit(0);
`;
  fs.writeFileSync(fakeCurlPath, script, { mode: 0o755 });

  return {
    pathEnv: `${tmpDir}${path.delimiter}${process.env.PATH ?? ""}`,
    readInvocations(): RecordedCurlCall[] {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as RecordedCurlCall);
    },
  };
}

function getRefreshStep(): WorkflowStep {
  const yaml = fs.readFileSync(WORKFLOW_PATH, "utf8");
  const steps = extractWorkflowSteps(yaml);
  const refreshStep = steps.find((s) => s.name === "Refresh Context7 documentation");
  if (!refreshStep?.run) {
    throw new Error("Could not find 'Refresh Context7 documentation' step with run script");
  }
  return refreshStep;
}

describe("Context7 refresh workflow (.github/workflows/context7-refresh.yml)", () => {
  it("configures release, push-to-main docs/skills paths, workflow_dispatch, concurrency, and safe secret env passing", () => {
    const yaml = fs.readFileSync(WORKFLOW_PATH, "utf8");
    expect(yaml).toMatch(/release:\s*\n\s+types:\s*\[published\]/);
    expect(yaml).toMatch(/push:\s*\n\s+branches:\s*\n\s+-\s*main/);
    expect(yaml).toContain("README.md");
    expect(yaml).toContain("docs/**");
    expect(yaml).toContain("skills/**");
    expect(yaml).toContain("context7.json");
    expect(yaml).toContain("workflow_dispatch:");
    expect(yaml).toMatch(/permissions:\s*\n\s+contents:\s*read/);
    expect(yaml).toMatch(/concurrency:\s*\n\s+group:\s*context7-refresh\s*\n\s+cancel-in-progress:\s*false/);
    expect(yaml).toContain("startsWith(github.event.release.tag_name, 'v')");

    const step = getRefreshStep();
    expect(step.env?.CONTEXT7_API_KEY).toBe("${{ secrets.CONTEXT7_API_KEY }}");
    expect(step.env?.GITHUB_REPOSITORY).toBe("${{ github.repository }}");
    // Secrets must be passed via env, never interpolated directly in shell text
    expect(step.run).not.toContain("${{");
  });

  it("skips gracefully without invoking curl when CONTEXT7_API_KEY is unset or empty", () => {
    const step = getRefreshStep();
    const fakeCurl = createFakeCurlEnv({ httpCode: "200" });

    for (const apiKeyValue of [undefined, ""]) {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: fakeCurl.pathEnv,
        GITHUB_REPOSITORY: "ohtaman/washi",
      };
      if (apiKeyValue === undefined) {
        delete env.CONTEXT7_API_KEY;
      } else {
        env.CONTEXT7_API_KEY = apiKeyValue;
      }

      const result = spawnSync("bash", ["-c", step.run!], { env, encoding: "utf8" });
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/skipping/i);
      expect(fakeCurl.readInvocations()).toHaveLength(0);
    }
  });

  it("sends POST /api/v1/refresh with Bearer token and libraryName payload and succeeds on HTTP 200", () => {
    const step = getRefreshStep();
    const token = "ctx7sk_test_secret_token_12345";
    const fakeCurl = createFakeCurlEnv({
      httpCode: "200",
      responseBody: '{"message":"Refresh started successfully"}',
    });

    const result = spawnSync("bash", ["-c", step.run!], {
      env: {
        ...process.env,
        PATH: fakeCurl.pathEnv,
        CONTEXT7_API_KEY: token,
        GITHUB_REPOSITORY: "ohtaman/washi",
      },
      encoding: "utf8",
    });

    expect(result.status).toBe(0);
    expect(result.stdout).toContain("Refresh started successfully");
    expect(result.stdout).not.toContain(token);
    expect(result.stderr).not.toContain(token);

    const calls = fakeCurl.readInvocations();
    expect(calls).toHaveLength(1);
    const args = calls[0].args;
    expect(args).toContain("POST");
    expect(args).toContain("https://context7.com/api/v1/refresh");
    expect(args).toContain("Content-Type: application/json");
    expect(args).toContain(`Authorization: Bearer ${token}`);

    const dataIdx = args.indexOf("-d");
    expect(dataIdx).toBeGreaterThan(-1);
    expect(JSON.parse(args[dataIdx + 1])).toEqual({ libraryName: "/ohtaman/washi" });
  });

  it("fails with non-zero status on HTTP 4xx/5xx responses without leaking the API key", () => {
    const step = getRefreshStep();
    const token = "ctx7sk_do_not_leak_me";

    for (const [httpCode, responseBody] of [
      ["401", '{"error":"invalid_api_key","message":"Invalid API key"}'],
      ["429", '{"error":"rate_limit_exceeded","message":"Rate limit exceeded"}'],
      ["500", '{"error":"internal_error","message":"Server error"}'],
    ]) {
      const fakeCurl = createFakeCurlEnv({ httpCode, responseBody });
      const result = spawnSync("bash", ["-c", step.run!], {
        env: {
          ...process.env,
          PATH: fakeCurl.pathEnv,
          CONTEXT7_API_KEY: token,
          GITHUB_REPOSITORY: "ohtaman/washi",
        },
        encoding: "utf8",
      });

      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`HTTP ${httpCode}`);
      expect(result.stderr).toContain(responseBody);
      expect(result.stdout).not.toContain(token);
      expect(result.stderr).not.toContain(token);
    }
  });

  it("fails with non-zero status when curl exits with a transport error", () => {
    const step = getRefreshStep();
    const fakeCurl = createFakeCurlEnv({
      exitCode: 7,
      stderr: "curl: (7) Failed to connect\n",
    });

    const result = spawnSync("bash", ["-c", step.run!], {
      env: {
        ...process.env,
        PATH: fakeCurl.pathEnv,
        CONTEXT7_API_KEY: "ctx7sk_dummy",
        GITHUB_REPOSITORY: "ohtaman/washi",
      },
      encoding: "utf8",
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Failed to connect");
  });

  it("fails without invoking curl when GITHUB_REPOSITORY is missing", () => {
    const step = getRefreshStep();
    const fakeCurl = createFakeCurlEnv({ httpCode: "200" });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      PATH: fakeCurl.pathEnv,
      CONTEXT7_API_KEY: "ctx7sk_dummy",
    };
    delete env.GITHUB_REPOSITORY;

    const result = spawnSync("bash", ["-c", step.run!], { env, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(fakeCurl.readInvocations()).toHaveLength(0);
  });
});

describe("Context7 repository configuration (context7.json)", () => {
  it("defines valid schema, existing folders, localized/build exclusions, and concise agent rules", () => {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    const cfg = JSON.parse(raw) as {
      $schema: string;
      projectTitle: string;
      description: string;
      folders: string[];
      excludeFolders: string[];
      excludeFiles: string[];
      rules: string[];
    };

    expect(cfg.$schema).toBe("https://context7.com/schema/context7.json");
    expect(cfg.projectTitle.length).toBeGreaterThan(0);
    expect(cfg.projectTitle.length).toBeLessThanOrEqual(100);
    expect(cfg.description.length).toBeGreaterThan(0);
    expect(cfg.description.length).toBeLessThanOrEqual(500);

    expect(cfg.folders).toEqual(expect.arrayContaining(["docs", "skills"]));
    for (const folder of cfg.folders) {
      expect(fs.existsSync(path.join(REPO_ROOT, folder))).toBe(true);
    }

    expect(cfg.excludeFolders).toEqual(
      expect.arrayContaining(["docs/ja", "docs/zh", "docs/.vitepress", "docs/public", "examples/web-demo", "test", "dist"]),
    );
    expect(cfg.excludeFiles).toEqual(
      expect.arrayContaining(["README-ja.md", "README-zh-CN.md", "CHANGELOG.md", "AGENTS.md"]),
    );
    expect(cfg.rules.length).toBeGreaterThanOrEqual(3);
  });
});
