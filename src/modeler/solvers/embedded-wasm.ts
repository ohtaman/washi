export type EmbeddedWasmSolver = "highs" | "pumpkin";

/**
 * Compatibility identifiers derived from `highs.config.json` / `pumpkin.config.json`
 * (`${version}:${wasmSha256.slice(0, 16)}:${runtimeSha256.slice(0, 16)}`).
 * Build scripts verify these match the on-disk WASM and runtime glue at build time.
 */
export const HIGHS_EMBEDDED_WASM_COMPAT_ID = "v1.16.0:d1c2cb62726e24a7:2bd77844c41e9c91";
export const PUMPKIN_EMBEDDED_WASM_COMPAT_ID = "0.5.0:fc7ddaf3ae17fcc8:ea94cc1b794de550";

export interface EmbeddedWasmProvider {
  readonly solver: EmbeddedWasmSolver;
  readonly compatId: string;
  readonly getBytes: () => Uint8Array;
}

export type LatchedDefaultWasmSource =
  | { readonly kind: "embedded"; readonly bytes: Uint8Array }
  | { readonly kind: "url" };

const latchedSources: Record<EmbeddedWasmSolver, LatchedDefaultWasmSource | null> = {
  highs: null,
  pumpkin: null,
};

export function getEmbeddedWasmCompatId(solver: EmbeddedWasmSolver): string {
  return solver === "highs" ? HIGHS_EMBEDDED_WASM_COMPAT_ID : PUMPKIN_EMBEDDED_WASM_COMPAT_ID;
}

export function getEmbeddedWasmSymbolKey(solver: EmbeddedWasmSolver): symbol {
  return Symbol.for(`washi.embeddedWasm.${solver}.${getEmbeddedWasmCompatId(solver)}`);
}

function isUint8ArrayLike(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array ||
    (ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === "[object Uint8Array]")
  );
}

function validateEmbeddedWasmBytes(
  solver: EmbeddedWasmSolver,
  rawBytes: unknown,
  sourceLabel: string
): Uint8Array {
  if (!isUint8ArrayLike(rawBytes)) {
    throw new Error(`[WaSHI] Invalid ${solver} ${sourceLabel}: expected Uint8Array.`);
  }
  const copy = new Uint8Array(rawBytes.byteLength);
  copy.set(new Uint8Array(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength));
  if (
    copy.byteLength < 8 ||
    copy[0] !== 0x00 ||
    copy[1] !== 0x61 ||
    copy[2] !== 0x73 ||
    copy[3] !== 0x6d
  ) {
    throw new Error(
      `[WaSHI] Invalid ${solver} ${sourceLabel}: expected at least 8 bytes starting with \\0asm magic header.`
    );
  }
  return copy;
}

function readRegisteredEmbeddedWasmProvider(solver: EmbeddedWasmSolver): Uint8Array | null {
  const expectedCompatId = getEmbeddedWasmCompatId(solver);
  const key = getEmbeddedWasmSymbolKey(solver);
  const raw = (globalThis as Record<PropertyKey, unknown>)[key];
  if (raw === undefined) {
    return null;
  }
  if (typeof raw !== "object" || raw === null) {
    throw new Error(
      `[WaSHI] Invalid embedded WASM pack registered for ${solver} (${expectedCompatId}).`
    );
  }
  const candidate = raw as Partial<EmbeddedWasmProvider>;
  if (
    candidate.solver !== solver ||
    candidate.compatId !== expectedCompatId ||
    typeof candidate.getBytes !== "function"
  ) {
    throw new Error(
      `[WaSHI] Invalid embedded WASM pack registered for ${solver} (${expectedCompatId}).`
    );
  }
  const rawBytes = candidate.getBytes();
  return validateEmbeddedWasmBytes(solver, rawBytes, "embedded inline WASM binary");
}

/**
 * Selects and permanently latches the default WASM source ("embedded" or "url") on first use.
 * Subsequent calls always return the latched choice even if an inline pack is loaded later.
 */
export function latchDefaultWasmSource(solver: EmbeddedWasmSolver): LatchedDefaultWasmSource {
  const existing = latchedSources[solver];
  if (existing !== null) {
    return existing;
  }
  const bytes = readRegisteredEmbeddedWasmProvider(solver);
  const selected: LatchedDefaultWasmSource =
    bytes !== null ? { kind: "embedded", bytes } : { kind: "url" };
  latchedSources[solver] = selected;
  return selected;
}

/**
 * Peeks at the already-latched default WASM source without triggering latching.
 */
export function peekLatchedDefaultWasmSource(
  solver: EmbeddedWasmSolver
): LatchedDefaultWasmSource | null {
  return latchedSources[solver];
}

/**
 * Binds embedded WASM bytes sent to a Web Worker when the Worker starts.
 * No-ops if the Worker has already latched a default WASM source.
 */
export function bindWorkerEmbeddedWasm(solver: EmbeddedWasmSolver, rawBytes: unknown): void {
  const copy = validateEmbeddedWasmBytes(solver, rawBytes, "worker embedded WASM binary");
  if (latchedSources[solver] === null) {
    latchedSources[solver] = { kind: "embedded", bytes: copy };
  }
}
