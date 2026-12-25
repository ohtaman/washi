import { describe, it, expect } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import {
  parseSemVer,
  compareSemVer,
  decideNextDistTagCleanup,
  runNextDistTagCleanup,
  parseCliArgs,
} from "../scripts/cleanup-next-dist-tag.mjs";

const REPO_ROOT = process.cwd();

interface WorkflowStep {
  name: string;
  id?: string;
  if?: string;
  run?: string;
  env?: Record<string, string>;
}

function extractWorkflowConcurrency(yamlText: string): {
  group?: string;
  cancelInProgress?: string;
} {
  const match = yamlText.match(/^concurrency:\s*\n((?:[ \t]+.*\n?)*)/m);
  if (!match) return {};
  const block = match[1];
  const group = block.match(/^\s+group:\s*(.+?)\s*$/m)?.[1];
  const cancelInProgress = block.match(/^\s+cancel-in-progress:\s*(.+?)\s*$/m)?.[1];
  return { group, cancelInProgress };
}

function extractWorkflowSteps(yamlText: string): WorkflowStep[] {
  const stepsIdx = yamlText.indexOf("\n    steps:\n");
  if (stepsIdx === -1) throw new Error("Could not find steps section in workflow");
  const lines = yamlText.slice(stepsIdx + "\n    steps:\n".length).split(/\r?\n/);
  const steps: WorkflowStep[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const stepStart = line.match(/^      - name:\s*(.+?)\s*$/);
    if (!stepStart) {
      i++;
      continue;
    }

    const step: WorkflowStep = { name: stepStart[1] };
    i++;

    while (i < lines.length && !lines[i].startsWith("      - ")) {
      const l = lines[i];
      const idMatch = l.match(/^        id:\s*(.+?)\s*$/);
      const ifMatch = l.match(/^        if:\s*(.+?)\s*$/);
      const runSingleMatch = l.match(/^        run:\s*(.+?)\s*$/);
      if (idMatch) {
        step.id = idMatch[1];
        i++;
      } else if (ifMatch) {
        step.if = ifMatch[1];
        i++;
      } else if (l.trim() === "env:") {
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

function createFakeNpmEnv(distTagsPayload: Record<string, string>) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "washi-fake-npm-"));
  const logFile = path.join(tmpDir, "npm-invocations.jsonl");
  const fakeNpmPath = path.join(tmpDir, "npm");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(args) + "\\n");
if (args[0] === "view" && args[2] === "dist-tags") {
  process.stdout.write(${JSON.stringify(JSON.stringify(distTagsPayload))});
  process.exit(0);
}
if (args[0] === "dist-tag" && args[1] === "rm") {
  process.exit(0);
}
process.stderr.write("Unexpected fake npm call: " + args.join(" ") + "\\n");
process.exit(1);
`;
  fs.writeFileSync(fakeNpmPath, script, { mode: 0o755 });

  return {
    tmpDir,
    logFile,
    pathEnv: `${tmpDir}${path.delimiter}${process.env.PATH ?? ""}`,
    readInvocations(): string[][] {
      if (!fs.existsSync(logFile)) return [];
      return fs
        .readFileSync(logFile, "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    },
    cleanup() {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    },
  };
}

describe("SemVer 2.0.0 parsing and precedence", () => {
  it("parses release, prerelease, and build metadata versions", () => {
    expect(parseSemVer("0.10.0")).toEqual({
      major: 0n,
      minor: 10n,
      patch: 0n,
      prerelease: [],
    });
    expect(parseSemVer("0.10.0-rc.1")).toEqual({
      major: 0n,
      minor: 10n,
      patch: 0n,
      prerelease: ["rc", "1"],
    });
    expect(parseSemVer("1.2.3-beta.11+exp.sha.5114f85")).toEqual({
      major: 1n,
      minor: 2n,
      patch: 3n,
      prerelease: ["beta", "11"],
    });
  });

  it("rejects invalid SemVer strings", () => {
    for (const invalid of [
      "",
      "v0.10.0",
      "0.10",
      "01.2.3",
      "1.02.3",
      "1.2.03",
      "1.2.3-01",
      "1.2.3-",
      "1.2.3+",
      "1.2.3-rc..1",
      "1.2.3+build..1",
      "not-a-version",
    ]) {
      expect(() => parseSemVer(invalid), `expected "${invalid}" to throw`).toThrow(
        /Invalid SemVer/i
      );
    }
  });

  it("follows the SemVer 2.0.0 precedence order", () => {
    const ordered = [
      "0.9.9",
      "0.10.0-rc.1",
      "0.10.0-rc.2",
      "0.10.0-rc.10",
      "0.10.0",
      "0.10.1",
      "0.11.0-rc.1",
      "1.0.0-alpha",
      "1.0.0-alpha.1",
      "1.0.0-alpha.beta",
      "1.0.0-beta",
      "1.0.0-beta.2",
      "1.0.0-beta.11",
      "1.0.0-rc.1",
      "1.0.0",
    ];

    for (let i = 0; i < ordered.length; i++) {
      expect(compareSemVer(ordered[i], ordered[i])).toBe(0);
      for (let j = i + 1; j < ordered.length; j++) {
        expect(
          compareSemVer(ordered[i], ordered[j]),
          `expected ${ordered[i]} < ${ordered[j]}`
        ).toBeLessThan(0);
        expect(
          compareSemVer(ordered[j], ordered[i]),
          `expected ${ordered[j]} > ${ordered[i]}`
        ).toBeGreaterThan(0);
      }
    }
  });

  it("compares numeric prerelease identifiers lower than non-numeric and ignores build metadata", () => {
    expect(compareSemVer("1.0.0-1", "1.0.0-alpha")).toBeLessThan(0);
    expect(compareSemVer("1.0.0-alpha", "1.0.0-1")).toBeGreaterThan(0);
    expect(compareSemVer("0.10.0+build.1", "0.10.0+build.2")).toBe(0);
    expect(compareSemVer("0.10.0-rc.1+a", "0.10.0-rc.1+b")).toBe(0);
  });
});

describe("decideNextDistTagCleanup", () => {
  it("skips when the published dist-tag is not latest", () => {
    const decision = decideNextDistTagCleanup({
      npmTag: "next",
      publishedVersion: "0.10.0-rc.2",
      distTags: { latest: "0.9.0", next: "0.10.0-rc.1" },
    });
    expect(decision.action).toBe("skip");
    expect(decision.reason).toMatch(/latest/i);
  });

  it("skips when no next dist-tag exists", () => {
    const decision = decideNextDistTagCleanup({
      npmTag: "latest",
      publishedVersion: "0.10.0",
      distTags: { latest: "0.10.0" },
    });
    expect(decision.action).toBe("skip");
    expect(decision.reason).toMatch(/no next dist-tag/i);
  });

  it("removes stale next dist-tag when next < publishedVersion (e.g. 0.10.0-rc.1 < 0.10.0)", () => {
    const decision = decideNextDistTagCleanup({
      npmTag: "latest",
      publishedVersion: "0.10.0",
      distTags: { latest: "0.10.0", next: "0.10.0-rc.1" },
    });
    expect(decision.action).toBe("remove");
    expect(decision.nextVersion).toBe("0.10.0-rc.1");
  });

  it("removes next dist-tag when next == publishedVersion (next <= latest)", () => {
    const decision = decideNextDistTagCleanup({
      npmTag: "latest",
      publishedVersion: "0.10.0",
      distTags: { latest: "0.10.0", next: "0.10.0" },
    });
    expect(decision.action).toBe("remove");
    expect(decision.nextVersion).toBe("0.10.0");
  });

  it("keeps next dist-tag when next > publishedVersion (e.g. patch 0.10.1 while 0.11.0-rc.1 is on next)", () => {
    const decision = decideNextDistTagCleanup({
      npmTag: "latest",
      publishedVersion: "0.10.1",
      distTags: { latest: "0.10.1", next: "0.11.0-rc.1" },
    });
    expect(decision.action).toBe("keep");
    expect(decision.nextVersion).toBe("0.11.0-rc.1");
  });

  it("throws when distTags.next is not a valid SemVer string", () => {
    expect(() =>
      decideNextDistTagCleanup({
        npmTag: "latest",
        publishedVersion: "0.10.0",
        distTags: { latest: "0.10.0", next: "not-a-semver" },
      })
    ).toThrow(/Invalid SemVer/i);
  });
});

describe("runNextDistTagCleanup", () => {
  it("runs npm dist-tag rm when next <= latest and dryRun is false", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const logs: string[] = [];

    const result = runNextDistTagCleanup({
      packageName: "@ohtaman/washi",
      publishedVersion: "0.10.0",
      npmTag: "latest",
      dryRun: false,
      execNpm(args: string[]) {
        calls.push({ cmd: "npm", args });
        if (args[0] === "view") {
          return JSON.stringify({ latest: "0.10.0", next: "0.10.0-rc.1" });
        }
        return "";
      },
      log(msg: string) {
        logs.push(msg);
      },
    });

    expect(result.action).toBe("remove");
    expect(result.mutated).toBe(true);
    expect(calls).toEqual([
      { cmd: "npm", args: ["view", "@ohtaman/washi", "dist-tags", "--json"] },
      { cmd: "npm", args: ["dist-tag", "rm", "@ohtaman/washi", "next"] },
    ]);
    expect(logs.join("\n")).toMatch(/Removed stale "next" dist-tag/i);
  });

  it("does not mutate npm when dryRun is true, and prints planned removal decision", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const logs: string[] = [];

    const result = runNextDistTagCleanup({
      packageName: "@ohtaman/washi",
      publishedVersion: "0.10.0",
      npmTag: "latest",
      dryRun: true,
      execNpm(args: string[]) {
        calls.push({ cmd: "npm", args });
        if (args[0] === "view") {
          return JSON.stringify({ latest: "0.9.0", next: "0.10.0-rc.1" });
        }
        throw new Error("Should not mutate during dryRun");
      },
      log(msg: string) {
        logs.push(msg);
      },
    });

    expect(result.action).toBe("remove");
    expect(result.mutated).toBe(false);
    expect(calls).toEqual([
      { cmd: "npm", args: ["view", "@ohtaman/washi", "dist-tags", "--json"] },
    ]);
    expect(logs.join("\n")).toMatch(/\[dry-run\]/i);
    expect(logs.join("\n")).toMatch(/npm dist-tag rm @ohtaman\/washi next/);
  });

  it("leaves next untouched when next > publishedVersion", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];
    const logs: string[] = [];

    const result = runNextDistTagCleanup({
      packageName: "@ohtaman/washi",
      publishedVersion: "0.10.1",
      npmTag: "latest",
      dryRun: false,
      execNpm(args: string[]) {
        calls.push({ cmd: "npm", args });
        return JSON.stringify({ latest: "0.10.1", next: "0.11.0-rc.1" });
      },
      log(msg: string) {
        logs.push(msg);
      },
    });

    expect(result.action).toBe("keep");
    expect(result.mutated).toBe(false);
    expect(calls).toEqual([
      { cmd: "npm", args: ["view", "@ohtaman/washi", "dist-tags", "--json"] },
    ]);
    expect(logs.join("\n")).toMatch(/0\.11\.0-rc\.1/);
  });

  it("skips querying npm altogether when npmTag is not latest", () => {
    const calls: Array<{ cmd: string; args: string[] }> = [];

    const result = runNextDistTagCleanup({
      packageName: "@ohtaman/washi",
      publishedVersion: "0.11.0-rc.1",
      npmTag: "next",
      dryRun: false,
      execNpm(args: string[]) {
        calls.push({ cmd: "npm", args });
        return "{}";
      },
      log() {},
    });

    expect(result.action).toBe("skip");
    expect(result.mutated).toBe(false);
    expect(calls).toEqual([]);
  });

  it("includes an actionable Trusted Publishers hint if npm dist-tag rm fails with 401/403", () => {
    expect(() =>
      runNextDistTagCleanup({
        packageName: "@ohtaman/washi",
        publishedVersion: "0.10.0",
        npmTag: "latest",
        dryRun: false,
        execNpm(args: string[]) {
          if (args[0] === "view") {
            return JSON.stringify({ latest: "0.10.0", next: "0.10.0-rc.1" });
          }
          throw new Error("npm error code E401\nnpm error 401 Unauthorized");
        },
        log() {},
      })
    ).toThrow(/Allow npm dist-tag/);
  });

  it("parses CLI arguments cleanly", () => {
    expect(
      parseCliArgs([
        "--package",
        "@ohtaman/washi",
        "--version",
        "0.10.0",
        "--tag",
        "latest",
        "--dry-run",
      ])
    ).toEqual({
      packageName: "@ohtaman/washi",
      publishedVersion: "0.10.0",
      npmTag: "latest",
      dryRun: true,
    });
  });

  it("exits 0 via CLI when --tag next is passed without invoking npm", () => {
    const scriptPath = path.join(REPO_ROOT, "scripts/cleanup-next-dist-tag.mjs");
    const stdout = execFileSync(
      process.execPath,
      [scriptPath, "--package", "@ohtaman/washi", "--version", "0.11.0-rc.1", "--tag", "next"],
      { encoding: "utf-8" }
    );
    expect(stdout).toMatch(/Skipping/i);
  });
});

describe("publish-npm.yml and CONTRIBUTING.md integration", () => {
  const workflowPath = path.join(REPO_ROOT, ".github/workflows/publish-npm.yml");
  const workflowSource = fs.readFileSync(workflowPath, "utf-8");
  const steps = extractWorkflowSteps(workflowSource);
  const byName = (name: string) => {
    const step = steps.find((s) => s.name === name);
    if (!step) throw new Error(`Missing workflow step: ${name}`);
    return step;
  };

  it("serializes publish and dist-tag cleanup runs via workflow concurrency without cancelling in-progress releases", () => {
    const concurrency = extractWorkflowConcurrency(workflowSource);
    expect(concurrency.group).toBe("publish-npm");
    expect(concurrency.cancelInProgress).toBe("false");
  });

  it("upgrades npm CLI to >= 11.21.0 for OIDC dist-tag support", () => {
    const upgradeStep = steps.find((s) => s.name.startsWith("Upgrade npm CLI"));
    expect(upgradeStep?.run).toMatch(/npm install --global npm@\^11\.21\.0/);
  });

  it("executes the Determine npm dist-tag workflow step to emit version and tag outputs", () => {
    const determineStep = byName("Determine npm dist-tag");
    expect(determineStep.id).toBe("npm_tag");
    expect(determineStep.run).toBeTruthy();

    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf-8")) as {
      version: string;
    };
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "washi-gh-out-"));
    const outFile = path.join(tmpDir, "github_output.txt");
    try {
      execFileSync("bash", ["-euo", "pipefail", "-c", determineStep.run!], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          GITHUB_OUTPUT: outFile,
          RELEASE_TAG: `v${pkg.version}`,
          IS_PRERELEASE: "false",
        },
        encoding: "utf-8",
      });
      const outputs = Object.fromEntries(
        fs
          .readFileSync(outFile, "utf-8")
          .trim()
          .split("\n")
          .map((line) => line.split("=", 2))
      );
      expect(outputs.version).toBe(pkg.version);
      expect(outputs.tag).toBe(pkg.version.includes("-") ? "next" : "latest");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("executes the dry-run cleanup workflow step with a fake npm and never mutates dist-tags", () => {
    const dryRunStep = byName("Clean up stale next dist-tag (Dry Run)");
    expect(dryRunStep.if).toBe(
      "github.event_name == 'workflow_dispatch' && inputs.dry_run && steps.npm_tag.outputs.tag == 'latest'"
    );
    expect(dryRunStep.env).toEqual({
      NPM_TAG: "${{ steps.npm_tag.outputs.tag }}",
      PKG_VERSION: "${{ steps.npm_tag.outputs.version }}",
    });

    const fakeNpm = createFakeNpmEnv({ latest: "0.10.0", next: "0.10.0-rc.1" });
    try {
      const stdout = execFileSync("bash", ["-euo", "pipefail", "-c", dryRunStep.run!], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PATH: fakeNpm.pathEnv,
          NPM_TAG: "latest",
          PKG_VERSION: "0.10.0",
        },
        encoding: "utf-8",
      });

      expect(stdout).toMatch(/\[dry-run\]/i);
      expect(stdout).toMatch(/npm dist-tag rm @ohtaman\/washi next/);
      expect(fakeNpm.readInvocations()).toEqual([
        ["view", "@ohtaman/washi", "dist-tags", "--json"],
      ]);
    } finally {
      fakeNpm.cleanup();
    }
  });

  it("executes the live cleanup workflow step: removes stale next (<= latest) and preserves newer next (> latest)", () => {
    const liveStep = byName("Clean up stale next dist-tag");
    expect(liveStep.if).toBe(
      "((github.event_name == 'release' && startsWith(github.event.release.tag_name, 'v')) || (github.event_name == 'workflow_dispatch' && !inputs.dry_run)) && steps.npm_tag.outputs.tag == 'latest'"
    );
    expect(liveStep.env).toEqual({
      NPM_TAG: "${{ steps.npm_tag.outputs.tag }}",
      PKG_VERSION: "${{ steps.npm_tag.outputs.version }}",
    });

    // Case 1: stale next (0.10.0-rc.1 < 0.10.0) -> must remove next
    const staleNpm = createFakeNpmEnv({ latest: "0.10.0", next: "0.10.0-rc.1" });
    try {
      const stdout = execFileSync("bash", ["-euo", "pipefail", "-c", liveStep.run!], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PATH: staleNpm.pathEnv,
          NPM_TAG: "latest",
          PKG_VERSION: "0.10.0",
        },
        encoding: "utf-8",
      });
      expect(stdout).toMatch(/Removed stale "next" dist-tag/i);
      expect(staleNpm.readInvocations()).toEqual([
        ["view", "@ohtaman/washi", "dist-tags", "--json"],
        ["dist-tag", "rm", "@ohtaman/washi", "next"],
      ]);
    } finally {
      staleNpm.cleanup();
    }

    // Case 2: newer next (0.11.0-rc.1 > 0.10.1) -> must NOT remove next
    const newerNpm = createFakeNpmEnv({ latest: "0.10.1", next: "0.11.0-rc.1" });
    try {
      const stdout = execFileSync("bash", ["-euo", "pipefail", "-c", liveStep.run!], {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          PATH: newerNpm.pathEnv,
          NPM_TAG: "latest",
          PKG_VERSION: "0.10.1",
        },
        encoding: "utf-8",
      });
      expect(stdout).toMatch(/leaving "next" intact/i);
      expect(newerNpm.readInvocations()).toEqual([
        ["view", "@ohtaman/washi", "dist-tags", "--json"],
      ]);
    } finally {
      newerNpm.cleanup();
    }
  });

  it("documents the required Allow npm dist-tag Trusted Publishers setting in CONTRIBUTING.md", () => {
    const contributing = fs.readFileSync(
      path.join(REPO_ROOT, "CONTRIBUTING.md"),
      "utf-8"
    );
    expect(contributing).toContain("Allow npm dist-tag");
    expect(contributing).toContain("Trusted Publishers");
    expect(contributing).toContain("publish-npm.yml");
  });
});
