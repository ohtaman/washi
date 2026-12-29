import { Model, dot, expr, minimize, sum } from "@ohtaman/washi";

export interface P003Input {
  denominations: number[];
  maxCounts: number[];
  targetAmount: number;
}

export interface P003Output {
  counts: number[];
  totalCoins: number;
}

export async function solve(input: P003Input): Promise<P003Output> {
  const m = new Model("CoinChange");

  // Decision variables: integer count of each coin denomination, bounded by available stock.
  const counts = input.maxCounts.map((cap, i) =>
    m.integer(`coin_${i}`, { lb: 0, ub: cap })
  );

  // Total monetary value must equal the target amount.
  m.constraint(
    expr`dot(${input.denominations}, ${counts}) == ${input.targetAmount}`,
    "exact_target"
  );

  // Objective: minimize total number of coins used.
  m.objective(minimize(expr`sum(${counts})`));
  await m.solve();
  return {
    counts: counts.map((v) => v.value!),
    totalCoins: m.objectiveValue!,
  };
}
