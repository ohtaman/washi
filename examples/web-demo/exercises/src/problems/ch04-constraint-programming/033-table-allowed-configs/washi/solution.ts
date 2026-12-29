import { Model, allowed, at, minimize, not, sum } from "@ohtaman/washi";

export interface TableRule {
  vars: number[];
  tuples: number[][];
}

export interface P033Input {
  componentCosts: number[][];
  allowedRules: TableRule[];
  forbiddenRules: TableRule[];
}

export interface P033Output {
  choices: number[];
  totalCost: number;
}

export async function solve(input: P033Input): Promise<P033Output> {
  const m = new Model("TableConfig");

  // choices[c]: 0-based option index selected for component c
  const choices = input.componentCosts.map((costs, c) =>
    m.integer(`comp_${c}`, { lb: 0, ub: costs.length - 1 })
  );

  // Enforce positive table constraints (selected tuples must be in allowed list)
  m.constraint(
    input.allowedRules.map((rule) =>
      allowed(
        rule.vars.map((c) => choices[c]),
        rule.tuples
      )
    )
  );
  // Enforce negative table constraints via negated allowed() for forbidden tuples
  m.constraint(
    input.forbiddenRules.map((rule) =>
      not(
        allowed(
          rule.vars.map((c) => choices[c]),
          rule.tuples
        )
      )
    )
  );

  // Minimize total component cost using element indexing (at)
  m.objective(
    minimize(sum(input.componentCosts.map((costs, c) => at(costs, choices[c]))))
  );
  await m.solve({ solver: "pumpkin" });
  return {
    choices: choices.map((v) => v.value!),
    totalCost: m.objectiveValue!,
  };
}
