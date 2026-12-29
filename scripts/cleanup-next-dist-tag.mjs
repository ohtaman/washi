#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC_ID_RE = /^\d+$/;

/**
 * Parse a SemVer 2.0.0 version string.
 * Build metadata is validated and ignored for precedence comparison.
 * @param {string} raw
 */
export function parseSemVer(raw) {
  if (typeof raw !== "string") {
    throw new Error(`Invalid SemVer version: ${JSON.stringify(raw)}`);
  }
  const match = SEMVER_RE.exec(raw);
  if (!match) {
    throw new Error(`Invalid SemVer version: ${JSON.stringify(raw)}`);
  }

  const prerelease = match[4] ? match[4].split(".") : [];
  for (const id of prerelease) {
    if (NUMERIC_ID_RE.test(id) && id.length > 1 && id.startsWith("0")) {
      throw new Error(`Invalid SemVer version (leading zero in prerelease): ${JSON.stringify(raw)}`);
    }
  }

  return {
    major: BigInt(match[1]),
    minor: BigInt(match[2]),
    patch: BigInt(match[3]),
    prerelease,
  };
}

/**
 * Compare two SemVer 2.0.0 version strings according to SemVer 2.0.0 §11.
 * Returns -1 if a < b, 0 if a == b, 1 if a > b.
 * @param {string} a
 * @param {string} b
 */
export function compareSemVer(a, b) {
  const va = parseSemVer(a);
  const vb = parseSemVer(b);

  if (va.major !== vb.major) return va.major < vb.major ? -1 : 1;
  if (va.minor !== vb.minor) return va.minor < vb.minor ? -1 : 1;
  if (va.patch !== vb.patch) return va.patch < vb.patch ? -1 : 1;

  const aPre = va.prerelease;
  const bPre = vb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const idA = aPre[i];
    const idB = bPre[i];
    if (idA === idB) continue;

    const numA = NUMERIC_ID_RE.test(idA);
    const numB = NUMERIC_ID_RE.test(idB);
    if (numA && numB) {
      const bigA = BigInt(idA);
      const bigB = BigInt(idB);
      if (bigA !== bigB) return bigA < bigB ? -1 : 1;
      continue;
    }
    if (numA !== numB) {
      return numA ? -1 : 1;
    }
    return idA < idB ? -1 : 1;
  }

  if (aPre.length === bPre.length) return 0;
  return aPre.length < bPre.length ? -1 : 1;
}

/**
 * Decide whether the npm "next" dist-tag should be removed after publishing.
 * @param {{ npmTag: string, publishedVersion: string, distTags: Record<string, unknown> }} params
 */
export function decideNextDistTagCleanup({ npmTag, publishedVersion, distTags }) {
  if (npmTag !== "latest") {
    return {
      action: "skip",
      reason: `Published dist-tag is "${npmTag}" (not "latest"); skipping "next" dist-tag cleanup.`,
    };
  }

  parseSemVer(publishedVersion);

  if (!distTags || typeof distTags !== "object" || Array.isArray(distTags)) {
    throw new Error(`Invalid dist-tags payload: expected JSON object.`);
  }

  const nextVersion = distTags.next;
  if (nextVersion === undefined || nextVersion === null) {
    return {
      action: "skip",
      reason: 'No next dist-tag is present; nothing to clean up.',
    };
  }

  if (typeof nextVersion !== "string") {
    throw new Error(`Invalid "next" dist-tag value: ${JSON.stringify(nextVersion)}`);
  }

  const comparison = compareSemVer(nextVersion, publishedVersion);
  if (comparison <= 0) {
    return {
      action: "remove",
      nextVersion,
      publishedVersion,
      comparison,
      reason: `Current "next" dist-tag (${nextVersion}) <= published "latest" version (${publishedVersion}).`,
    };
  }

  return {
    action: "keep",
    nextVersion,
    publishedVersion,
    comparison,
    reason: `Current "next" dist-tag (${nextVersion}) > published "latest" version (${publishedVersion}); leaving "next" intact.`,
  };
}

/**
 * Default npm CLI executor.
 * @param {string[]} args
 */
function defaultExecNpm(args) {
  try {
    return execFileSync("npm", args, {
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr = err && typeof err === "object" && "stderr" in err ? String(err.stderr || "") : "";
    const stdout = err && typeof err === "object" && "stdout" in err ? String(err.stdout || "") : "";
    const message = err instanceof Error ? err.message : String(err);
    const details = [message, stderr.trim(), stdout.trim()].filter(Boolean).join("\n");
    throw new Error(`npm ${args.join(" ")} failed:\n${details}`);
  }
}

/**
 * Query npm dist-tags and remove stale "next" dist-tag when appropriate.
 * @param {{
 *   packageName: string,
 *   publishedVersion: string,
 *   npmTag: string,
 *   dryRun?: boolean,
 *   execNpm?: (args: string[]) => string,
 *   log?: (message: string) => void
 * }} options
 */
export function runNextDistTagCleanup({
  packageName,
  publishedVersion,
  npmTag,
  dryRun = false,
  execNpm = defaultExecNpm,
  log = console.log,
}) {
  if (npmTag !== "latest") {
    const reason = `Skipping "next" dist-tag cleanup because published tag is "${npmTag}" (not "latest").`;
    log(dryRun ? `[dry-run] ${reason}` : reason);
    return { action: "skip", mutated: false, reason };
  }

  if (typeof packageName !== "string" || packageName.trim() === "") {
    throw new Error("packageName must be a non-empty string.");
  }
  parseSemVer(publishedVersion);

  const rawJson = execNpm(["view", packageName, "dist-tags", "--json"]);
  let distTags;
  try {
    distTags = JSON.parse(rawJson);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to parse JSON from "npm view ${packageName} dist-tags --json": ${msg}`);
  }

  const decision = decideNextDistTagCleanup({
    npmTag,
    publishedVersion,
    distTags,
  });

  if (decision.action === "skip" || decision.action === "keep") {
    log(dryRun ? `[dry-run] ${decision.reason}` : decision.reason);
    return { ...decision, mutated: false };
  }

  if (dryRun) {
    log(`[dry-run] ${decision.reason} Would run: npm dist-tag rm ${packageName} next`);
    return { ...decision, mutated: false };
  }

  try {
    execNpm(["dist-tag", "rm", packageName, "next"]);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (/\b(E401|E403|401|403|Unauthorized|Forbidden)\b/i.test(msg)) {
      throw new Error(
        `${msg}\n\nHint: Ensure "Allow npm dist-tag" is enabled under ${packageName} Settings -> Trusted Publishers on npmjs.com for .github/workflows/publish-npm.yml.`
      );
    }
    throw err;
  }

  log(
    `Removed stale "next" dist-tag (${decision.nextVersion}) after publishing ${packageName}@${publishedVersion}.`
  );
  return { ...decision, mutated: true };
}

/**
 * Parse CLI arguments.
 * @param {string[]} argv
 */
export function parseCliArgs(argv) {
  let packageName;
  let publishedVersion;
  let npmTag;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--package") {
      packageName = argv[++i];
      if (!packageName) throw new Error("Missing value for --package");
    } else if (arg === "--version") {
      publishedVersion = argv[++i];
      if (!publishedVersion) throw new Error("Missing value for --version");
    } else if (arg === "--tag") {
      npmTag = argv[++i];
      if (!npmTag) throw new Error("Missing value for --tag");
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { packageName, publishedVersion, npmTag, dryRun };
}

function main() {
  const parsed = parseCliArgs(process.argv.slice(2));
  const pkgJsonPath = path.resolve(process.cwd(), "package.json");
  let pkgJson;
  if (!parsed.packageName || !parsed.publishedVersion) {
    pkgJson = JSON.parse(fs.readFileSync(pkgJsonPath, "utf-8"));
  }

  const packageName = parsed.packageName ?? pkgJson.name;
  const publishedVersion = parsed.publishedVersion ?? pkgJson.version;
  const npmTag = parsed.npmTag ?? "latest";

  runNextDistTagCleanup({
    packageName,
    publishedVersion,
    npmTag,
    dryRun: parsed.dryRun,
  });
}

const isDirectExecution =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectExecution) {
  main();
}
