import type { ExercisesUiStrings } from "../i18n/types.js";
import type { Lp2dWidgetPreset } from "../types.js";
import { escapeHtml } from "./components.js";

export type Lp2dGoal = "max_profit" | "max_items" | "min_time";
export type Lp2dVarType = "continuous" | "integer" | "binary";
export type Lp2dStatus = "AC" | "VIOLATION" | "UNBOUNDED" | "INFEASIBLE";
export type BrokenPresetId = "ac" | "violation" | "unbounded" | "infeasible";

export interface Lp2dPoint {
  c: number;
  l: number;
}

export type HalfPlane = readonly [a: number, b: number, rhs: number];

export interface Lp2dState {
  flourOn: boolean;
  butterOn: boolean;
  minTotalOn: boolean;
  flourCap: number;
  butterCap: number;
  minTotal: number;
  goal: Lp2dGoal;
  varType: Lp2dVarType;
}

export interface Lp2dViolation {
  key: "flour" | "butter" | "minTotal";
  used: string;
  limit: string;
}

export interface Lp2dResult {
  status: Lp2dStatus;
  active: HalfPlane[];
  opt: Lp2dPoint | null;
  obj: number | null;
  violations: Lp2dViolation[];
  latticePoints: Lp2dPoint[];
}

const BASE_DOMAIN_C = 16;
const BASE_DOMAIN_L = 12;
const PAD = { left: 38, right: 16, top: 14, bottom: 30 } as const;
const PLOT_W = 360 - PAD.left - PAD.right;
const PLOT_H = 260 - PAD.top - PAD.bottom;
const EPS = 1e-9;
const RULE_EPS = 1e-7;

export interface Lp2dDomain {
  c: number;
  l: number;
}

const BROKEN_PRESETS: Record<BrokenPresetId, Lp2dState> = {
  ac: {
    flourOn: true,
    butterOn: true,
    minTotalOn: true,
    flourCap: 24,
    butterCap: 14,
    minTotal: 6,
    goal: "max_profit",
    varType: "continuous",
  },
  violation: {
    flourOn: true,
    butterOn: false,
    minTotalOn: true,
    flourCap: 24,
    butterCap: 14,
    minTotal: 6,
    goal: "max_profit",
    varType: "continuous",
  },
  unbounded: {
    flourOn: false,
    butterOn: false,
    minTotalOn: true,
    flourCap: 24,
    butterCap: 14,
    minTotal: 6,
    goal: "max_profit",
    varType: "continuous",
  },
  infeasible: {
    flourOn: true,
    butterOn: true,
    minTotalOn: true,
    flourCap: 24,
    butterCap: 14,
    minTotal: 13,
    goal: "max_profit",
    varType: "continuous",
  },
};

export function getInitialLp2dState(preset: Lp2dWidgetPreset): Lp2dState {
  if (preset === "variable-types") {
    return {
      flourOn: true,
      butterOn: true,
      minTotalOn: true,
      flourCap: 15,
      butterCap: 12,
      minTotal: 0,
      goal: "max_items",
      varType: "continuous",
    };
  }
  return { ...BROKEN_PRESETS.ac };
}

function getGoalSpec(goal: Lp2dGoal): { cCoeff: number; lCoeff: number; isMin: boolean } {
  if (goal === "max_items") return { cCoeff: 1, lCoeff: 1, isMin: false };
  if (goal === "min_time") return { cCoeff: 50, lCoeff: 30, isMin: true };
  return { cCoeff: 40, lCoeff: 70, isMin: false };
}

function evalObjective(pt: Lp2dPoint, goal: Lp2dGoal): number {
  const spec = getGoalSpec(goal);
  return spec.cCoeff * pt.c + spec.lCoeff * pt.l;
}

function ceilToStep(value: number, step: number): number {
  return Math.ceil(Math.max(0, value - EPS) / step) * step;
}

export function computePlotDomain(state: Lp2dState, res: Lp2dResult): Lp2dDomain {
  let maxC = BASE_DOMAIN_C;
  let maxL = BASE_DOMAIN_L;

  if (res.opt) {
    maxC = Math.max(maxC, res.opt.c);
    maxL = Math.max(maxL, res.opt.l);
  }

  if (state.flourOn && state.butterOn) {
    maxC = Math.max(maxC, Math.min(state.flourCap / 2, state.butterCap));
    maxL = Math.max(maxL, Math.min(state.flourCap / 3, state.butterCap / 2));
  } else if (state.flourOn) {
    maxC = Math.max(maxC, state.flourCap / 2);
    maxL = Math.max(maxL, state.flourCap / 3);
  } else if (state.butterOn) {
    maxC = Math.max(maxC, state.butterCap);
    maxL = Math.max(maxL, state.butterCap / 2);
  } else if (state.minTotalOn) {
    maxC = Math.max(maxC, state.minTotal);
    maxL = Math.max(maxL, state.minTotal);
  }

  return {
    c: Math.max(BASE_DOMAIN_C, ceilToStep(maxC, 4)),
    l: Math.max(BASE_DOMAIN_L, ceilToStep(maxL, 4)),
  };
}

function toX(c: number, domain: Lp2dDomain): number {
  return PAD.left + (c / domain.c) * PLOT_W;
}

function toY(l: number, domain: Lp2dDomain): number {
  return PAD.top + PLOT_H - (l / domain.l) * PLOT_H;
}

function fmt(n: number): string {
  const rounded = Math.abs(n) < 1e-7 ? 0 : Math.round(n * 100) / 100;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function fmtCompact(n: number): string {
  const rounded = Math.abs(n) < 1e-7 ? 0 : Math.round(n * 10) / 10;
  return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1);
}

function intersectPair(h1: HalfPlane, h2: HalfPlane): Lp2dPoint | null {
  const [a1, b1, r1] = h1;
  const [a2, b2, r2] = h2;
  const det = a1 * b2 - a2 * b1;
  if (Math.abs(det) < 1e-12) return null;
  return {
    c: (r1 * b2 - r2 * b1) / det,
    l: (a1 * r2 - a2 * r1) / det,
  };
}

function satisfiesAll(pt: Lp2dPoint, halfPlanes: ReadonlyArray<HalfPlane>): boolean {
  for (const [a, b, rhs] of halfPlanes) {
    if (a * pt.c + b * pt.l - rhs > EPS) return false;
  }
  return true;
}

function dedupePoints(pts: ReadonlyArray<Lp2dPoint>): Lp2dPoint[] {
  const out: Lp2dPoint[] = [];
  for (const p of pts) {
    if (!out.some((q) => Math.hypot(p.c - q.c, p.l - q.l) < 1e-7)) {
      out.push(p);
    }
  }
  return out;
}

function feasibleVertices(halfPlanes: ReadonlyArray<HalfPlane>, includeFarBound: boolean): Lp2dPoint[] {
  const lines: HalfPlane[] = includeFarBound ? [...halfPlanes, [1, 1, 1e5]] : [...halfPlanes];
  const pts: Lp2dPoint[] = [];
  for (let i = 0; i < lines.length; i++) {
    for (let j = i + 1; j < lines.length; j++) {
      const pt = intersectPair(lines[i], lines[j]);
      if (pt && satisfiesAll(pt, halfPlanes)) {
        pts.push(pt);
      }
    }
  }
  return dedupePoints(pts);
}

export function clipPolygonToBox(
  halfPlanes: ReadonlyArray<HalfPlane>,
  maxC: number = BASE_DOMAIN_C,
  maxL: number = BASE_DOMAIN_L
): Lp2dPoint[] {
  const boxPlanes: HalfPlane[] = [
    ...halfPlanes,
    [-1, 0, 0],
    [0, -1, 0],
    [1, 0, maxC],
    [0, 1, maxL],
  ];
  const pts = feasibleVertices(boxPlanes, false);
  if (pts.length <= 2) return pts;
  const cx = pts.reduce((acc, p) => acc + p.c, 0) / pts.length;
  const cy = pts.reduce((acc, p) => acc + p.l, 0) / pts.length;
  return pts.sort((p, q) => Math.atan2(p.l - cy, p.c - cx) - Math.atan2(q.l - cy, q.c - cx));
}

export function clipLineToBox(
  a: number,
  b: number,
  rhs: number,
  maxC: number = BASE_DOMAIN_C,
  maxL: number = BASE_DOMAIN_L
): [Lp2dPoint, Lp2dPoint] | null {
  const raw: Lp2dPoint[] = [];
  const box: HalfPlane[] = [
    [-1, 0, 0],
    [0, -1, 0],
    [1, 0, maxC],
    [0, 1, maxL],
  ];
  for (const edge of box) {
    const pt = intersectPair([a, b, rhs], edge);
    if (pt && pt.c >= -1e-7 && pt.c <= maxC + 1e-7 && pt.l >= -1e-7 && pt.l <= maxL + 1e-7) {
      raw.push({
        c: Math.max(0, Math.min(maxC, pt.c)),
        l: Math.max(0, Math.min(maxL, pt.l)),
      });
    }
  }
  const unique = dedupePoints(raw);
  if (unique.length < 2) return null;
  return [unique[0], unique[1]];
}

function judgeAgainstTrueRules(pt: Lp2dPoint, s: Lp2dState): Lp2dViolation[] {
  const violations: Lp2dViolation[] = [];
  const flourUsed = 2 * pt.c + 3 * pt.l;
  const butterUsed = pt.c + 2 * pt.l;
  const totalMade = pt.c + pt.l;
  if (flourUsed > s.flourCap + RULE_EPS) {
    violations.push({ key: "flour", used: fmt(flourUsed), limit: fmt(s.flourCap) });
  }
  if (butterUsed > s.butterCap + RULE_EPS) {
    violations.push({ key: "butter", used: fmt(butterUsed), limit: fmt(s.butterCap) });
  }
  if (totalMade < s.minTotal - RULE_EPS) {
    violations.push({ key: "minTotal", used: fmt(totalMade), limit: fmt(s.minTotal) });
  }
  return violations;
}

function computeDiscreteSearchBounds(s: Lp2dState): { maxC: number; maxL: number } {
  let maxC = Infinity;
  let maxL = Infinity;
  if (s.flourOn) {
    maxC = Math.min(maxC, Math.floor(s.flourCap / 2 + EPS));
    maxL = Math.min(maxL, Math.floor(s.flourCap / 3 + EPS));
  }
  if (s.butterOn) {
    maxC = Math.min(maxC, Math.floor(s.butterCap + EPS));
    maxL = Math.min(maxL, Math.floor(s.butterCap / 2 + EPS));
  }
  if (!Number.isFinite(maxC) || !Number.isFinite(maxL)) {
    const fallback = Math.max(BASE_DOMAIN_C, Math.ceil(s.minTotal) + 2);
    maxC = fallback;
    maxL = fallback;
  }
  return { maxC: Math.max(0, maxC), maxL: Math.max(0, maxL) };
}

export function solveBakery2dLp(s: Lp2dState): Lp2dResult {
  const active: HalfPlane[] = [
    [-1, 0, 0],
    [0, -1, 0],
  ];
  if (s.flourOn) active.push([2, 3, s.flourCap]);
  if (s.butterOn) active.push([1, 2, s.butterCap]);
  if (s.minTotalOn) active.push([-1, -1, -s.minTotal]);

  const goalSpec = getGoalSpec(s.goal);

  if (s.varType === "binary") {
    const candidates: Lp2dPoint[] = [
      { c: 0, l: 0 },
      { c: 1, l: 0 },
      { c: 0, l: 1 },
      { c: 1, l: 1 },
    ];
    const feasible = candidates.filter((pt) => satisfiesAll(pt, active));
    if (feasible.length === 0) {
      return { status: "INFEASIBLE", active, opt: null, obj: null, violations: [], latticePoints: [] };
    }
    let best = feasible[0];
    let bestObj = evalObjective(best, s.goal);
    for (let i = 1; i < feasible.length; i++) {
      const obj = evalObjective(feasible[i], s.goal);
      if (goalSpec.isMin ? obj < bestObj - EPS : obj > bestObj + EPS) {
        best = feasible[i];
        bestObj = obj;
      }
    }
    const violations = judgeAgainstTrueRules(best, s);
    return {
      status: violations.length > 0 ? "VIOLATION" : "AC",
      active,
      opt: best,
      obj: bestObj,
      violations,
      latticePoints: feasible,
    };
  }

  const anyFeasible = feasibleVertices(active, true);
  if (anyFeasible.length === 0) {
    return { status: "INFEASIBLE", active, opt: null, obj: null, violations: [], latticePoints: [] };
  }

  const rays: ReadonlyArray<readonly [number, number]> = [
    [1, 0],
    [0, 1],
  ];
  const isUnbounded = rays.some(([dc, dl]) => {
    const feasibleRay = active.every(([a, b]) => a * dc + b * dl <= EPS);
    if (!feasibleRay) return false;
    const deltaObj = goalSpec.cCoeff * dc + goalSpec.lCoeff * dl;
    return goalSpec.isMin ? deltaObj < -EPS : deltaObj > EPS;
  });
  if (isUnbounded) {
    return {
      status: "UNBOUNDED",
      active,
      opt: null,
      obj: goalSpec.isMin ? -Infinity : Infinity,
      violations: [],
      latticePoints: [],
    };
  }

  if (s.varType === "integer") {
    const { maxC, maxL } = computeDiscreteSearchBounds(s);
    const feasible: Lp2dPoint[] = [];
    for (let c = 0; c <= maxC; c++) {
      for (let l = 0; l <= maxL; l++) {
        const pt = { c, l };
        if (satisfiesAll(pt, active)) {
          feasible.push(pt);
        }
      }
    }
    if (feasible.length === 0) {
      return { status: "INFEASIBLE", active, opt: null, obj: null, violations: [], latticePoints: [] };
    }
    let best = feasible[0];
    let bestObj = evalObjective(best, s.goal);
    for (let i = 1; i < feasible.length; i++) {
      const obj = evalObjective(feasible[i], s.goal);
      if (goalSpec.isMin ? obj < bestObj - EPS : obj > bestObj + EPS) {
        best = feasible[i];
        bestObj = obj;
      }
    }
    const violations = judgeAgainstTrueRules(best, s);
    return {
      status: violations.length > 0 ? "VIOLATION" : "AC",
      active,
      opt: best,
      obj: bestObj,
      violations,
      latticePoints: feasible,
    };
  }

  const vertices = feasibleVertices(active, false);
  let best = vertices[0];
  let bestObj = evalObjective(best, s.goal);
  for (let i = 1; i < vertices.length; i++) {
    const obj = evalObjective(vertices[i], s.goal);
    if (goalSpec.isMin ? obj < bestObj - EPS : obj > bestObj + EPS) {
      best = vertices[i];
      bestObj = obj;
    }
  }
  const violations = judgeAgainstTrueRules(best, s);
  return {
    status: violations.length > 0 ? "VIOLATION" : "AC",
    active,
    opt: best,
    obj: bestObj,
    violations,
    latticePoints: [],
  };
}

function svgElStr(tag: string, attrs: Record<string, string | number>, text?: string): string {
  const attrStr = Object.entries(attrs)
    .map(([k, v]) => `${k}="${escapeHtml(String(v))}"`)
    .join(" ");
  if (text !== undefined) {
    return `<${tag} ${attrStr}>${escapeHtml(text)}</${tag}>`;
  }
  return `<${tag} ${attrStr} />`;
}

function renderPolygonStr(
  pts: ReadonlyArray<Lp2dPoint>,
  attrs: Record<string, string | number>,
  domain: Lp2dDomain
): string {
  if (pts.length >= 3) {
    const points = pts.map((p) => `${toX(p.c, domain).toFixed(1)},${toY(p.l, domain).toFixed(1)}`).join(" ");
    return svgElStr("polygon", { points, ...attrs });
  }
  if (pts.length === 2) {
    return svgElStr("line", {
      x1: toX(pts[0].c, domain),
      y1: toY(pts[0].l, domain),
      x2: toX(pts[1].c, domain),
      y2: toY(pts[1].l, domain),
      stroke: attrs.stroke ?? attrs.fill ?? "var(--success)",
      "stroke-width": 3,
      "stroke-linecap": "round",
    });
  }
  return "";
}

function renderPillCalloutStr(
  cx: number,
  cy: number,
  text: string,
  bgVar: string,
  fgVar: string,
  borderVar: string
): string {
  const w = Math.max(82, text.length * 9 + 18);
  const h = 22;
  const x = Math.max(PAD.left + 4, Math.min(360 - PAD.right - w - 4, cx - w / 2));
  const y = Math.max(PAD.top + 4, Math.min(260 - PAD.bottom - h - 4, cy - h / 2));
  return (
    svgElStr("rect", {
      x,
      y,
      width: w,
      height: h,
      rx: 5,
      fill: bgVar,
      stroke: borderVar,
      "stroke-width": 1.2,
    }) +
    svgElStr(
      "text",
      {
        x: x + w / 2,
        y: y + 15,
        "text-anchor": "middle",
        "font-size": 12,
        "font-weight": 600,
        fill: fgVar,
      },
      text
    )
  );
}

function renderAxesAndGridStr(strings: ExercisesUiStrings["lp2dWidget"], domain: Lp2dDomain): string {
  let out = "";
  for (let c = 0; c <= domain.c; c += 2) {
    const x = toX(c, domain);
    out += svgElStr("line", {
      x1: x,
      y1: PAD.top,
      x2: x,
      y2: PAD.top + PLOT_H,
      stroke: "var(--border)",
      "stroke-width": c === 0 ? 1.2 : 0.6,
      "stroke-opacity": c === 0 ? 0.9 : 0.45,
    });
    if (c % 4 === 0) {
      out += svgElStr(
        "text",
        {
          x,
          y: PAD.top + PLOT_H + 14,
          "text-anchor": "middle",
          "font-size": 12,
          fill: "var(--text-muted)",
        },
        String(c)
      );
    }
  }
  for (let l = 0; l <= domain.l; l += 2) {
    const y = toY(l, domain);
    out += svgElStr("line", {
      x1: PAD.left,
      y1: y,
      x2: PAD.left + PLOT_W,
      y2: y,
      stroke: "var(--border)",
      "stroke-width": l === 0 ? 1.2 : 0.6,
      "stroke-opacity": l === 0 ? 0.9 : 0.45,
    });
    if (l % 4 === 0) {
      out += svgElStr(
        "text",
        {
          x: PAD.left - 6,
          y: y + 4,
          "text-anchor": "end",
          "font-size": 12,
          fill: "var(--text-muted)",
        },
        String(l)
      );
    }
  }
  out += svgElStr(
    "text",
    {
      x: PAD.left + PLOT_W / 2,
      y: 255,
      "text-anchor": "middle",
      "font-size": 12,
      fill: "var(--text-muted)",
    },
    strings.axisC
  );
  out += svgElStr(
    "text",
    {
      x: 13,
      y: PAD.top + PLOT_H / 2,
      "text-anchor": "middle",
      "font-size": 12,
      fill: "var(--text-muted)",
      transform: `rotate(-90 13 ${PAD.top + PLOT_H / 2})`,
    },
    strings.axisL
  );
  return out;
}

function renderDynamicSvgLayers(
  preset: Lp2dWidgetPreset,
  state: Lp2dState,
  res: Lp2dResult,
  strings: ExercisesUiStrings["lp2dWidget"],
  domain: Lp2dDomain
): { regions: string; lines: string; markers: string } {
  let regions = "";
  let lines = "";
  let markers = "";

  const truePlanes: HalfPlane[] = [
    [2, 3, state.flourCap],
    [1, 2, state.butterCap],
    [-1, -1, -state.minTotal],
  ];
  const truePoly = clipPolygonToBox(truePlanes, domain.c, domain.l);

  if (res.status === "INFEASIBLE") {
    const upperPlanes: HalfPlane[] = [];
    if (state.flourOn) upperPlanes.push([2, 3, state.flourCap]);
    if (state.butterOn) upperPlanes.push([1, 2, state.butterCap]);
    const upperPoly = clipPolygonToBox(upperPlanes, domain.c, domain.l);
    regions += renderPolygonStr(
      upperPoly,
      {
        fill: "var(--indigo)",
        "fill-opacity": 0.14,
        stroke: "var(--indigo)",
        "stroke-opacity": 0.45,
        "stroke-width": 1,
      },
      domain
    );
    if (state.minTotalOn) {
      const lowerPoly = clipPolygonToBox([[-1, -1, -state.minTotal]], domain.c, domain.l);
      regions += renderPolygonStr(
        lowerPoly,
        {
          fill: "var(--danger)",
          "fill-opacity": 0.12,
          stroke: "var(--danger)",
          "stroke-opacity": 0.4,
          "stroke-width": 1,
        },
        domain
      );
    }
  } else if (res.status === "UNBOUNDED") {
    const openPoly = clipPolygonToBox(res.active, domain.c, domain.l);
    regions += renderPolygonStr(
      openPoly,
      {
        fill: "var(--warning)",
        "fill-opacity": 0.16,
      },
      domain
    );
    const candidateArrows: ReadonlyArray<readonly [number, number, number, number]> = [
      [domain.c * 0.44, domain.l * 0.33, domain.c * 0.66, domain.l * 0.53],
      [domain.c * 0.26, domain.l * 0.52, domain.c * 0.49, domain.l * 0.72],
      [domain.c * 0.64, domain.l * 0.17, domain.c * 0.86, domain.l * 0.37],
      [domain.c * 0.39, domain.l * 0.82, domain.c * 0.56, domain.l * 0.94],
      [domain.c * 0.66, domain.l * 0.47, domain.c * 0.84, domain.l * 0.63],
      [domain.c * 0.8, domain.l * 0.28, domain.c * 0.94, domain.l * 0.41],
    ];
    let drawn = 0;
    for (const [c1, l1, c2, l2] of candidateArrows) {
      if (drawn >= 3) break;
      if (satisfiesAll({ c: c1, l: l1 }, res.active)) {
        drawn += 1;
        markers += svgElStr("line", {
          x1: toX(c1, domain),
          y1: toY(l1, domain),
          x2: toX(c2, domain),
          y2: toY(l2, domain),
          stroke: "var(--warning)",
          "stroke-width": 2,
          "marker-end": `url(#lp2d-arrow-${preset})`,
        });
      }
    }
    markers += renderPillCalloutStr(
      toX(domain.c * 0.75, domain),
      toY(domain.l * 0.77, domain),
      strings.readout.unboundedCallout,
      "var(--surface)",
      "var(--warning)",
      "var(--warning)"
    );
  } else {
    const modelPoly = clipPolygonToBox(res.active, domain.c, domain.l);
    const isViolation = res.status === "VIOLATION";
    regions += renderPolygonStr(
      modelPoly,
      {
        fill: isViolation ? "var(--danger)" : "var(--success)",
        "fill-opacity": isViolation ? 0.14 : 0.16,
        stroke: isViolation ? "var(--danger)" : "var(--success)",
        "stroke-opacity": 0.55,
        "stroke-width": 1.2,
      },
      domain
    );
    if (isViolation && truePoly.length >= 2) {
      regions += renderPolygonStr(
        truePoly,
        {
          fill: "var(--success)",
          "fill-opacity": 0.14,
          stroke: "var(--success)",
          "stroke-width": 1.5,
          "stroke-dasharray": "4 3",
        },
        domain
      );
    }
  }

  if (preset === "variable-types" && res.latticePoints.length > 0) {
    for (const pt of res.latticePoints) {
      if (pt.c > domain.c + EPS || pt.l > domain.l + EPS) continue;
      markers += svgElStr("circle", {
        cx: toX(pt.c, domain),
        cy: toY(pt.l, domain),
        r: 2.3,
        fill: "var(--indigo)",
        "fill-opacity": 0.72,
      });
    }
  }

  const violatedKeys = new Set(res.violations.map((v) => v.key));
  const specs: ReadonlyArray<{
    key: "flour" | "butter" | "minTotal";
    on: boolean;
    a: number;
    b: number;
    rhs: number;
    color: string;
  }> = [
    { key: "flour", on: state.flourOn, a: 2, b: 3, rhs: state.flourCap, color: "var(--indigo)" },
    { key: "butter", on: state.butterOn, a: 1, b: 2, rhs: state.butterCap, color: "var(--accent)" },
    { key: "minTotal", on: state.minTotalOn, a: 1, b: 1, rhs: state.minTotal, color: "var(--warning)" },
  ];

  for (const sp of specs) {
    const seg = clipLineToBox(sp.a, sp.b, sp.rhs, domain.c, domain.l);
    if (!seg) continue;
    const leaked = !sp.on && violatedKeys.has(sp.key);
    const stroke = leaked ? "var(--danger)" : sp.color;
    const attrs: Record<string, string | number> = {
      x1: toX(seg[0].c, domain),
      y1: toY(seg[0].l, domain),
      x2: toX(seg[1].c, domain),
      y2: toY(seg[1].l, domain),
      stroke,
      "stroke-width": sp.on ? 2 : leaked ? 2.2 : 1.5,
      "stroke-opacity": sp.on || leaked ? 0.95 : 0.45,
    };
    if (!sp.on) attrs["stroke-dasharray"] = "5 4";
    lines += svgElStr("line", attrs);
  }

  if (res.status === "INFEASIBLE") {
    markers += renderPillCalloutStr(
      PAD.left + PLOT_W / 2,
      PAD.top + PLOT_H / 2,
      strings.readout.infeasibleCallout,
      "var(--surface)",
      "var(--danger)",
      "var(--danger)"
    );
  } else if (res.opt && res.obj !== null && Number.isFinite(res.obj)) {
    const goalSpec = getGoalSpec(state.goal);
    const objSeg = clipLineToBox(goalSpec.cCoeff, goalSpec.lCoeff, res.obj, domain.c, domain.l);
    if (objSeg) {
      lines += svgElStr("line", {
        x1: toX(objSeg[0].c, domain),
        y1: toY(objSeg[0].l, domain),
        x2: toX(objSeg[1].c, domain),
        y2: toY(objSeg[1].l, domain),
        stroke: "var(--text)",
        "stroke-width": 1.4,
        "stroke-opacity": 0.65,
        "stroke-dasharray": "2 3",
      });
    }

    const ox = toX(res.opt.c, domain);
    const oy = toY(res.opt.l, domain);
    const dotColor = res.status === "VIOLATION" ? "var(--danger)" : "var(--success)";

    markers += svgElStr("circle", {
      cx: ox,
      cy: oy,
      r: 5.5,
      fill: dotColor,
      stroke: "var(--surface)",
      "stroke-width": 2,
    });

    const label = `(${fmtCompact(res.opt.c)}, ${fmtCompact(res.opt.l)})`;
    const pillW = Math.max(58, label.length * 7.6 + 12);
    const pillH = 20;
    const dx = res.opt.c > domain.c * 0.65 ? -(pillW / 2 + 10) : pillW / 2 + 10;
    const dy = res.opt.l > domain.l * 0.72 ? 18 : -18;
    const lx = Math.max(PAD.left + pillW / 2 + 4, Math.min(360 - PAD.right - pillW / 2 - 4, ox + dx));
    const ly = Math.max(PAD.top + pillH / 2 + 4, Math.min(260 - PAD.bottom - pillH / 2 - 4, oy + dy));

    markers += svgElStr("rect", {
      x: lx - pillW / 2,
      y: ly - pillH / 2,
      width: pillW,
      height: pillH,
      rx: 4,
      fill: "var(--surface)",
      stroke: dotColor,
      "stroke-width": 1.2,
    });
    markers += svgElStr(
      "text",
      {
        x: lx,
        y: ly + 4,
        "text-anchor": "middle",
        "font-size": 12,
        "font-weight": 600,
        fill: dotColor,
      },
      label
    );
  }

  return { regions, lines, markers };
}

function formatSummaryText(
  preset: Lp2dWidgetPreset,
  state: Lp2dState,
  res: Lp2dResult,
  strings: ExercisesUiStrings["lp2dWidget"]
): { badgeText: string; statusClass: string; coordsText: string; reasonText: string } {
  const badgeText = strings.statusBadges[res.status];
  const statusClass =
    res.status === "AC"
      ? "is-ac"
      : res.status === "UNBOUNDED"
        ? "is-unbounded"
        : "is-error";

  const objMetricLabel =
    state.goal === "max_items"
      ? strings.readout.itemsLabel
      : state.goal === "min_time"
        ? strings.readout.timeLabel
        : strings.readout.profitLabel;

  let coordsText = "";
  let reasonText = "";

  if (res.status === "AC" && res.opt && res.obj !== null) {
    coordsText = `(${fmt(res.opt.c)}, ${fmt(res.opt.l)}) · ${objMetricLabel} ${fmt(res.obj)}`;
    if (preset === "variable-types" && state.varType === "binary") {
      reasonText = strings.readout.reasonBinaryAc;
    } else if (preset === "variable-types" && state.varType === "integer") {
      reasonText = strings.readout.reasonIntegerAc;
    } else {
      reasonText = strings.readout.reasonAc;
    }
  } else if (res.status === "VIOLATION" && res.opt && res.obj !== null) {
    coordsText = `(${fmt(res.opt.c)}, ${fmt(res.opt.l)}) · ${objMetricLabel} ${fmt(res.obj)}`;
    const detailList = res.violations
      .map((v) => {
        if (v.key === "flour") return strings.readout.violationFlour(v.used, v.limit);
        if (v.key === "butter") return strings.readout.violationButter(v.used, v.limit);
        return strings.readout.violationMinTotal(v.used, v.limit);
      })
      .join(" · ");
    reasonText = strings.readout.reasonViolation(detailList);
  } else if (res.status === "UNBOUNDED") {
    coordsText = strings.readout.unboundedCoords;
    reasonText = strings.readout.reasonUnbounded;
  } else {
    coordsText = strings.readout.infeasibleCoords;
    reasonText = strings.readout.reasonInfeasible;
  }

  return { badgeText, statusClass, coordsText, reasonText };
}

function matchBrokenPreset(state: Lp2dState): BrokenPresetId | null {
  for (const [id, p] of Object.entries(BROKEN_PRESETS) as Array<[BrokenPresetId, Lp2dState]>) {
    if (
      p.flourOn === state.flourOn &&
      p.butterOn === state.butterOn &&
      p.minTotalOn === state.minTotalOn &&
      p.flourCap === state.flourCap &&
      p.butterCap === state.butterCap &&
      p.minTotal === state.minTotal
    ) {
      return id;
    }
  }
  return null;
}

export function renderLp2dWidgetHtml(
  preset: Lp2dWidgetPreset,
  state: Lp2dState,
  strings: ExercisesUiStrings["lp2dWidget"],
  idPrefix: string = "lp2d"
): string {
  const res = solveBakery2dLp(state);
  const domain = computePlotDomain(state, res);
  const layers = renderDynamicSvgLayers(preset, state, res, strings, domain);
  const summary = formatSummaryText(preset, state, res, strings);
  const presetCopy = strings.presets[preset];
  const matchedBroken = matchBrokenPreset(state);

  const topControlsHtml =
    preset === "objective-constraints"
      ? `<div class="lp2d-btn-group" role="group" aria-label="${escapeHtml(strings.goalLabels.groupAria)}">
          ${(["max_profit", "max_items", "min_time"] as const)
            .map(
              (g) =>
                `<button type="button" class="lp2d-pill-btn" data-lp2d-goal="${g}" aria-pressed="${
                  state.goal === g ? "true" : "false"
                }">${escapeHtml(strings.goals[g])}</button>`
            )
            .join("")}
        </div>`
      : preset === "variable-types"
        ? `<div class="lp2d-btn-group" role="group" aria-label="${escapeHtml(strings.varTypeLabels.groupAria)}">
            ${(["continuous", "integer", "binary"] as const)
              .map(
                (vt) =>
                  `<button type="button" class="lp2d-pill-btn" data-lp2d-vartype="${vt}" aria-pressed="${
                    state.varType === vt ? "true" : "false"
                  }">${escapeHtml(strings.varTypes[vt])}</button>`
              )
              .join("")}
          </div>`
        : `<div class="lp2d-btn-group" role="group" aria-label="${escapeHtml(strings.brokenPresetAria)}">
            ${(["ac", "violation", "unbounded", "infeasible"] as const)
              .map(
                (pid) =>
                  `<button type="button" class="lp2d-pill-btn" data-lp2d-preset="${pid}" aria-pressed="${
                    matchedBroken === pid ? "true" : "false"
                  }">${escapeHtml(strings.brokenPresets[pid])}</button>`
              )
              .join("")}
          </div>`;

  const renderConstraintCard = (opts: {
    key: "flour" | "butter" | "minTotal";
    checked: boolean;
    toggleLabel: string;
    sliderLabel: string;
    formulaText: string;
    min: number;
    max: number;
    step: number;
    value: number;
  }) => {
    const chkId = `${idPrefix}-chk-${opts.key}`;
    const rngId = `${idPrefix}-rng-${opts.key}`;
    const valId = `${idPrefix}-val-${opts.key}`;
    const headerControl =
      preset === "broken-states"
        ? `<label for="${chkId}" class="lp2d-check-hit">
            <input id="${chkId}" type="checkbox" class="lp2d-check" data-lp2d-toggle="${opts.key}" ${
              opts.checked ? "checked" : ""
            } />
            <span>${escapeHtml(opts.toggleLabel)}</span>
          </label>`
        : `<span class="lp2d-control-title">${escapeHtml(opts.sliderLabel)}</span>`;
    return `
      <div class="lp2d-control-card">
        <div class="lp2d-control-row">
          ${headerControl}
          <span id="${valId}" class="lp2d-formula">${escapeHtml(opts.formulaText)}</span>
        </div>
        <div class="lp2d-slider-row">
          <label for="${rngId}" class="lp2d-slider-label">${escapeHtml(opts.sliderLabel)}</label>
          <input
            id="${rngId}"
            type="range"
            class="lp2d-range"
            data-lp2d-range="${opts.key}"
            min="${opts.min}"
            max="${opts.max}"
            step="${opts.step}"
            value="${opts.value}"
            aria-describedby="${valId}"
          />
        </div>
      </div>
    `;
  };

  return `
    <section class="lp2d-widget" data-lp2d-preset-mode="${escapeHtml(preset)}">
      <div class="lp2d-head">
        <h3 class="lp2d-title">${escapeHtml(presetCopy.title)}</h3>
        <p class="lp2d-sub">${escapeHtml(presetCopy.subtitle)}</p>
      </div>
      <div class="lp2d-topbar">
        ${topControlsHtml}
        <div id="${idPrefix}-status-badge" class="lp2d-status-badge ${summary.statusClass}">${escapeHtml(
          summary.badgeText
        )}</div>
      </div>
      <div class="lp2d-grid">
        <div class="lp2d-chart-col">
          <svg
            id="${idPrefix}-svg"
            viewBox="0 0 360 260"
            role="img"
            aria-labelledby="${idPrefix}-svg-title"
            class="lp2d-svg"
          >
            <title id="${idPrefix}-svg-title">${escapeHtml(
              `${strings.readout.svgTitlePrefix}: ${summary.badgeText}`
            )}</title>
            <defs>
              <marker id="lp2d-arrow-${escapeHtml(
                preset
              )}" viewBox="0 0 8 8" refX="6" refY="4" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
                <path d="M 0 1 L 7 4 L 0 7 z" fill="var(--warning)" />
              </marker>
            </defs>
            <g class="lp2d-svg-grid">${renderAxesAndGridStr(strings, domain)}</g>
            <g class="lp2d-svg-regions">${layers.regions}</g>
            <g class="lp2d-svg-lines">${layers.lines}</g>
            <g class="lp2d-svg-markers">${layers.markers}</g>
          </svg>
          <div class="lp2d-legend">
            <span class="lp2d-legend-item"><span class="lp2d-swatch is-flour"></span>${escapeHtml(
              strings.legendFlour
            )}</span>
            <span class="lp2d-legend-item"><span class="lp2d-swatch is-butter"></span>${escapeHtml(
              strings.legendButter
            )}</span>
            <span class="lp2d-legend-item"><span class="lp2d-swatch is-mintotal"></span>${escapeHtml(
              strings.legendMinTotal
            )}</span>
            <span class="lp2d-legend-item"><span class="lp2d-swatch is-obj"></span>${escapeHtml(
              strings.legendObjective
            )}</span>
          </div>
        </div>
        <div class="lp2d-controls-col">
          <div class="lp2d-readout">
            <div class="lp2d-readout-row">
              <span class="lp2d-readout-label">${escapeHtml(strings.readout.solutionLabel)}</span>
              <span id="${idPrefix}-coords" class="lp2d-readout-coords">${escapeHtml(
                summary.coordsText
              )}</span>
            </div>
            <p id="${idPrefix}-reason" class="lp2d-readout-reason">${escapeHtml(summary.reasonText)}</p>
          </div>
          ${renderConstraintCard({
            key: "flour",
            checked: state.flourOn,
            toggleLabel: strings.controls.flourToggle,
            sliderLabel: strings.controls.flourCap,
            formulaText: `2c + 3l <= ${fmtCompact(state.flourCap)}`,
            min: 0,
            max: 36,
            step: 1,
            value: state.flourCap,
          })}
          ${renderConstraintCard({
            key: "butter",
            checked: state.butterOn,
            toggleLabel: strings.controls.butterToggle,
            sliderLabel: strings.controls.butterCap,
            formulaText: `c + 2l <= ${fmtCompact(state.butterCap)}`,
            min: 0,
            max: 24,
            step: 1,
            value: state.butterCap,
          })}
          ${renderConstraintCard({
            key: "minTotal",
            checked: state.minTotalOn,
            toggleLabel: strings.controls.minTotalToggle,
            sliderLabel: strings.controls.minTotal,
            formulaText: `c + l >= ${fmtCompact(state.minTotal)}`,
            min: 0,
            max: 16,
            step: 0.5,
            value: state.minTotal,
          })}
        </div>
      </div>
      <div id="${idPrefix}-sr-status" class="visually-hidden" role="status" aria-live="polite"></div>
    </section>
  `;
}

export function mountLp2dWidget(
  container: HTMLElement,
  preset: Lp2dWidgetPreset,
  strings: ExercisesUiStrings["lp2dWidget"],
  idPrefix: string = "lp2d"
): () => void {
  if (
    !container ||
    typeof container.addEventListener !== "function" ||
    typeof container.querySelector !== "function"
  ) {
    return () => {};
  }

  const state: Lp2dState = getInitialLp2dState(preset);
  container.innerHTML = renderLp2dWidgetHtml(preset, state, strings, idPrefix);

  let liveTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAnnounced = "";

  const updateFallbackProgress = () => {
    if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("accent-color", "auto")) {
      return;
    }
    container.querySelectorAll<HTMLInputElement>("input[data-lp2d-range]").forEach((r) => {
      const min = Number(r.min);
      const max = Number(r.max);
      const pct = max > min ? ((Number(r.value) - min) / (max - min)) * 100 : 0;
      r.style.setProperty("--progress", `${pct}%`);
    });
  };

  const syncDom = () => {
    const res = solveBakery2dLp(state);
    const domain = computePlotDomain(state, res);
    const layers = renderDynamicSvgLayers(preset, state, res, strings, domain);
    const summary = formatSummaryText(preset, state, res, strings);

    const gridEl = container.querySelector(".lp2d-svg-grid");
    const regEl = container.querySelector(".lp2d-svg-regions");
    const linesEl = container.querySelector(".lp2d-svg-lines");
    const markersEl = container.querySelector(".lp2d-svg-markers");
    if (gridEl) gridEl.innerHTML = renderAxesAndGridStr(strings, domain);
    if (regEl) regEl.innerHTML = layers.regions;
    if (linesEl) linesEl.innerHTML = layers.lines;
    if (markersEl) markersEl.innerHTML = layers.markers;

    const svgTitle = container.querySelector(`#${idPrefix}-svg-title`);
    if (svgTitle) svgTitle.textContent = `${strings.readout.svgTitlePrefix}: ${summary.badgeText}`;

    const badgeEl = container.querySelector<HTMLElement>(`#${idPrefix}-status-badge`);
    if (badgeEl) {
      badgeEl.textContent = summary.badgeText;
      badgeEl.className = `lp2d-status-badge ${summary.statusClass}`;
    }

    const coordsEl = container.querySelector(`#${idPrefix}-coords`);
    if (coordsEl) coordsEl.textContent = summary.coordsText;
    const reasonEl = container.querySelector(`#${idPrefix}-reason`);
    if (reasonEl) reasonEl.textContent = summary.reasonText;

    const valFlour = container.querySelector(`#${idPrefix}-val-flour`);
    const valButter = container.querySelector(`#${idPrefix}-val-butter`);
    const valMinTotal = container.querySelector(`#${idPrefix}-val-minTotal`);
    if (valFlour) valFlour.textContent = `2c + 3l <= ${fmtCompact(state.flourCap)}`;
    if (valButter) valButter.textContent = `c + 2l <= ${fmtCompact(state.butterCap)}`;
    if (valMinTotal) valMinTotal.textContent = `c + l >= ${fmtCompact(state.minTotal)}`;

    container.querySelectorAll<HTMLButtonElement>("[data-lp2d-goal]").forEach((btn) => {
      btn.setAttribute("aria-pressed", btn.dataset.lp2dGoal === state.goal ? "true" : "false");
    });
    container.querySelectorAll<HTMLButtonElement>("[data-lp2d-vartype]").forEach((btn) => {
      btn.setAttribute("aria-pressed", btn.dataset.lp2dVartype === state.varType ? "true" : "false");
    });
    const matchedBroken = matchBrokenPreset(state);
    container.querySelectorAll<HTMLButtonElement>("[data-lp2d-preset]").forEach((btn) => {
      btn.setAttribute("aria-pressed", btn.dataset.lp2dPreset === matchedBroken ? "true" : "false");
    });

    const syncCheck = (key: "flour" | "butter" | "minTotal", val: boolean) => {
      const el = container.querySelector<HTMLInputElement>(`#${idPrefix}-chk-${key}`);
      if (el) el.checked = val;
    };
    const syncRange = (key: "flour" | "butter" | "minTotal", val: number) => {
      const el = container.querySelector<HTMLInputElement>(`#${idPrefix}-rng-${key}`);
      if (el) el.value = String(val);
    };
    syncCheck("flour", state.flourOn);
    syncCheck("butter", state.butterOn);
    syncCheck("minTotal", state.minTotalOn);
    syncRange("flour", state.flourCap);
    syncRange("butter", state.butterCap);
    syncRange("minTotal", state.minTotal);
    updateFallbackProgress();

    const srMsg = `${summary.badgeText}: ${summary.coordsText}`;
    if (srMsg !== lastAnnounced) {
      if (liveTimer !== null) clearTimeout(liveTimer);
      liveTimer = setTimeout(() => {
        const srEl = container.querySelector(`#${idPrefix}-sr-status`);
        if (srEl) srEl.textContent = srMsg;
        lastAnnounced = srMsg;
      }, 250);
    }
  };

  const onClick = (e: Event) => {
    const target = e.target as HTMLElement | null;
    if (!target || typeof target.closest !== "function") return;
    const goalBtn = target.closest<HTMLButtonElement>("[data-lp2d-goal]");
    if (goalBtn) {
      state.goal = goalBtn.dataset.lp2dGoal as Lp2dGoal;
      syncDom();
      return;
    }
    const vtBtn = target.closest<HTMLButtonElement>("[data-lp2d-vartype]");
    if (vtBtn) {
      state.varType = vtBtn.dataset.lp2dVartype as Lp2dVarType;
      syncDom();
      return;
    }
    const presetBtn = target.closest<HTMLButtonElement>("[data-lp2d-preset]");
    if (presetBtn) {
      const pid = presetBtn.dataset.lp2dPreset as BrokenPresetId;
      if (BROKEN_PRESETS[pid]) {
        Object.assign(state, BROKEN_PRESETS[pid]);
        syncDom();
      }
    }
  };

  const onInput = (e: Event) => {
    const target = e.target as HTMLInputElement | null;
    if (!target || !target.dataset) return;
    const key = target.dataset.lp2dRange as "flour" | "butter" | "minTotal" | undefined;
    if (!key) return;
    const val = Number(target.value);
    if (key === "flour") state.flourCap = val;
    else if (key === "butter") state.butterCap = val;
    else state.minTotal = val;
    syncDom();
  };

  const onChange = (e: Event) => {
    const target = e.target as HTMLInputElement | null;
    if (!target || !target.dataset) return;
    const key = target.dataset.lp2dToggle as "flour" | "butter" | "minTotal" | undefined;
    if (!key) return;
    if (key === "flour") state.flourOn = target.checked;
    else if (key === "butter") state.butterOn = target.checked;
    else state.minTotalOn = target.checked;
    syncDom();
  };

  updateFallbackProgress();
  container.addEventListener("click", onClick);
  container.addEventListener("input", onInput);
  container.addEventListener("change", onChange);

  return () => {
    if (liveTimer !== null) clearTimeout(liveTimer);
    container.removeEventListener("click", onClick);
    container.removeEventListener("input", onInput);
    container.removeEventListener("change", onChange);
  };
}
