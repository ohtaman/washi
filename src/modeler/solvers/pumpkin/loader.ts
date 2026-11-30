import { getBundledPumpkinWasmUrl } from "./assets.js";
import { createPumpkinRuntime } from "./runtime.js";

export interface PumpkinRuntime {
  check_with_callback: (request_json: string, should_abort?: (() => boolean) | null) => string;
  solve_with_callback: (
    request_json: string,
    on_event?: ((payloadJson: string) => boolean) | null,
    should_abort?: (() => boolean) | null
  ) => string;
  check_json: (request_json: string) => string;
  solve_json: (request_json: string) => string;
}

export type PumpkinWasmBinary = Uint8Array | ArrayBuffer | WebAssembly.Module;

const MAX_CACHED_RUNTIMES = 4;
let customWasmUrl: string | null = null;
let customWasmBinary: Uint8Array | WebAssembly.Module | null = null;
let customWasmBinaryVersion = 0;
const runtimeCache = new Map<string, Promise<PumpkinRuntime>>();
const readyRuntimeKeys = new Set<string>();
let resetEpoch = 0;
let workerResetHook: (() => void) | null = null;

/** Registers an internal callback so updating `wasmUrl` resets any active/idle worker client. */
export function registerPumpkinWorkerResetHook(hook: (() => void) | null): void {
  workerResetHook = hook;
}

function isNodeEnvironment(): boolean {
  return (
    typeof process !== "undefined" &&
    Boolean(process.versions?.node) &&
    process.release?.name === "node"
  );
}

/** Validates standard WASM magic header bytes (`\0asm`). */
export function isValidWasmHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 8 &&
    bytes[0] === 0x00 &&
    bytes[1] === 0x61 &&
    bytes[2] === 0x73 &&
    bytes[3] === 0x6d
  );
}

function isUint8ArrayLike(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]")
  );
}

function isArrayBufferLike(value: unknown): value is ArrayBuffer {
  return (
    value instanceof ArrayBuffer ||
    Object.prototype.toString.call(value) === "[object ArrayBuffer]"
  );
}

function isWasmModuleLike(value: unknown): boolean {
  return (
    typeof WebAssembly !== "undefined" &&
    (value instanceof WebAssembly.Module ||
      Object.prototype.toString.call(value) === "[object WebAssembly.Module]")
  );
}

function normalizePumpkinWasmBinary(
  binary: PumpkinWasmBinary | null
): Uint8Array | WebAssembly.Module | null {
  if (binary === null) {
    return null;
  }
  if (isWasmModuleLike(binary)) {
    return binary as WebAssembly.Module;
  }
  let copy: Uint8Array;
  if (isUint8ArrayLike(binary)) {
    copy = new Uint8Array(binary.byteLength);
    copy.set(new Uint8Array(binary.buffer, binary.byteOffset, binary.byteLength));
  } else if (isArrayBufferLike(binary)) {
    copy = new Uint8Array(binary.slice(0));
  } else {
    throw new Error(
      `Invalid pumpkin.wasm binary: expected Uint8Array, ArrayBuffer, WebAssembly.Module, or null, got ${typeof binary}.`
    );
  }
  if (!isValidWasmHeader(copy)) {
    throw new Error(
      "[WaSHI] Invalid Pumpkin WebAssembly binary: expected at least 8 bytes starting with \\0asm magic header."
    );
  }
  return copy;
}

/**
 * Configure a custom URL (or `file://` URI in Node.js) for `pumpkin.wasm`.
 * Pass `null` to restore WaSHI's bundled WASM binary resolution.
 */
export function setPumpkinWasmUrl(url: string | null): void {
  if (url !== null && typeof url !== "string") {
    throw new Error(`Invalid pumpkin.wasm URL: expected string or null, got ${typeof url}.`);
  }
  if (url === "") {
    throw new Error(
      'Invalid pumpkin.wasm URL: expected non-empty string or null (received empty string "").'
    );
  }
  if (url !== null) {
    if (url === customWasmUrl && customWasmBinary === null) {
      return;
    }
    customWasmUrl = url;
    customWasmBinary = null;
    resetPumpkinLoader();
    return;
  }
  if (customWasmUrl === null) {
    return;
  }
  customWasmUrl = null;
  resetPumpkinLoader();
}

/**
 * Returns the custom `pumpkin.wasm` URL if configured, or `null` when using the bundled WASM binary.
 */
export function getPumpkinWasmUrl(): string | null {
  return customWasmUrl;
}

/**
 * Configure raw `pumpkin.wasm` bytes or a compiled `WebAssembly.Module` for fetch-free loading
 * in CSP-restricted environments. Pass `null` to clear the inline binary.
 */
export function setPumpkinWasmBinary(binary: PumpkinWasmBinary | null): void {
  const normalized = normalizePumpkinWasmBinary(binary);
  if (normalized === null) {
    if (customWasmBinary === null) {
      return;
    }
    customWasmBinary = null;
    resetPumpkinLoader();
    return;
  }
  customWasmBinary = normalized;
  customWasmUrl = null;
  customWasmBinaryVersion++;
  resetPumpkinLoader();
}

/**
 * Returns the configured `pumpkin.wasm` binary or `WebAssembly.Module` if set, or `null`.
 */
export function getPumpkinWasmBinary(): Uint8Array | WebAssembly.Module | null {
  return customWasmBinary;
}

/**
 * Resolves the effective `pumpkin.wasm` URL used in browser and worker environments.
 */
export function resolvePumpkinWasmUrl(): string {
  return customWasmUrl ?? getBundledPumpkinWasmUrl();
}

/**
 * Reset cached WASM runtime state so the next solve/check re-fetches and re-instantiates `pumpkin.wasm`.
 */
export function resetPumpkinLoader(): void {
  resetEpoch++;
  runtimeCache.clear();
  readyRuntimeKeys.clear();
  workerResetHook?.();
}

type PumpkinLoadTarget =
  | { kind: "url"; url: string | null; key: string }
  | { kind: "binary"; binary: Uint8Array | WebAssembly.Module; key: string };

function resolveLoadTarget(overrideWasmUrl?: string | null): PumpkinLoadTarget {
  if (overrideWasmUrl !== undefined) {
    const url = normalizeCustomWasmUrl(overrideWasmUrl);
    return { kind: "url", url, key: url ?? "__bundled__" };
  }
  if (customWasmBinary !== null) {
    return {
      kind: "binary",
      binary: customWasmBinary,
      key: `__binary__:${customWasmBinaryVersion}`,
    };
  }
  return { kind: "url", url: customWasmUrl, key: customWasmUrl ?? "__bundled__" };
}

/**
 * Returns `true` when an instantiated main-thread Pumpkin WASM runtime is cached for the resolved target.
 */
export function isPumpkinRuntimeCached(overrideWasmUrl?: string | null): boolean {
  const target = resolveLoadTarget(overrideWasmUrl);
  return readyRuntimeKeys.has(target.key);
}

/**
 * Determines whether Pumpkin should default to running in a browser Web Worker.
 */
export function shouldUseWorker(): boolean {
  if (typeof Worker === "undefined" || typeof window === "undefined") {
    return false;
  }
  // Node/test Worker polyfills often attach Node-specific prototype methods like `unref`
  if (typeof (Worker.prototype as { unref?: unknown }).unref === "function") {
    return false;
  }
  const effectiveOrigin =
    typeof window.origin === "string"
      ? window.origin
      : (() => {
          try {
            return window.location?.origin;
          } catch {
            return undefined;
          }
        })();
  return Boolean(effectiveOrigin && effectiveOrigin !== "null" && !effectiveOrigin.startsWith("file:"));
}

async function fetchValidatedWasmBytes(url: string): Promise<Uint8Array> {
  if (typeof fetch !== "function") {
    throw new Error(
      `[WaSHI] Global fetch() is unavailable to load Pumpkin WebAssembly from "${url}"; no CDN fallback is attempted.`
    );
  }

  let response: Response;
  try {
    response = await fetch(url);
  } catch (err) {
    throw new Error(
      `[WaSHI] Failed to fetch pumpkin.wasm from "${url}" (no CDN fallback is attempted): ${
        err instanceof Error ? err.message : String(err)
      }. Ensure pumpkin.wasm is hosted cleanly or call setPumpkinWasmUrl(url).`
    );
  }

  if (!response.ok) {
    throw new Error(
      `[WaSHI] Failed to fetch pumpkin.wasm from "${url}": HTTP ${response.status} ${response.statusText}; no CDN fallback is attempted.`
    );
  }

  const contentType = response.headers?.get("content-type")?.toLowerCase() ?? "";
  if (contentType.includes("text/html")) {
    throw new Error(
      `[WaSHI] Invalid response while loading pumpkin.wasm from "${url}": received HTML ("${contentType}") instead of a WebAssembly binary; no CDN fallback is attempted.`
    );
  }

  const buffer = await response.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  if (!isValidWasmHeader(bytes)) {
    throw new Error(
      `[WaSHI] Invalid WebAssembly binary loaded from "${url}": expected \\0asm magic header; no CDN fallback is attempted.`
    );
  }
  return bytes;
}

function normalizeCustomWasmUrl(overrideWasmUrl?: string | null): string | null {
  if (overrideWasmUrl === undefined) {
    return customWasmUrl;
  }
  if (overrideWasmUrl !== null && typeof overrideWasmUrl !== "string") {
    throw new Error(
      `Invalid pumpkin.wasm URL: expected string or null, got ${typeof overrideWasmUrl}.`
    );
  }
  if (overrideWasmUrl === "") {
    throw new Error(
      'Invalid pumpkin.wasm URL: expected non-empty string or null (received empty string "").'
    );
  }
  return overrideWasmUrl;
}

async function loadWasmBytes(targetCustomUrl: string | null): Promise<Uint8Array> {
  if (targetCustomUrl !== null) {
    if (isNodeEnvironment() && targetCustomUrl.startsWith("file://")) {
      const { readPumpkinWasmFileUrl } = await import("./node-runtime.js");
      const bytes = await readPumpkinWasmFileUrl(new URL(targetCustomUrl));
      if (!isValidWasmHeader(bytes)) {
        throw new Error(
          `[WaSHI] Invalid WebAssembly binary at "${targetCustomUrl}": expected \\0asm magic header.`
        );
      }
      return bytes;
    }
    return fetchValidatedWasmBytes(targetCustomUrl);
  }

  if (isNodeEnvironment() && typeof window === "undefined") {
    const { readBundledPumpkinWasmBytes } = await import("./node-runtime.js");
    const bytes = await readBundledPumpkinWasmBytes();
    if (!isValidWasmHeader(bytes)) {
      throw new Error(
        `[WaSHI] Bundled pumpkin.wasm on disk has an invalid WebAssembly magic header.`
      );
    }
    return bytes;
  }

  return fetchValidatedWasmBytes(getBundledPumpkinWasmUrl());
}

/**
 * Loads and caches an isolated Pumpkin WebAssembly runtime per target URL without any CDN fallback.
 */
export async function loadPumpkinRuntime(overrideWasmUrl?: string | null): Promise<PumpkinRuntime> {
  const target = resolveLoadTarget(overrideWasmUrl);
  const targetKey = target.key;

  const cached = runtimeCache.get(targetKey);
  if (cached) {
    runtimeCache.delete(targetKey);
    runtimeCache.set(targetKey, cached);
    return cached;
  }

  const capturedEpoch = resetEpoch;
  let pending: Promise<PumpkinRuntime> | null = null;
  pending = (async () => {
    try {
      const wasmInput =
        target.kind === "binary" ? target.binary : await loadWasmBytes(target.url);
      const rt = await createPumpkinRuntime(wasmInput);
      if (resetEpoch === capturedEpoch && runtimeCache.get(targetKey) === pending) {
        readyRuntimeKeys.add(targetKey);
      }
      return rt;
    } catch (err) {
      if (resetEpoch === capturedEpoch) {
        readyRuntimeKeys.delete(targetKey);
        if (runtimeCache.get(targetKey) === pending) {
          runtimeCache.delete(targetKey);
        }
      }
      if (
        target.kind === "url" &&
        target.url !== null &&
        err instanceof Error &&
        err.message.includes("Invalid Pumpkin WebAssembly module")
      ) {
        throw new Error(
          `[WaSHI] Invalid Pumpkin WebAssembly module loaded from "${target.url}" (${err.message}); no CDN fallback is attempted.`
        );
      }
      throw err;
    }
  })();

  while (runtimeCache.size >= MAX_CACHED_RUNTIMES) {
    const oldestKey = runtimeCache.keys().next().value;
    if (oldestKey === undefined) break;
    runtimeCache.delete(oldestKey);
    readyRuntimeKeys.delete(oldestKey);
  }
  runtimeCache.set(targetKey, pending);
  return pending;
}
