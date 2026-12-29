/**
 * Directly compiled HiGHS WebAssembly Driver & C API Wrapper.
 *
 * Provides a type-safe, zero-dependency interface to official ERGO-Code/HiGHS
 * via its native C API (highs_c_api.h), eliminating third-party npm wrappers.
 */

export interface HighsEmscriptenModule {
  cwrap(name: string, returnType: string | null, argTypes: string[]): (...args: any[]) => any;
  ccall(name: string, returnType: string | null, argTypes: string[], args: any[]): any;
  getValue(ptr: number, type: string): number;
  setValue(ptr: number, val: number, type: string): void;
  UTF8ToString(ptr: number): string;
  stringToUTF8(str: string, ptr: number, maxBytesToWrite: number): void;
  addFunction(fn: (...args: any[]) => any, signature: string): number;
  removeFunction(ptr: number): void;
  _malloc(size: number): number;
  _free(ptr: number): void;
  FS?: {
    writeFile(path: string, data: string | Uint8Array, opts?: any): void;
    unlink(path: string): void;
    readFile(path: string, opts?: any): Uint8Array | string;
  };
  HEAPF64?: Float64Array;
  HEAP32?: Int32Array;
  HEAPU8?: Uint8Array;
  HEAP8?: Int8Array;
  wasmMemory?: WebAssembly.Memory;
}

export interface CreateHiGHSOptions {
  locateFile?: (path: string, prefix?: string) => string;
  wasmBinary?: ArrayBuffer | Uint8Array;
  instantiateWasm?: (imports: any, successCallback: (instance: any) => void) => any;
  noFSInit?: boolean;
  print?: (text: string) => void;
  printErr?: (text: string) => void;
}

export interface HighsSolutionColumn {
  Index: number;
  Name: string;
  Primal: number;
  Dual: number;
  Type?: string;
}

export interface HighsSolutionRow {
  Index: number;
  Name?: string;
  Primal?: number;
  Dual?: number;
}

export interface HighsSolutionResult {
  Status: string;
  StatusCode: number;
  ObjectiveValue: number;
  Columns: Record<string, HighsSolutionColumn>;
  Rows?: HighsSolutionRow[];
  PrimalSolutionStatus?: number;
  DualSolutionStatus?: number;
  HasPrimalSolution?: boolean;
  IsMip?: boolean;
  ObjectiveOffsetApplied?: boolean;
}

/**
 * Binary model payload passed directly to `Highs_passModel` (bypassing LP text serialization).
 */
export interface HighsBinaryModelPayload {
  numCol: number;
  numRow: number;
  numNz: number;
  qNumNz: number;
  aFormat: number;
  qFormat: number;
  sense: number;
  offset: number;
  colCost: Float64Array;
  colLower: Float64Array;
  colUpper: Float64Array;
  rowLower: Float64Array;
  rowUpper: Float64Array;
  aStart: Int32Array;
  aIndex: Int32Array;
  aValue: Float64Array;
  qStart: Int32Array;
  qIndex: Int32Array;
  qValue: Float64Array;
  integrality: Int32Array | null;
}

export interface HighsBasis {
  colStatus: Int32Array;
  rowStatus: Int32Array;
}

export interface HighsDualRayResult {
  hasDualRay: boolean;
  dualRayValue: Float64Array;
}

export interface HighsPrimalRayResult {
  hasPrimalRay: boolean;
  primalRayValue: Float64Array;
}

function getWasmBuffer(module: HighsEmscriptenModule): ArrayBufferLike | null {
  return module.wasmMemory
    ? module.wasmMemory.buffer
    : module.HEAPF64
      ? module.HEAPF64.buffer
      : module.HEAP8?.buffer ?? null;
}

function allocFloat64(
  module: HighsEmscriptenModule,
  values: ArrayLike<number> | null | undefined
): number {
  if (!values || values.length <= 0) {
    return 0;
  }
  const ptr = module._malloc(values.length * 8);
  const buffer = getWasmBuffer(module);
  if (buffer) {
    new Float64Array(buffer, ptr, values.length).set(values);
  } else {
    for (let i = 0; i < values.length; i++) {
      module.setValue(ptr + i * 8, values[i], "double");
    }
  }
  return ptr;
}

function allocInt32(
  module: HighsEmscriptenModule,
  values: ArrayLike<number> | null | undefined
): number {
  if (!values || values.length <= 0) {
    return 0;
  }
  const ptr = module._malloc(values.length * 4);
  const buffer = getWasmBuffer(module);
  if (buffer) {
    new Int32Array(buffer, ptr, values.length).set(values);
  } else {
    for (let i = 0; i < values.length; i++) {
      module.setValue(ptr + i * 4, values[i], "i32");
    }
  }
  return ptr;
}

function extractFloat64Array(
  module: HighsEmscriptenModule,
  ptr: number,
  length: number
): Float64Array {
  if (length <= 0 || !ptr) {
    return new Float64Array(0);
  }
  const buffer = getWasmBuffer(module);
  if (buffer) {
    return new Float64Array(buffer, ptr, length).slice();
  }
  const result = new Float64Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = module.getValue(ptr + i * 8, "double");
  }
  return result;
}

function extractInt32Array(
  module: HighsEmscriptenModule,
  ptr: number,
  length: number
): Int32Array {
  if (length <= 0 || !ptr) {
    return new Int32Array(0);
  }
  const buffer = getWasmBuffer(module);
  if (buffer) {
    return new Int32Array(buffer, ptr, length).slice();
  }
  const result = new Int32Array(length);
  for (let i = 0; i < length; i++) {
    result[i] = module.getValue(ptr + i * 4, "i32");
  }
  return result;
}

export class HighsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HighsError";
  }
}

export class HighsUnsupportedOptionError extends HighsError {
  constructor(message: string) {
    super(message);
    this.name = "HighsUnsupportedOptionError";
  }
}

export const HIGHS_STATUS_NAMES: Record<number, string> = {
  0: "Not Set",
  1: "Load error",
  2: "Model error",
  3: "Presolve error",
  4: "Solve error",
  5: "Postsolve error",
  6: "Empty",
  7: "Optimal",
  8: "Infeasible",
  9: "Primal infeasible or unbounded",
  10: "Unbounded",
  11: "Bound on objective reached",
  12: "Target for objective reached",
  13: "Time limit reached",
  14: "Iteration limit reached",
  15: "Unknown",
  16: "Solution limit reached",
  17: "Interrupted",
  18: "Memory limit reached",
};

export const HIGHS_CONSTANTS = {
  status: {
    error: -1,
    ok: 0,
    warning: 1,
  },
  varType: {
    continuous: 0,
    integer: 1,
    semiContinuous: 2,
    semiInteger: 3,
    implicitInteger: 4,
  },
  objSense: {
    minimize: 1,
    maximize: -1,
  },
  matrixFormat: {
    colwise: 1,
    rowwise: 2,
  },
  hessianFormat: {
    triangular: 1,
    square: 2,
  },
  basisStatus: {
    lower: 0,
    basic: 1,
    upper: 2,
    zero: 3,
    nonbasic: 4,
  },
  callbackType: {
    logging: 0,
    simplexInterrupt: 1,
    ipmInterrupt: 2,
    mipSolution: 3,
    mipImprovingSolution: 4,
    mipLogging: 5,
    mipInterrupt: 6,
    mipGetCutPool: 7,
    mipDefineLazyConstraints: 8,
    mipUserSolution: 9,
  },
  solutionStatus: {
    none: 0,
    infeasible: 1,
    feasible: 2,
  },
  modelStatus: {
    notSet: 0,
    loadError: 1,
    modelError: 2,
    presolveError: 3,
    solveError: 4,
    postsolveError: 5,
    modelEmpty: 6,
    optimal: 7,
    infeasible: 8,
    unboundedOrInfeasible: 9,
    unbounded: 10,
    objectiveBound: 11,
    objectiveTarget: 12,
    timeLimit: 13,
    iterationLimit: 14,
    unknown: 15,
    solutionLimit: 16,
    interrupt: 17,
  },
} as const;

export interface HighsBindings {
  create: () => number;
  destroy: (highs: number) => void;
  clearModel: (highs: number) => number;
  version: () => string;
  readModel: (highs: number, filename: string) => number;
  passModel: (
    highs: number,
    numCol: number,
    numRow: number,
    numNz: number,
    qNumNz: number,
    aFormat: number,
    qFormat: number,
    sense: number,
    offset: number,
    colCost: number,
    colLower: number,
    colUpper: number,
    rowLower: number,
    rowUpper: number,
    aStart: number,
    aIndex: number,
    aValue: number,
    qStart: number,
    qIndex: number,
    qValue: number,
    integrality: number
  ) => number;
  run: (highs: number) => number;
  getNumCol: (highs: number) => number;
  getNumRow: (highs: number) => number;
  getNumNz: (highs: number) => number;
  getObjectiveValue: (highs: number) => number;
  getModelStatus: (highs: number) => number;
  getSolution: (highs: number, colVal: number, colDual: number, rowVal: number, rowDual: number) => number;
  getColName: (highs: number, col: number, namePtr: number) => number;
  getRowName: (highs: number, row: number, namePtr: number) => number;
  getColIntegrality: (highs: number, col: number, integPtr: number) => number;
  changeObjectiveOffset: (highs: number, offset: number) => number;
  getObjectiveOffset: (highs: number, offsetPtr: number) => number;
  changeObjectiveSense: (highs: number, sense: number) => number;
  changeColCost: (highs: number, col: number, cost: number) => number;
  changeColsCostBySet: (highs: number, numSetEntries: number, setPtr: number, costPtr: number) => number;
  changeColBounds: (highs: number, col: number, lower: number, upper: number) => number;
  changeColsBoundsBySet: (
    highs: number,
    numSetEntries: number,
    setPtr: number,
    lowerPtr: number,
    upperPtr: number
  ) => number;
  changeRowBounds: (highs: number, row: number, lower: number, upper: number) => number;
  changeRowsBoundsBySet: (
    highs: number,
    numSetEntries: number,
    setPtr: number,
    lowerPtr: number,
    upperPtr: number
  ) => number;
  addRows: (
    highs: number,
    numNewRow: number,
    lowerPtr: number,
    upperPtr: number,
    numNewNz: number,
    startsPtr: number,
    indexPtr: number,
    valuePtr: number
  ) => number;
  addCols: (
    highs: number,
    numNewCol: number,
    costsPtr: number,
    lowerPtr: number,
    upperPtr: number,
    numNewNz: number,
    startsPtr: number,
    indexPtr: number,
    valuePtr: number
  ) => number;
  deleteRowsBySet: (highs: number, numSetEntries: number, setPtr: number) => number;
  deleteColsBySet: (highs: number, numSetEntries: number, setPtr: number) => number;
  changeCoeff: (highs: number, row: number, col: number, value: number) => number;
  getBasis: (highs: number, colStatusPtr: number, rowStatusPtr: number) => number;
  setBasis: (highs: number, colStatusPtr: number, rowStatusPtr: number) => number;
  getDualRay: (highs: number, hasDualRayPtr: number, dualRayValuePtr: number) => number;
  getPrimalRay: (highs: number, hasPrimalRayPtr: number, primalRayValuePtr: number) => number;
  setBoolOptionValue: (highs: number, option: string, value: number) => number;
  setIntOptionValue: (highs: number, option: string, value: number) => number;
  setDoubleOptionValue: (highs: number, option: string, value: number) => number;
  setStringOptionValue: (highs: number, option: string, value: string) => number;
  setSolution: (highs: number, colVal: number, rowVal: number, colDual: number, rowDual: number) => number;
  setSparseSolution: (highs: number, numEntries: number, indexPtr: number, valPtr: number) => number;
  getIntInfoValue: (highs: number, info: string, valPtr: number) => number;
  getDoubleInfoValue: (highs: number, info: string, valPtr: number) => number;
  getInt64InfoValue: (highs: number, info: string, valPtr: number) => number;
  setCallback: (highs: number, callbackPtr: number, userData: number) => number;
  startCallback: (highs: number, callbackType: number) => number;
  stopCallback: (highs: number, callbackType: number) => number;
}

export function bindHighsFunctions(module: HighsEmscriptenModule): HighsBindings {
  return {
    create: module.cwrap("Highs_create", "number", []),
    destroy: module.cwrap("Highs_destroy", "void", ["number"]),
    clearModel: module.cwrap("Highs_clearModel", "number", ["number"]),
    version: module.cwrap("Highs_version", "string", []),
    readModel: module.cwrap("Highs_readModel", "number", ["number", "string"]),
    passModel: module.cwrap(
      "Highs_passModel",
      "number",
      Array(21).fill("number")
    ),
    run: module.cwrap("Highs_run", "number", ["number"]),
    getNumCol: module.cwrap("Highs_getNumCol", "number", ["number"]),
    getNumRow: module.cwrap("Highs_getNumRow", "number", ["number"]),
    getNumNz: module.cwrap("Highs_getNumNz", "number", ["number"]),
    getObjectiveValue: module.cwrap("Highs_getObjectiveValue", "number", ["number"]),
    getModelStatus: module.cwrap("Highs_getModelStatus", "number", ["number"]),
    getSolution: module.cwrap("Highs_getSolution", "number", ["number", "number", "number", "number", "number"]),
    getColName: module.cwrap("Highs_getColName", "number", ["number", "number", "number"]),
    getRowName: module.cwrap("Highs_getRowName", "number", ["number", "number", "number"]),
    getColIntegrality: module.cwrap("Highs_getColIntegrality", "number", ["number", "number", "number"]),
    changeObjectiveOffset: module.cwrap("Highs_changeObjectiveOffset", "number", ["number", "number"]),
    getObjectiveOffset: module.cwrap("Highs_getObjectiveOffset", "number", ["number", "number"]),
    changeObjectiveSense: module.cwrap("Highs_changeObjectiveSense", "number", ["number", "number"]),
    changeColCost: module.cwrap("Highs_changeColCost", "number", ["number", "number", "number"]),
    changeColsCostBySet: module.cwrap("Highs_changeColsCostBySet", "number", ["number", "number", "number", "number"]),
    changeColBounds: module.cwrap("Highs_changeColBounds", "number", ["number", "number", "number", "number"]),
    changeColsBoundsBySet: module.cwrap("Highs_changeColsBoundsBySet", "number", ["number", "number", "number", "number", "number"]),
    changeRowBounds: module.cwrap("Highs_changeRowBounds", "number", ["number", "number", "number", "number"]),
    changeRowsBoundsBySet: module.cwrap("Highs_changeRowsBoundsBySet", "number", ["number", "number", "number", "number", "number"]),
    addRows: module.cwrap("Highs_addRows", "number", ["number", "number", "number", "number", "number", "number", "number", "number"]),
    addCols: module.cwrap("Highs_addCols", "number", ["number", "number", "number", "number", "number", "number", "number", "number", "number"]),
    deleteRowsBySet: module.cwrap("Highs_deleteRowsBySet", "number", ["number", "number", "number"]),
    deleteColsBySet: module.cwrap("Highs_deleteColsBySet", "number", ["number", "number", "number"]),
    changeCoeff: module.cwrap("Highs_changeCoeff", "number", ["number", "number", "number", "number"]),
    getBasis: module.cwrap("Highs_getBasis", "number", ["number", "number", "number"]),
    setBasis: module.cwrap("Highs_setBasis", "number", ["number", "number", "number"]),
    getDualRay: module.cwrap("Highs_getDualRay", "number", ["number", "number", "number"]),
    getPrimalRay: module.cwrap("Highs_getPrimalRay", "number", ["number", "number", "number"]),
    setBoolOptionValue: module.cwrap("Highs_setBoolOptionValue", "number", ["number", "string", "number"]),
    setIntOptionValue: module.cwrap("Highs_setIntOptionValue", "number", ["number", "string", "number"]),
    setDoubleOptionValue: module.cwrap("Highs_setDoubleOptionValue", "number", ["number", "string", "number"]),
    setStringOptionValue: module.cwrap("Highs_setStringOptionValue", "number", ["number", "string", "string"]),
    setSolution: module.cwrap("Highs_setSolution", "number", ["number", "number", "number", "number", "number"]),
    setSparseSolution: module.cwrap("Highs_setSparseSolution", "number", ["number", "number", "number", "number"]),
    getIntInfoValue: module.cwrap("Highs_getIntInfoValue", "number", ["number", "string", "number"]),
    getDoubleInfoValue: module.cwrap("Highs_getDoubleInfoValue", "number", ["number", "string", "number"]),
    getInt64InfoValue: module.cwrap("Highs_getInt64InfoValue", "number", ["number", "string", "number"]),
    setCallback: module.cwrap("Highs_setCallback", "number", ["number", "number", "number"]),
    startCallback: module.cwrap("Highs_startCallback", "number", ["number", "number"]),
    stopCallback: module.cwrap("Highs_stopCallback", "number", ["number", "number"]),
  };
}

let modelFileSeq = 0;

export class HighsModel {
  readonly highs: number;
  readonly module: HighsEmscriptenModule;
  readonly bindings: HighsBindings;
  private readonly stringBuf: number;
  private isDestroyed = false;

  constructor(module: HighsEmscriptenModule, bindings: HighsBindings, highsPtr?: number) {
    this.module = module;
    this.bindings = bindings;
    this.highs = highsPtr ?? bindings.create();
    this.stringBuf = module._malloc(512);
  }

  changeObjectiveOffset(offset: number): void {
    const status = this.bindings.changeObjectiveOffset(this.highs, offset);
    if (status !== 0) {
      throw new HighsError(`Highs_changeObjectiveOffset failed with status ${status}`);
    }
  }

  getObjectiveOffset(): number {
    const ptr = this.module._malloc(8);
    try {
      this.bindings.getObjectiveOffset(this.highs, ptr);
      return this.module.getValue(ptr, "double");
    } finally {
      this.module._free(ptr);
    }
  }

  readonly options = {
    set: (name: string, value: any): void => {
      let status = -1;
      if (typeof value === "boolean") {
        status = this.bindings.setBoolOptionValue(this.highs, name, value ? 1 : 0);
      } else if (typeof value === "number") {
        if (Number.isInteger(value)) {
          status = this.bindings.setIntOptionValue(this.highs, name, value);
          if (status !== 0) {
            status = this.bindings.setDoubleOptionValue(this.highs, name, value);
          }
        } else {
          status = this.bindings.setDoubleOptionValue(this.highs, name, value);
        }
      } else if (typeof value === "string") {
        status = this.bindings.setStringOptionValue(this.highs, name, value);
      }

      if (status !== 0) {
        throw new HighsUnsupportedOptionError(`Option "${name}" with value ${JSON.stringify(value)} is not supported or invalid in HiGHS`);
      }
    },
  };

  getDimensions(): { numCols: number; numRows: number } {
    return {
      numCols: this.bindings.getNumCol(this.highs),
      numRows: this.bindings.getNumRow(this.highs),
    };
  }

  getColIntegrality(colIndex: number): number {
    const ptr = this.module._malloc(4);
    try {
      this.bindings.getColIntegrality(this.highs, colIndex, ptr);
      return this.module.getValue(ptr, "i32");
    } finally {
      this.module._free(ptr);
    }
  }

  getColName(colIndex: number): string {
    this.bindings.getColName(this.highs, colIndex, this.stringBuf);
    return this.module.UTF8ToString(this.stringBuf);
  }

  getRowName(rowIndex: number): string {
    this.bindings.getRowName(this.highs, rowIndex, this.stringBuf);
    return this.module.UTF8ToString(this.stringBuf);
  }

  passModel(payload: HighsBinaryModelPayload): number {
    const colCostPtr = allocFloat64(this.module, payload.colCost);
    const colLowerPtr = allocFloat64(this.module, payload.colLower);
    const colUpperPtr = allocFloat64(this.module, payload.colUpper);
    const rowLowerPtr = allocFloat64(this.module, payload.rowLower);
    const rowUpperPtr = allocFloat64(this.module, payload.rowUpper);
    const aStartPtr = payload.numNz > 0 ? allocInt32(this.module, payload.aStart) : 0;
    const aIndexPtr = payload.numNz > 0 ? allocInt32(this.module, payload.aIndex) : 0;
    const aValuePtr = payload.numNz > 0 ? allocFloat64(this.module, payload.aValue) : 0;
    const qStartPtr = payload.qNumNz > 0 ? allocInt32(this.module, payload.qStart) : 0;
    const qIndexPtr = payload.qNumNz > 0 ? allocInt32(this.module, payload.qIndex) : 0;
    const qValuePtr = payload.qNumNz > 0 ? allocFloat64(this.module, payload.qValue) : 0;
    const integralityPtr =
      payload.numCol > 0 && payload.integrality ? allocInt32(this.module, payload.integrality) : 0;

    try {
      const status = this.bindings.passModel(
        this.highs,
        payload.numCol,
        payload.numRow,
        payload.numNz,
        payload.qNumNz,
        payload.aFormat,
        payload.qNumNz > 0 ? payload.qFormat : 0,
        payload.sense,
        payload.offset,
        colCostPtr,
        colLowerPtr,
        colUpperPtr,
        rowLowerPtr,
        rowUpperPtr,
        aStartPtr,
        aIndexPtr,
        aValuePtr,
        qStartPtr,
        qIndexPtr,
        qValuePtr,
        integralityPtr
      );
      if (status < 0) {
        throw new HighsError(`Highs_passModel failed with status ${status}`);
      }
      return status;
    } finally {
      if (colCostPtr) this.module._free(colCostPtr);
      if (colLowerPtr) this.module._free(colLowerPtr);
      if (colUpperPtr) this.module._free(colUpperPtr);
      if (rowLowerPtr) this.module._free(rowLowerPtr);
      if (rowUpperPtr) this.module._free(rowUpperPtr);
      if (aStartPtr) this.module._free(aStartPtr);
      if (aIndexPtr) this.module._free(aIndexPtr);
      if (aValuePtr) this.module._free(aValuePtr);
      if (qStartPtr) this.module._free(qStartPtr);
      if (qIndexPtr) this.module._free(qIndexPtr);
      if (qValuePtr) this.module._free(qValuePtr);
      if (integralityPtr) this.module._free(integralityPtr);
    }
  }

  changeObjectiveSense(sense: number): void {
    const status = this.bindings.changeObjectiveSense(this.highs, sense);
    if (status < 0) {
      throw new HighsError(`Highs_changeObjectiveSense failed with status ${status}`);
    }
  }

  changeColCost(col: number, cost: number): void {
    const status = this.bindings.changeColCost(this.highs, col, cost);
    if (status < 0) {
      throw new HighsError(`Highs_changeColCost failed with status ${status}`);
    }
  }

  changeColsCostBySet(indices: ArrayLike<number>, costs: ArrayLike<number>): void {
    const n = indices.length;
    if (n !== costs.length) {
      throw new HighsError("changeColsCostBySet requires indices and costs of equal length");
    }
    if (n === 0) return;
    const setPtr = allocInt32(this.module, indices);
    const costPtr = allocFloat64(this.module, costs);
    try {
      const status = this.bindings.changeColsCostBySet(this.highs, n, setPtr, costPtr);
      if (status < 0) {
        throw new HighsError(`Highs_changeColsCostBySet failed with status ${status}`);
      }
    } finally {
      if (setPtr) this.module._free(setPtr);
      if (costPtr) this.module._free(costPtr);
    }
  }

  changeColBounds(col: number, lower: number, upper: number): void {
    const status = this.bindings.changeColBounds(this.highs, col, lower, upper);
    if (status < 0) {
      throw new HighsError(`Highs_changeColBounds failed with status ${status}`);
    }
  }

  changeColsBoundsBySet(
    indices: ArrayLike<number>,
    lower: ArrayLike<number>,
    upper: ArrayLike<number>
  ): void {
    const n = indices.length;
    if (n !== lower.length || n !== upper.length) {
      throw new HighsError("changeColsBoundsBySet requires indices, lower, and upper of equal length");
    }
    if (n === 0) return;
    const setPtr = allocInt32(this.module, indices);
    const lowerPtr = allocFloat64(this.module, lower);
    const upperPtr = allocFloat64(this.module, upper);
    try {
      const status = this.bindings.changeColsBoundsBySet(this.highs, n, setPtr, lowerPtr, upperPtr);
      if (status < 0) {
        throw new HighsError(`Highs_changeColsBoundsBySet failed with status ${status}`);
      }
    } finally {
      if (setPtr) this.module._free(setPtr);
      if (lowerPtr) this.module._free(lowerPtr);
      if (upperPtr) this.module._free(upperPtr);
    }
  }

  changeRowBounds(row: number, lower: number, upper: number): void {
    const status = this.bindings.changeRowBounds(this.highs, row, lower, upper);
    if (status < 0) {
      throw new HighsError(`Highs_changeRowBounds failed with status ${status}`);
    }
  }

  changeRowsBoundsBySet(
    indices: ArrayLike<number>,
    lower: ArrayLike<number>,
    upper: ArrayLike<number>
  ): void {
    const n = indices.length;
    if (n !== lower.length || n !== upper.length) {
      throw new HighsError("changeRowsBoundsBySet requires indices, lower, and upper of equal length");
    }
    if (n === 0) return;
    const setPtr = allocInt32(this.module, indices);
    const lowerPtr = allocFloat64(this.module, lower);
    const upperPtr = allocFloat64(this.module, upper);
    try {
      const status = this.bindings.changeRowsBoundsBySet(this.highs, n, setPtr, lowerPtr, upperPtr);
      if (status < 0) {
        throw new HighsError(`Highs_changeRowsBoundsBySet failed with status ${status}`);
      }
    } finally {
      if (setPtr) this.module._free(setPtr);
      if (lowerPtr) this.module._free(lowerPtr);
      if (upperPtr) this.module._free(upperPtr);
    }
  }

  addRows(
    lower: ArrayLike<number>,
    upper: ArrayLike<number>,
    starts: ArrayLike<number>,
    index: ArrayLike<number>,
    value: ArrayLike<number>
  ): void {
    const numNewRow = lower.length;
    if (upper.length !== numNewRow) {
      throw new HighsError("addRows requires lower and upper of equal length");
    }
    if (index.length !== value.length) {
      throw new HighsError("addRows requires index and value of equal length");
    }
    if (numNewRow === 0) return;
    const numNewNz = index.length;
    const lowerPtr = allocFloat64(this.module, lower);
    const upperPtr = allocFloat64(this.module, upper);
    const startsPtr = numNewNz > 0 ? allocInt32(this.module, starts) : 0;
    const indexPtr = numNewNz > 0 ? allocInt32(this.module, index) : 0;
    const valuePtr = numNewNz > 0 ? allocFloat64(this.module, value) : 0;
    try {
      const status = this.bindings.addRows(
        this.highs,
        numNewRow,
        lowerPtr,
        upperPtr,
        numNewNz,
        startsPtr,
        indexPtr,
        valuePtr
      );
      if (status < 0) {
        throw new HighsError(`Highs_addRows failed with status ${status}`);
      }
    } finally {
      if (lowerPtr) this.module._free(lowerPtr);
      if (upperPtr) this.module._free(upperPtr);
      if (startsPtr) this.module._free(startsPtr);
      if (indexPtr) this.module._free(indexPtr);
      if (valuePtr) this.module._free(valuePtr);
    }
  }

  addCols(
    costs: ArrayLike<number>,
    lower: ArrayLike<number>,
    upper: ArrayLike<number>,
    starts: ArrayLike<number>,
    index: ArrayLike<number>,
    value: ArrayLike<number>
  ): void {
    const numNewCol = costs.length;
    if (lower.length !== numNewCol || upper.length !== numNewCol) {
      throw new HighsError("addCols requires costs, lower, and upper of equal length");
    }
    if (index.length !== value.length) {
      throw new HighsError("addCols requires index and value of equal length");
    }
    if (numNewCol === 0) return;
    const numNewNz = index.length;
    const costsPtr = allocFloat64(this.module, costs);
    const lowerPtr = allocFloat64(this.module, lower);
    const upperPtr = allocFloat64(this.module, upper);
    const startsPtr = numNewNz > 0 ? allocInt32(this.module, starts) : 0;
    const indexPtr = numNewNz > 0 ? allocInt32(this.module, index) : 0;
    const valuePtr = numNewNz > 0 ? allocFloat64(this.module, value) : 0;
    try {
      const status = this.bindings.addCols(
        this.highs,
        numNewCol,
        costsPtr,
        lowerPtr,
        upperPtr,
        numNewNz,
        startsPtr,
        indexPtr,
        valuePtr
      );
      if (status < 0) {
        throw new HighsError(`Highs_addCols failed with status ${status}`);
      }
    } finally {
      if (costsPtr) this.module._free(costsPtr);
      if (lowerPtr) this.module._free(lowerPtr);
      if (upperPtr) this.module._free(upperPtr);
      if (startsPtr) this.module._free(startsPtr);
      if (indexPtr) this.module._free(indexPtr);
      if (valuePtr) this.module._free(valuePtr);
    }
  }

  deleteRowsBySet(indices: ArrayLike<number>): void {
    if (indices.length === 0) return;
    const setPtr = allocInt32(this.module, indices);
    try {
      const status = this.bindings.deleteRowsBySet(this.highs, indices.length, setPtr);
      if (status < 0) {
        throw new HighsError(`Highs_deleteRowsBySet failed with status ${status}`);
      }
    } finally {
      if (setPtr) this.module._free(setPtr);
    }
  }

  deleteColsBySet(indices: ArrayLike<number>): void {
    if (indices.length === 0) return;
    const setPtr = allocInt32(this.module, indices);
    try {
      const status = this.bindings.deleteColsBySet(this.highs, indices.length, setPtr);
      if (status < 0) {
        throw new HighsError(`Highs_deleteColsBySet failed with status ${status}`);
      }
    } finally {
      if (setPtr) this.module._free(setPtr);
    }
  }

  changeCoeff(row: number, col: number, value: number): void {
    const status = this.bindings.changeCoeff(this.highs, row, col, value);
    if (status < 0) {
      throw new HighsError(`Highs_changeCoeff failed with status ${status}`);
    }
  }

  getBasis(): HighsBasis {
    const dims = this.getDimensions();
    const colPtr = dims.numCols > 0 ? this.module._malloc(dims.numCols * 4) : 0;
    const rowPtr = dims.numRows > 0 ? this.module._malloc(dims.numRows * 4) : 0;
    try {
      const status = this.bindings.getBasis(this.highs, colPtr, rowPtr);
      if (status < 0) {
        throw new HighsError(`Highs_getBasis failed with status ${status}`);
      }
      return {
        colStatus: extractInt32Array(this.module, colPtr, dims.numCols),
        rowStatus: extractInt32Array(this.module, rowPtr, dims.numRows),
      };
    } finally {
      if (colPtr) this.module._free(colPtr);
      if (rowPtr) this.module._free(rowPtr);
    }
  }

  setBasis(colStatus: ArrayLike<number>, rowStatus: ArrayLike<number>): void {
    const colPtr = allocInt32(this.module, colStatus);
    const rowPtr = allocInt32(this.module, rowStatus);
    try {
      const status = this.bindings.setBasis(this.highs, colPtr, rowPtr);
      if (status < 0) {
        throw new HighsError(`Highs_setBasis failed with status ${status}`);
      }
    } finally {
      if (colPtr) this.module._free(colPtr);
      if (rowPtr) this.module._free(rowPtr);
    }
  }

  getDualRay(): HighsDualRayResult {
    const dims = this.getDimensions();
    const hasPtr = this.module._malloc(4);
    const valPtr = dims.numRows > 0 ? this.module._malloc(dims.numRows * 8) : 0;
    try {
      this.module.setValue(hasPtr, 0, "i32");
      const status = this.bindings.getDualRay(this.highs, hasPtr, valPtr);
      if (status < 0) {
        throw new HighsError(`Highs_getDualRay failed with status ${status}`);
      }
      const hasDualRay = this.module.getValue(hasPtr, "i32") !== 0;
      return {
        hasDualRay,
        dualRayValue: hasDualRay
          ? extractFloat64Array(this.module, valPtr, dims.numRows)
          : new Float64Array(0),
      };
    } finally {
      this.module._free(hasPtr);
      if (valPtr) this.module._free(valPtr);
    }
  }

  getPrimalRay(): HighsPrimalRayResult {
    const dims = this.getDimensions();
    const hasPtr = this.module._malloc(4);
    const valPtr = dims.numCols > 0 ? this.module._malloc(dims.numCols * 8) : 0;
    try {
      this.module.setValue(hasPtr, 0, "i32");
      const status = this.bindings.getPrimalRay(this.highs, hasPtr, valPtr);
      if (status < 0) {
        throw new HighsError(`Highs_getPrimalRay failed with status ${status}`);
      }
      const hasPrimalRay = this.module.getValue(hasPtr, "i32") !== 0;
      return {
        hasPrimalRay,
        primalRayValue: hasPrimalRay
          ? extractFloat64Array(this.module, valPtr, dims.numCols)
          : new Float64Array(0),
      };
    } finally {
      this.module._free(hasPtr);
      if (valPtr) this.module._free(valPtr);
    }
  }

  setSolution(sol: {
    colValue?: ArrayLike<number>;
    indices?: ArrayLike<number>;
    values?: ArrayLike<number>;
  }): void {
    if (sol.colValue && sol.colValue.length >= 0) {
      const ptr = allocFloat64(this.module, sol.colValue);
      try {
        const status = this.bindings.setSolution(this.highs, ptr, 0, 0, 0);
        if (status < 0) {
          throw new HighsError(`Highs_setSolution failed with status ${status}`);
        }
      } finally {
        if (ptr) this.module._free(ptr);
      }
      return;
    }

    if (sol.indices && sol.values && sol.indices.length === sol.values.length) {
      const numEntries = sol.indices.length;
      if (numEntries === 0) return;
      const idxPtr = allocInt32(this.module, sol.indices);
      const valPtr = allocFloat64(this.module, sol.values);
      try {
        const status = this.bindings.setSparseSolution(this.highs, numEntries, idxPtr, valPtr);
        if (status < 0) {
          throw new HighsError(`Highs_setSparseSolution failed with status ${status}`);
        }
      } finally {
        if (idxPtr) this.module._free(idxPtr);
        if (valPtr) this.module._free(valPtr);
      }
      return;
    }

    throw new HighsError("Invalid argument to setSolution (expected { colValue } or { indices, values })");
  }

  run(callbacks?: Record<number, (event: any) => undefined>): number {
    let cbPtr = 0;
    const activeTypes: number[] = [];

    if (callbacks) {
      if (typeof this.module.addFunction !== "function") {
        throw new HighsError(
          "HiGHS WebAssembly runtime does not support module.addFunction; progress and interrupt callbacks are unavailable."
        );
      }
      cbPtr = this.module.addFunction((type: number, msgPtr: number, dataOutPtr: number, dataInPtr: number) => {
        const handler = callbacks[type];
        if (!handler) return;

        let data: any = {};
        if (dataOutPtr) {
          const runningTime = this.module.getValue(dataOutPtr + 8, "double");
          const simplexIterations = this.module.getValue(dataOutPtr + 16, "i32");
          const ipmIterations = this.module.getValue(dataOutPtr + 20, "i32");
          const pdlpIterations = this.module.getValue(dataOutPtr + 24, "i32");
          const objVal = this.module.getValue(dataOutPtr + 32, "double");
          const mipNodeCount = Number(this.module.getValue(dataOutPtr + 40, "i32"));
          const mipLpIterations = Number(this.module.getValue(dataOutPtr + 48, "i32"));
          const primalBound = this.module.getValue(dataOutPtr + 56, "double");
          const dualBound = this.module.getValue(dataOutPtr + 64, "double");
          const gap = this.module.getValue(dataOutPtr + 72, "double");
          const solutionPtr = this.module.getValue(dataOutPtr + 80, "i32");
          const solutionSize = this.module.getValue(dataOutPtr + 84, "i32");

          let mipSolution: Float64Array | undefined;
          if (solutionPtr && solutionSize > 0) {
            mipSolution = extractFloat64Array(this.module, solutionPtr, solutionSize);
          }

          data = {
            running_time: runningTime,
            simplex_iteration_count: simplexIterations,
            ipm_iteration_count: ipmIterations,
            pdlp_iteration_count: pdlpIterations,
            objective_function_value: objVal,
            mip_node_count: mipNodeCount,
            mip_total_lp_iterations: mipLpIterations,
            mip_primal_bound: primalBound,
            mip_dual_bound: dualBound,
            mip_gap: gap,
            ...(mipSolution ? { mip_solution: mipSolution } : {}),
          };
        }

        const message = msgPtr ? this.module.UTF8ToString(msgPtr) : "";
        const interrupt = () => {
          if (dataInPtr) {
            this.module.setValue(dataInPtr, 1, "i32");
          }
        };

        handler({ data, message, interrupt });
      }, "vipppp");

      this.bindings.setCallback(this.highs, cbPtr, 0);

      for (const rawType of Object.keys(callbacks)) {
        const typeNum = Number(rawType);
        this.bindings.startCallback(this.highs, typeNum);
        activeTypes.push(typeNum);
      }
    }

    try {
      return this.bindings.run(this.highs);
    } finally {
      if (cbPtr) {
        for (const typeNum of activeTypes) {
          try {
            this.bindings.stopCallback(this.highs, typeNum);
          } catch {
            // ignore
          }
        }
        try {
          this.module.removeFunction(cbPtr);
        } catch {
          // ignore
        }
      }
    }
  }

  getModelStatus(): number {
    return this.bindings.getModelStatus(this.highs);
  }

  readonly info = {
    get: (name: string): number | string => {
      const doublePtr = this.module._malloc(8);
      try {
        if (this.bindings.getDoubleInfoValue(this.highs, name, doublePtr) === 0) {
          return this.module.getValue(doublePtr, "double");
        }
      } finally {
        this.module._free(doublePtr);
      }

      const intPtr = this.module._malloc(4);
      try {
        if (this.bindings.getIntInfoValue(this.highs, name, intPtr) === 0) {
          return this.module.getValue(intPtr, "i32");
        }
      } finally {
        this.module._free(intPtr);
      }

      throw new HighsError(`Info item "${name}" not available or unknown in HiGHS`);
    },
  };

  getSolution(): { colValue: Float64Array; colDual: Float64Array; rowValue: Float64Array; rowDual: Float64Array } {
    const dims = this.getDimensions();
    const colValPtr = dims.numCols > 0 ? this.module._malloc(dims.numCols * 8) : 0;
    const colDualPtr = dims.numCols > 0 ? this.module._malloc(dims.numCols * 8) : 0;
    const rowValPtr = dims.numRows > 0 ? this.module._malloc(dims.numRows * 8) : 0;
    const rowDualPtr = dims.numRows > 0 ? this.module._malloc(dims.numRows * 8) : 0;

    try {
      this.bindings.getSolution(this.highs, colValPtr, colDualPtr, rowValPtr, rowDualPtr);
      return {
        colValue: extractFloat64Array(this.module, colValPtr, dims.numCols),
        colDual: extractFloat64Array(this.module, colDualPtr, dims.numCols),
        rowValue: extractFloat64Array(this.module, rowValPtr, dims.numRows),
        rowDual: extractFloat64Array(this.module, rowDualPtr, dims.numRows),
      };
    } finally {
      if (colValPtr) this.module._free(colValPtr);
      if (colDualPtr) this.module._free(colDualPtr);
      if (rowValPtr) this.module._free(rowValPtr);
      if (rowDualPtr) this.module._free(rowDualPtr);
    }
  }

  getObjectiveValue(): number {
    return this.bindings.getObjectiveValue(this.highs);
  }

  destroy(): void {
    if (!this.isDestroyed) {
      this.isDestroyed = true;
      try {
        this.module._free(this.stringBuf);
      } catch {
        // ignore
      }
      try {
        this.bindings.destroy(this.highs);
      } catch {
        // ignore
      }
    }
  }

  [Symbol.dispose](): void {
    this.destroy();
  }
}

export class Highs {
  readonly module: HighsEmscriptenModule;
  readonly bindings: HighsBindings;
  readonly constants = HIGHS_CONSTANTS;
  readonly errors = { HighsError, HighsUnsupportedOptionError };

  constructor(module: HighsEmscriptenModule) {
    this.module = module;
    this.bindings = bindHighsFunctions(module);
  }

  withModel<T>(
    modelInput: { format: "lp" | "mps"; data: string },
    action: (m: HighsModel) => T
  ): T {
    const highsPtr = this.bindings.create();
    const model = new HighsModel(this.module, this.bindings, highsPtr);
    const filename = `/model_${++modelFileSeq}.${modelInput.format}`;

    if (!this.module.FS) {
      throw new HighsError("Emscripten FS is not initialized on this HiGHS module instance");
    }
    const fs = this.module.FS;
    try {
      fs.writeFile(filename, modelInput.data);
      const readStatus = this.bindings.readModel(highsPtr, filename);
      if (readStatus !== 0) {
        throw new HighsError(`Failed to load ${modelInput.format.toUpperCase()} model into HiGHS (status ${readStatus})`);
      }
      return action(model);
    } finally {
      try {
        fs.unlink(filename);
      } catch {
        // ignore
      }
      model.destroy();
    }
  }

  withBinaryModel<T>(
    payload: HighsBinaryModelPayload,
    action: (m: HighsModel) => T,
    preOptions?: Record<string, any>
  ): T {
    const highsPtr = this.bindings.create();
    const model = new HighsModel(this.module, this.bindings, highsPtr);
    try {
      if (preOptions) {
        for (const [key, val] of Object.entries(preOptions)) {
          model.options.set(key, val);
        }
      }
      model.passModel(payload);
      return action(model);
    } finally {
      model.destroy();
    }
  }

  solve(lpString: string, options: Record<string, any> = {}): HighsSolutionResult {
    return this.withModel({ format: "lp", data: lpString }, (m) => {
      for (const [key, val] of Object.entries(options)) {
        m.options.set(key, val);
      }
      m.run();
      const status = m.getModelStatus();
      const dims = m.getDimensions();
      const sol = m.getSolution();
      const columns: Record<string, HighsSolutionColumn> = {};
      for (let j = 0; j < dims.numCols; j++) {
        const name = m.getColName(j);
        columns[name] = {
          Index: j,
          Name: name,
          Primal: sol.colValue[j],
          Dual: sol.colDual[j],
        };
      }
      return {
        Status: HIGHS_STATUS_NAMES[status] ?? "Unknown",
        StatusCode: status,
        ObjectiveValue: m.getObjectiveValue(),
        Columns: columns,
      };
    });
  }
}
