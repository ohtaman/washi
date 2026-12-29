import { Model, expr, max, minimize, or } from "@ohtaman/washi";

export interface P037Input {
  stripWidth: number;
  widths: number[];
  heights: number[];
}

export interface P037Output {
  x: number[];
  y: number[];
  height: number;
}

export async function solve(input: P037Input): Promise<P037Output> {
  // Upper bound on strip height: stacking all rectangles vertically
  const maxHeight = input.heights.reduce((acc, h) => acc + h, 0);
  const m = new Model("RectangleStripPacking");

  // (x[i], y[i]): bottom-left corner coordinates of rectangle i within the strip
  const x = input.widths.map((w, i) =>
    m.integer(`x_${i}`, { lb: 0, ub: input.stripWidth - w })
  );
  const y = input.heights.map((h, i) =>
    m.integer(`y_${i}`, { lb: 0, ub: maxHeight - h })
  );

  // Pairwise non-overlap: for every pair (i, j), i is left of, right of, below, or above j
  m.constraint(
    input.widths.flatMap((_, i) =>
      input.widths.slice(i + 1).map((__, off) => {
        const j = i + 1 + off;
        return or(
          expr`${x[i]} + ${input.widths[i]} <= ${x[j]}`,
          expr`${x[j]} + ${input.widths[j]} <= ${x[i]}`,
          expr`${y[i]} + ${input.heights[i]} <= ${y[j]}`,
          expr`${y[j]} + ${input.heights[j]} <= ${y[i]}`
        );
      })
    )
  );

  // Minimize total strip height (topmost edge across all rectangles)
  m.objective(
    minimize(max(y.map((yi, i) => expr`${yi} + ${input.heights[i]}`)))
  );
  await m.solve({ solver: "pumpkin" });
  return {
    x: x.map((v) => v.value!),
    y: y.map((v) => v.value!),
    height: m.objectiveValue!,
  };
}
