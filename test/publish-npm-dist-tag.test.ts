import { describe, it, expect } from "vitest";
import fs from "node:fs";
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
  it("wires live and dry-run next dist-tag cleanup steps into publish-npm.yml", () => {
    const workflow = fs.readFileSync(
      path.join(REPO_ROOT, ".github/workflows/publish-npm.yml"),
      "utf-8"
    );

    expect(workflow).toContain("npm install --global npm@^11.21.0");
    expect(workflow).toContain('echo "version=${PKG_VERSION}" >> "$GITHUB_OUTPUT"');
    expect(workflow).toContain("scripts/cleanup-next-dist-tag.mjs");
    expect(workflow).toMatch(
      /Clean up stale next dist-tag \(Dry Run\)[\s\S]*?if:\s*github\.event_name == 'workflow_dispatch' && inputs\.dry_run && steps\.npm_tag\.outputs\.tag == 'latest'[\s\S]*?--dry-run/
    );
    expect(workflow).toMatch(
      /Clean up stale next dist-tag\n\s+if:\s*\(\(github\.event_name == 'release' && startsWith\(github\.event\.release\.tag_name, 'v'\)\) \|\| \(github\.event_name == 'workflow_dispatch' && !inputs\.dry_run\)\) && steps\.npm_tag\.outputs\.tag == 'latest'/
    );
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
