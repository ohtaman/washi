import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { UI_STRINGS } from "../examples/web-demo/exercises/src/i18n/ui-strings.js";
import {
  clipLineToBox,
  clipPolygonToBox,
  computePlotDomain,
  getInitialLp2dState,
  renderLp2dWidgetHtml,
  solveBakery2dLp,
  type Lp2dState,
} from "../examples/web-demo/exercises/src/ui/lp2d-widget.js";

function makeState(overrides: Partial<Lp2dState>): Lp2dState {
  return {
    ...getInitialLp2dState("broken-states"),
    ...overrides,
  };
}

describe("Exercises — Reusable 2D LP/IP Widget Solver & Renderer", () => {
  it("solves objective-constraints preset across all 3 goals and boundary cases", () => {
    const base = getInitialLp2dState("objective-constraints");
    expect(base).toMatchObject({
      flourOn: true,
      butterOn: true,
      minTotalOn: true,
      flourCap: 24,
      butterCap: 14,
      minTotal: 6,
      goal: "max_profit",
      varType: "continuous",
    });

    const profit = solveBakery2dLp(base);
    expect(profit.status).toBe("AC");
    expect(profit.opt?.c).toBeCloseTo(6, 6);
    expect(profit.opt?.l).toBeCloseTo(4, 6);
    expect(profit.obj).toBeCloseTo(520, 6);

    const items = solveBakery2dLp({ ...base, goal: "max_items" });
    expect(items.status).toBe("AC");
    expect(items.opt?.c).toBeCloseTo(12, 6);
    expect(items.opt?.l).toBeCloseTo(0, 6);
    expect(items.obj).toBeCloseTo(12, 6);

    const time = solveBakery2dLp({ ...base, goal: "min_time" });
    expect(time.status).toBe("AC");
    expect(time.opt?.c).toBeCloseTo(0, 6);
    expect(time.opt?.l).toBeCloseTo(6, 6);
    expect(time.obj).toBeCloseTo(180, 6);

    const tightMinTime = solveBakery2dLp(
      makeState({ flourCap: 24, butterCap: 14, minTotal: 9, goal: "min_time" })
    );
    expect(tightMinTime.status).toBe("AC");
    expect(tightMinTime.opt?.c).toBeCloseTo(4, 6);
    expect(tightMinTime.opt?.l).toBeCloseTo(5, 6);
    expect(tightMinTime.obj).toBeCloseTo(350, 6);

    const fracItems = solveBakery2dLp(
      makeState({ flourCap: 15, butterCap: 12, minTotal: 4, goal: "max_items" })
    );
    expect(fracItems.status).toBe("AC");
    expect(fracItems.opt?.c).toBeCloseTo(7.5, 6);
    expect(fracItems.opt?.l).toBeCloseTo(0, 6);
    expect(fracItems.obj).toBeCloseTo(7.5, 6);
  });

  it("diagnoses AC, VIOLATION, UNBOUNDED, INFEASIBLE and degenerate single-point feasible sets", () => {
    const ac = solveBakery2dLp(getInitialLp2dState("broken-states"));
    expect(ac.status).toBe("AC");
    expect(ac.opt?.c).toBeCloseTo(6, 6);
    expect(ac.opt?.l).toBeCloseTo(4, 6);
    expect(ac.obj).toBeCloseTo(520, 6);
    expect(ac.violations).toHaveLength(0);

    const missingButter = solveBakery2dLp(makeState({ butterOn: false }));
    expect(missingButter.status).toBe("VIOLATION");
    expect(missingButter.opt?.c).toBeCloseTo(0, 6);
    expect(missingButter.opt?.l).toBeCloseTo(8, 6);
    expect(missingButter.obj).toBeCloseTo(560, 6);
    expect(missingButter.violations.some((v) => v.key === "butter")).toBe(true);

    const missingFlour = solveBakery2dLp(makeState({ flourOn: false }));
    expect(missingFlour.status).toBe("VIOLATION");
    expect(missingFlour.opt?.c).toBeCloseTo(14, 6);
    expect(missingFlour.opt?.l).toBeCloseTo(0, 6);
    expect(missingFlour.obj).toBeCloseTo(560, 6);
    expect(missingFlour.violations.some((v) => v.key === "flour")).toBe(true);

    const unbounded = solveBakery2dLp(makeState({ flourOn: false, butterOn: false }));
    expect(unbounded.status).toBe("UNBOUNDED");
    expect(unbounded.opt).toBeNull();
    expect(unbounded.obj).toBe(Infinity);

    const infeasible = solveBakery2dLp(makeState({ minTotal: 13 }));
    expect(infeasible.status).toBe("INFEASIBLE");
    expect(infeasible.opt).toBeNull();
    expect(infeasible.obj).toBeNull();

    // Single feasible point (12, 0) must still be AC, not INFEASIBLE
    const singlePoint = solveBakery2dLp(makeState({ minTotal: 12 }));
    expect(singlePoint.status).toBe("AC");
    expect(singlePoint.opt?.c).toBeCloseTo(12, 6);
    expect(singlePoint.opt?.l).toBeCloseTo(0, 6);
    expect(singlePoint.obj).toBeCloseTo(480, 6);

    // Origin-only feasible point (0, 0)
    const originOnly = solveBakery2dLp(makeState({ flourCap: 0, butterCap: 14, minTotal: 0 }));
    expect(originOnly.status).toBe("AC");
    expect(originOnly.opt?.c).toBeCloseTo(0, 6);
    expect(originOnly.opt?.l).toBeCloseTo(0, 6);
    expect(originOnly.obj).toBeCloseTo(0, 6);
  });

  it("solves variable-types preset across continuous, integer, binary, and integer-infeasible LP relaxations", () => {
    const base = makeState({
      flourCap: 15,
      butterCap: 12,
      minTotal: 0,
      goal: "max_items",
      varType: "continuous",
    });

    const cont = solveBakery2dLp(base);
    expect(cont.status).toBe("AC");
    expect(cont.opt?.c).toBeCloseTo(7.5, 6);
    expect(cont.opt?.l).toBeCloseTo(0, 6);
    expect(cont.obj).toBeCloseTo(7.5, 6);

    const intRes = solveBakery2dLp({ ...base, varType: "integer" });
    expect(intRes.status).toBe("AC");
    expect(Number.isInteger(intRes.opt?.c)).toBe(true);
    expect(Number.isInteger(intRes.opt?.l)).toBe(true);
    expect(intRes.obj).toBe(7);

    const binRes = solveBakery2dLp({ ...base, varType: "binary" });
    expect(binRes.status).toBe("AC");
    expect(binRes.opt?.c).toBe(1);
    expect(binRes.opt?.l).toBe(1);
    expect(binRes.obj).toBe(2);

    // Continuous relaxation is feasible at (0.5, 0), whereas integer lattice has zero feasible points
    const gapState = makeState({
      flourCap: 1,
      butterCap: 1,
      minTotal: 0.5,
      goal: "max_items",
      varType: "continuous",
    });
    expect(solveBakery2dLp(gapState).status).toBe("AC");
    expect(solveBakery2dLp({ ...gapState, varType: "integer" }).status).toBe("INFEASIBLE");
    expect(solveBakery2dLp({ ...gapState, varType: "binary" }).status).toBe("INFEASIBLE");
  });

  it("clips 2D half-plane polygons and boundary lines accurately within viewport", () => {
    const poly = clipPolygonToBox(
      [
        [2, 3, 24],
        [1, 2, 14],
        [-1, -1, -6],
      ],
      16,
      12
    );
    expect(poly).toHaveLength(5);

    const seg = clipLineToBox(2, 3, 24, 16, 12);
    expect(seg).not.toBeNull();
    expect(seg).toHaveLength(2);
  });

  it("renders accessible markup across presets and keeps TypeScript source free of Japanese Kana", () => {
    for (const preset of ["objective-constraints", "broken-states", "variable-types"] as const) {
      const state = getInitialLp2dState(preset);
      for (const locale of ["en", "ja", "zh"] as const) {
        const html = renderLp2dWidgetHtml(preset, state, UI_STRINGS[locale].lp2dWidget, "test");
        expect(html).toContain("<svg");
        expect(html).toContain('role="img"');
        expect(html).toContain('aria-labelledby="test-svg-title"');
        expect(html).toContain('aria-live="polite"');
        expect(html).toContain('aria-pressed="true"');
        expect(html).toContain('for="test-rng-flour"');
        expect(html).toContain('for="test-rng-butter"');
        expect(html).toContain('for="test-rng-minTotal"');
        if (preset === "broken-states") {
          expect(html).toContain('for="test-chk-flour"');
          expect(html).toContain('for="test-chk-butter"');
          expect(html).toContain('for="test-chk-minTotal"');
        }
      }
    }

    const src = readFileSync(
      resolve(import.meta.dirname, "../examples/web-demo/exercises/src/ui/lp2d-widget.ts"),
      "utf8"
    );
    expect(src).not.toMatch(/[\u3040-\u309F\u30A0-\u30FF]/);
  });

  it("dynamically expands plot domain so slider-supported optima and feasible corners remain inside the SVG viewBox", () => {
    const scenarios: Array<{ preset: "objective-constraints" | "broken-states" | "variable-types"; state: Lp2dState }> = [
      {
        preset: "objective-constraints",
        state: makeState({ flourCap: 36, butterCap: 24, minTotal: 6, goal: "max_items" }),
      },
      {
        preset: "broken-states",
        state: makeState({ flourOn: false, butterOn: true, butterCap: 24, minTotal: 6, goal: "max_items" }),
      },
      {
        preset: "broken-states",
        state: makeState({ flourOn: false, butterOn: false, minTotalOn: true, minTotal: 16, goal: "min_time" }),
      },
      {
        preset: "variable-types",
        state: makeState({ flourCap: 36, butterCap: 24, minTotal: 0, goal: "max_items", varType: "integer" }),
      },
    ];

    for (const { preset, state } of scenarios) {
      const res = solveBakery2dLp(state);
      expect(res.opt).not.toBeNull();
      const domain = computePlotDomain(state, res);
      expect(domain.c).toBeGreaterThanOrEqual(res.opt!.c);
      expect(domain.l).toBeGreaterThanOrEqual(res.opt!.l);

      const html = renderLp2dWidgetHtml(preset, state, UI_STRINGS.en.lp2dWidget, "scale-test");
      const markersMatch = html.match(/<g class="lp2d-svg-markers">([\s\S]*?)<\/g>/);
      expect(markersMatch).not.toBeNull();
      const circles = [...markersMatch![1].matchAll(/<circle\b[^>]*cx="([^"]+)"[^>]*cy="([^"]+)"/g)];
      expect(circles.length).toBeGreaterThan(0);
      const optCircle = circles[circles.length - 1];
      const cx = Number(optCircle[1]);
      const cy = Number(optCircle[2]);
      expect(cx).toBeGreaterThanOrEqual(38);
      expect(cx).toBeLessThanOrEqual(344);
      expect(cy).toBeGreaterThanOrEqual(14);
      expect(cy).toBeLessThanOrEqual(230);
      expect(markersMatch![1]).toContain(`(${Math.round(res.opt!.c)}, ${Math.round(res.opt!.l)})`);
    }
  });
});
