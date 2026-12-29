import {
  Model,
  expr,
  sum,
  maximize,
  minimize,
  type Var,
  type LinExpr,
  type Constraint,
} from "../../../../src/index.js";
import { createDefaultSkillDefs, getDayOfWeek, WEEKDAY_NAMES_JA } from "./generator.js";
import {
  PREV_MONTH_DAYS,
  SHIFT_LABELS,
  doesNurseMatchAttribute,
  doesNurseSatisfySkill,
  doesShiftMatchGroup,
  getBaseOdenShift,
  getJapaneseHolidayName,
  getShiftMeta,
  getShiftTransitionMatrix,
  resolveShiftSelector,
  type ActiveShiftCode,
  type BaseShiftCode,
  type BuiltInShiftCode,
  type ConstraintMeta,
  type CustomConstraintRule,
  type CustomShiftDef,
  type DailySlotSummary,
  type MonthlyScheduleMap,
  type NurseMonthlySummary,
  type NurseProfile,
  type NurseScheduleConfig,
  type NurseSchedulingState,
  type ScheduleCellChange,
  type ScheduleDiffSummary,
  type ScheduleEvaluationReport,
  type ScheduleViolationItem,
  type ShiftCode,
  type SkillDefinition,
  type WashiSolveOutcome,
} from "./types.js";

export type ElasticWeightMode = "prefer_structural" | "prefer_user";

export interface ElasticSlackEntry {
  slackVar: Var;
  meta: ConstraintMeta;
  weight: number;
}

export interface BuiltNurseWashiModel {
  model: Model;
  vD: Record<string, Var[]>;
  vE: Record<string, Var[]>;
  vN: Record<string, Var[]>;
  vCustom: Record<string, Record<string, Var[]>>;
  constraintMeta: Map<string, ConstraintMeta>;
  elasticSlacks: ElasticSlackEntry[];
}

/**
 * Computes estimated current-month overtime hours (時間外労働時間) for 36協定 management:
 * - Standard shift handover/record overtime: D = 1.0h, E = 1.5h, N = 2.0h, custom shift = 0.5h
 * - Statutory excess workday overtime: +8.0h for each workday exceeding 20 days/month
 */
export function computeNurseMonthOvertimeHours(
  counts: Record<string, number>,
  customShiftDefs: readonly CustomShiftDef[] = []
): number {
  const cD = counts.D ?? 0;
  const cE = counts.E ?? 0;
  const cN = counts.N ?? 0;
  let customWorkDays = 0;
  let customOvertime = 0;
  for (const cs of customShiftDefs) {
    const cnt = counts[cs.code] ?? 0;
    if (cs.countsAsWorkDay) {
      customWorkDays += cnt;
    }
    customOvertime += cnt * (cs.overtimeHoursPerShift ?? 0.5);
  }
  const totalWorkDays = cD + cE + cN + customWorkDays;
  const excessWorkDays = Math.max(0, totalWorkDays - 20);
  const raw = 1.0 * cD + 1.5 * cE + 2.0 * cN + customOvertime + 8.0 * excessWorkDays;
  return Math.round(raw * 10) / 10;
}

function getElasticPenaltyWeight(meta: ConstraintMeta, mode: ElasticWeightMode): number {
  if (meta.name.startsWith("one_shift_")) {
    return 500;
  }
  if (mode === "prefer_structural") {
    switch (meta.category) {
      case "custom":
        return 1;
      case "request":
        return 2;
      case "labor_36":
        return 2.5;
      case "monthly":
        return 5;
      case "ng_pair":
      case "skill":
        return 10;
      case "carryover":
      case "transition":
      case "consecutive":
        return 20;
      case "coverage":
      default:
        return 40;
    }
  } else {
    switch (meta.category) {
      case "coverage":
        return 1;
      case "carryover":
      case "transition":
      case "consecutive":
        return 2;
      case "skill":
      case "ng_pair":
        return 3;
      case "monthly":
        return 10;
      case "labor_36":
        return 25;
      case "request":
        return 30;
      case "custom":
      default:
        return 60;
    }
  }
}

/**
 * Counts how many consecutive working days a nurse had at the very end of the previous month.
 */
export function getPrevMonthTailWorkStreak(
  prevMonthShifts: readonly ShiftCode[],
  customShiftDefs: readonly CustomShiftDef[] = []
): number {
  let streak = 0;
  for (let i = prevMonthShifts.length - 1; i >= 0; i--) {
    if (getBaseOdenShift(prevMonthShifts[i], customShiftDefs) !== "O") {
      streak++;
    } else {
      break;
    }
  }
  return streak;
}

/**
 * Counts how many times a nurse completed a given shift code in previous months
 * (using `nurse.prevCompletedShifts[shiftCode]` if explicitly set, or counting occurrences in `nurse.prevMonthShifts`).
 */
export function getNursePrevCompletedShiftCount(
  nurse: NurseProfile,
  shiftCode: ShiftCode,
  customShiftDefs: readonly CustomShiftDef[] = []
): number {
  const explicit = nurse.prevCompletedShifts?.[shiftCode];
  if (typeof explicit === "number" && explicit >= 0) {
    return explicit;
  }
  return nurse.prevMonthShifts.filter((s) =>
    doesShiftMatchGroup(s, shiftCode, customShiftDefs)
  ).length;
}

/**
 * Determines whether a nurse is targeted by a custom constraint rule (`nurseId` or `attribute`).
 */
export function isNurseTargetedByRule(
  nurse: NurseProfile,
  rule: CustomConstraintRule,
  skillDefs?: readonly SkillDefinition[]
): boolean {
  if (rule.nurseId) {
    return rule.nurseId === nurse.id;
  }
  const attr = rule.attribute;
  if (!attr) {
    return false;
  }
  if (attr === "all") {
    return true;
  }
  return doesNurseMatchAttribute(nurse, attr, skillDefs);
}
export function validateEnabledStaffingRules(state: NurseSchedulingState): void {
  const validCodes = new Set<string>(["D", "E", "N", "O", ...(state.customShiftDefs ?? []).map((c) => c.code)]);
  for (const rule of state.customRules) {
    if (!rule.enabled || rule.kind !== "staffing_rule") continue;
    if (!Array.isArray(rule.shifts) || rule.shifts.length === 0) {
      throw new Error(`staffing_rule "${rule.id}" has empty shifts array.`);
    }
    for (const s of rule.shifts) {
      const resolved = resolveShiftSelector(s, state);
      if (resolved.length === 0 || resolved.some((c) => !validCodes.has(c))) {
        throw new Error(`Invalid shift "${String(s)}" in staffing_rule "${rule.id}".`);
      }
    }
  }
}

/**
 * Evaluates whether a custom staffing rule is active and applicable on a given calendar day,
 * checking date bounds (startDay/endDay), allowedDaysOfWeek, and dayType (weekday, weekend, holiday, etc.).
 */
export function isStaffingRuleApplicableOnDay(
  rule: CustomConstraintRule,
  day: number,
  config: NurseScheduleConfig
): boolean {
  if (!rule.enabled || rule.kind !== "staffing_rule") return false;
  if (typeof rule.startDay === "number" && day < rule.startDay) return false;
  if (typeof rule.endDay === "number" && day > rule.endDay) return false;

  const dow = getDayOfWeek(config.year, config.month, day);
  const isHol = Boolean(getJapaneseHolidayName(config.year, config.month, day));

  if (rule.allowedDaysOfWeek !== undefined || rule.includeHolidays !== undefined) {
    const hasDows = (rule.allowedDaysOfWeek?.length ?? 0) > 0;
    const dowMatches = hasDows && rule.allowedDaysOfWeek!.includes(dow);
    const holMatches = Boolean(rule.includeHolidays && isHol);
    if (rule.includeHolidays === true) {
      if (!dowMatches && !holMatches) return false;
    } else if (rule.includeHolidays === false) {
      if (isHol || !dowMatches) return false;
    } else if (hasDows && !dowMatches) {
      return false;
    }
  }

  if (rule.dayType && rule.dayType !== "all") {
    const types = rule.dayType.split(",").map((t) => t.trim()).filter(Boolean);
    const matchesAny = types.some((t) => {
      if (t === "all" || t === "custom") return true;
      if (t === "weekday") return dow !== 0 && dow !== 6 && !isHol;
      if (t === "weekend") return dow === 0 || dow === 6;
      if (t === "holiday") return isHol;
      if (t === "weekend_holiday") return dow === 0 || dow === 6 || isHol;
      if (t.startsWith("dow:")) return dow === Number(t.split(":")[1]);
      return false;
    });
    if (!matchesAny) return false;
  }

  return true;
}

/**
 * Computes the required daily headcount for Day/Evening/Night shifts on a given day (1..numDays),
 * taking into account weekday/weekend defaults and any active `date_coverage` custom rules.
 */
export function getRequiredDailyCoverage(
  state: NurseSchedulingState,
  day: number
): Record<ActiveShiftCode, number> {
  validateEnabledStaffingRules(state);
  const { config, customRules } = state;
  const dow = getDayOfWeek(config.year, config.month, day);
  const isWeekend = dow === 0 || dow === 6;
  const reqD = isWeekend ? config.weekendDayStaff : config.weekdayDayStaff;

  const req: Record<ActiveShiftCode, number> = {
    D: reqD,
    E: config.eveningStaff,
    N: config.nightStaff,
  };

  if (config.enforceSkillCoverage) {
    for (const rule of customRules) {
      if (rule.attribute && rule.attribute !== "all") continue;
      if (rule.isHard === false) continue;
      if (!isStaffingRuleApplicableOnDay(rule, day, config)) continue;
      if (rule.shifts && typeof rule.minCount === "number") {
        for (const s of rule.shifts) {
          if (s === "D") req.D = rule.minCount;
          else if (s === "E") req.E = rule.minCount;
          else if (s === "N") req.N = rule.minCount;
        }
      }
    }
  }

  for (const rule of customRules) {
    if (
      rule.enabled &&
      rule.isHard !== false &&
      rule.kind === "date_coverage" &&
      rule.day === day &&
      typeof rule.minStaff === "number"
    ) {
      if (rule.shift === "D") req.D = rule.minStaff;
      else if (rule.shift === "E") req.E = rule.minStaff;
      else if (rule.shift === "N") req.N = rule.minStaff;
    }
  }

  return req;
}

/**
 * Builds the algebraic WaSHI Model (LP/MIP with HiGHS) for the 1-month 3-shift nurse scheduling problem.
 */
export function buildNurseWashiModel(
  state: NurseSchedulingState,
  options?: {
    solver?: "highs";
    onlyDays?: ReadonlySet<number>;
    elasticWeightMode?: ElasticWeightMode;
    referenceSchedule?: MonthlyScheduleMap | null;
  }
): BuiltNurseWashiModel {
  validateEnabledStaffingRules(state);
  const { config, nurses, relations, preferences, customRules } = state;
  const customShiftDefs = state.customShiftDefs ?? [];
  const numDays = config.numDays;
  const onlyDays = options?.onlyDays;
  const elasticMode = options?.elasticWeightMode;
  const isDayIncluded = (d: number) => !onlyDays || onlyDays.has(d);

  const m = new Model("NurseMonthlySchedule_3Shift", {
    solver: "highs",
  });

  const vD: Record<string, Var[]> = {};
  const vE: Record<string, Var[]> = {};
  const vN: Record<string, Var[]> = {};
  const vCustom: Record<string, Record<string, Var[]>> = {};
  for (const cs of customShiftDefs) {
    vCustom[cs.code] = {};
  }

  const constraintMeta = new Map<string, ConstraintMeta>();
  const elasticSlacks: ElasticSlackEntry[] = [];
  const softPenaltyTerms: LinExpr[] = [];

  const addTrackedConstraint = (
    rawConstraint: Constraint | ReturnType<typeof expr>,
    meta: ConstraintMeta
  ) => {
    const c = rawConstraint as Constraint;
    const configSoftW =
      meta.ruleKey &&
      typeof config.softRuleWeights?.[meta.ruleKey] === "number" &&
      config.softRuleWeights[meta.ruleKey]! > 0
        ? config.softRuleWeights[meta.ruleKey]!
        : undefined;
    const effectiveSoftWeight =
      meta.isHard === false
        ? typeof meta.softWeight === "number" && meta.softWeight > 0
          ? meta.softWeight
          : (configSoftW ?? 30)
        : configSoftW;

    const normalizedMeta: ConstraintMeta =
      effectiveSoftWeight !== undefined && !meta.name.startsWith("one_shift_")
        ? {
            ...meta,
            isHard: false,
            softWeight: effectiveSoftWeight,
          }
        : meta;

    constraintMeta.set(normalizedMeta.name, normalizedMeta);
    if (!elasticMode) {
      if (
        normalizedMeta.isHard === false &&
        typeof normalizedMeta.softWeight === "number" &&
        normalizedMeta.softWeight > 0
      ) {
        const s = m.continuous(`soft_${normalizedMeta.name}`, { lb: 0 });
        const w = normalizedMeta.softWeight;
        if (c.sense === "<=") {
          m.constraint(expr`${c.lhs} - ${s} <= ${c.rhs}`, normalizedMeta.name);
          softPenaltyTerms.push(expr`-${w} * ${s}` as LinExpr);
        } else if (c.sense === ">=") {
          m.constraint(expr`${c.lhs} + ${s} >= ${c.rhs}`, normalizedMeta.name);
          softPenaltyTerms.push(expr`-${w} * ${s}` as LinExpr);
        } else {
          const sNeg = m.continuous(`softn_${normalizedMeta.name}`, { lb: 0 });
          m.constraint(expr`${c.lhs} + ${s} - ${sNeg} == ${c.rhs}`, normalizedMeta.name);
          softPenaltyTerms.push(expr`-${w} * ${s} - ${w} * ${sNeg}` as LinExpr);
        }
        return;
      }
      if (c.lhs.terms.size === 0) {
        const existingZero = m.variables.get("__zero_const__");
        const zeroVar =
          existingZero && existingZero.type !== "Boolean"
            ? existingZero
            : m.continuous("__zero_const__", { lb: 0, ub: 0 });
        const effectiveRhs = c.rhs - (c.lhs.constant || 0);
        if (c.sense === "<=") {
          m.constraint(expr`${zeroVar} <= ${effectiveRhs}`, normalizedMeta.name);
        } else if (c.sense === ">=") {
          m.constraint(expr`${zeroVar} >= ${effectiveRhs}`, normalizedMeta.name);
        } else {
          m.constraint(expr`${zeroVar} == ${effectiveRhs}`, normalizedMeta.name);
        }
        return;
      }
      m.constraint(c, normalizedMeta.name);
      return;
    }
    if (normalizedMeta.isHard === false) {
      return;
    }
    const s = m.continuous(`slk_${normalizedMeta.name}`, { lb: 0 });
    const weight = getElasticPenaltyWeight(normalizedMeta, elasticMode);
    elasticSlacks.push({ slackVar: s, meta: normalizedMeta, weight });
    if (c.sense === "<=") {
      m.constraint(expr`${c.lhs} - ${s} <= ${c.rhs}`, normalizedMeta.name);
    } else if (c.sense === ">=") {
      m.constraint(expr`${c.lhs} + ${s} >= ${c.rhs}`, normalizedMeta.name);
    } else {
      const sNeg = m.continuous(`slkn_${normalizedMeta.name}`, { lb: 0 });
      elasticSlacks.push({ slackVar: sNeg, meta: normalizedMeta, weight });
      m.constraint(expr`${c.lhs} + ${s} - ${sNeg} == ${c.rhs}`, normalizedMeta.name);
    }
  };

  // Determine whether a calendar day d is allowed for a given shiftCode under active `shift_day_restriction` rules
  const isDayAllowedForShift = (d: number, shiftCode: ShiftCode): boolean => {
    const dow = getDayOfWeek(config.year, config.month, d);
    for (const r of customRules) {
      if (!r.enabled || r.isHard === false || r.kind !== "shift_day_restriction" || r.shift !== shiftCode) continue;
      if (
        r.allowedDaysOfWeek &&
        r.allowedDaysOfWeek.length > 0 &&
        !r.allowedDaysOfWeek.includes(dow)
      ) {
        return false;
      }
      if (typeof r.startDay === "number" && d < r.startDay) {
        return false;
      }
      if (typeof r.endDay === "number" && d > r.endDay) {
        return false;
      }
    }
    return true;
  };

  // Create binary variables for each nurse and each day (0..numDays-1 corresponding to Day 1..numDays)
  for (const nurse of nurses) {
    vD[nurse.id] = [];
    vE[nurse.id] = [];
    vN[nurse.id] = [];
    for (const cs of customShiftDefs) {
      vCustom[cs.code][nurse.id] = [];
    }
    for (let d = 1; d <= numDays; d++) {
      if (isDayIncluded(d)) {
        vD[nurse.id].push(m.binary(`D_${nurse.id}_d${d}`));
        vE[nurse.id].push(m.binary(`E_${nurse.id}_d${d}`));
        vN[nurse.id].push(m.binary(`N_${nurse.id}_d${d}`));
        for (const cs of customShiftDefs) {
          vCustom[cs.code][nurse.id].push(m.binary(`C_${cs.code}_${nurse.id}_d${d}`));
        }
      } else {
        // Placeholder reference when day is omitted in subset check
        vD[nurse.id].push(null as unknown as Var);
        vE[nurse.id].push(null as unknown as Var);
        vN[nurse.id].push(null as unknown as Var);
        for (const cs of customShiftDefs) {
          vCustom[cs.code][nurse.id].push(null as unknown as Var);
        }
      }
    }
  }

  const getCustomShiftBase = (cs: CustomShiftDef): "D" | "E" | "N" | "O" =>
    cs.baseShift ?? (cs.countsAsWorkDay ? "D" : "O");

  const filterActiveVars = (vars: Var[]): Var[] =>
    elasticMode ? vars.filter(Boolean) : vars.filter((v) => v && v.ub > 0);

  const getAllExplicitDayVars = (nurseId: string, idx: number): Var[] =>
    filterActiveVars([
      vD[nurseId][idx],
      vE[nurseId][idx],
      vN[nurseId][idx],
      ...customShiftDefs.map((cs) => vCustom[cs.code][nurseId][idx]),
    ]);

  const getNurseDayWorkVars = (nurseId: string, idx: number): Var[] => {
    const vars: Var[] = [
      vD[nurseId][idx],
      vE[nurseId][idx],
      vN[nurseId][idx],
    ];
    for (const cs of customShiftDefs) {
      if (getCustomShiftBase(cs) !== "O") {
        vars.push(vCustom[cs.code][nurseId][idx]);
      }
    }
    return filterActiveVars(vars);
  };

  const getNurseDaytimeVars = (nurseId: string, idx: number): Var[] => {
    const vars: Var[] = [vD[nurseId][idx]];
    for (const cs of customShiftDefs) {
      if (getCustomShiftBase(cs) === "D") {
        vars.push(vCustom[cs.code][nurseId][idx]);
      }
    }
    return filterActiveVars(vars);
  };

  const getNurseNighttimeVars = (nurseId: string, idx: number): Var[] => {
    const vars: Var[] = [vE[nurseId][idx], vN[nurseId][idx]];
    for (const cs of customShiftDefs) {
      const b = getCustomShiftBase(cs);
      if (b === "E" || b === "N") {
        vars.push(vCustom[cs.code][nurseId][idx]);
      }
    }
    return filterActiveVars(vars);
  };

  const getNurseBaseShiftVars = (
    nurseId: string,
    idx: number,
    base: ActiveShiftCode
  ): Var[] => {
    const vars: Var[] = [
      base === "D" ? vD[nurseId][idx] : base === "E" ? vE[nurseId][idx] : vN[nurseId][idx],
    ];
    for (const cs of customShiftDefs) {
      if (getCustomShiftBase(cs) === base) {
        vars.push(vCustom[cs.code][nurseId][idx]);
      }
    }
    return filterActiveVars(vars);
  };

  const getBaseShiftExpr = (
    nurseId: string,
    idx: number,
    base: BaseShiftCode
  ): LinExpr =>
    base === "O"
      ? (expr`1 - ${sum(getNurseDayWorkVars(nurseId, idx))}` as LinExpr)
      : sum(getNurseBaseShiftVars(nurseId, idx, base));

  const getShiftVarsForNurseDay = (shiftCode: ShiftCode, nurseId: string, idx: number): Var[] => {
    const resolved = resolveShiftSelector(shiftCode, state);
    const out = new Set<Var>();
    for (const c of resolved) {
      if (c === "D") {
        if (vD[nurseId]?.[idx]) out.add(vD[nurseId][idx]);
      } else if (c === "E") {
        if (vE[nurseId]?.[idx]) out.add(vE[nurseId][idx]);
      } else if (c === "N") {
        if (vN[nurseId]?.[idx]) out.add(vN[nurseId][idx]);
      } else if (vCustom[c]?.[nurseId]?.[idx]) {
        out.add(vCustom[c][nurseId][idx]);
      }
    }
    return filterActiveVars(Array.from(out));
  };

  const getShiftExpr = (
    selectors: ShiftCode | readonly ShiftCode[],
    nurseId: string,
    idx: number
  ): LinExpr => {
    const list = typeof selectors === "string" ? [selectors] : selectors;
    const resolved = new Set(list.flatMap((s) => resolveShiftSelector(s, state)));
    const explicitSet = new Set(list.flatMap((s) => getShiftVarsForNurseDay(s, nurseId, idx)));
    if (resolved.has("O")) {
      const unmatched = getAllExplicitDayVars(nurseId, idx).filter((v) => !explicitSet.has(v));
      return expr`1 - ${sum(unmatched)}` as LinExpr;
    }
    return sum(Array.from(explicitSet));
  };

  const SHIFT_LABEL_JA: Record<BaseShiftCode, string> = {
    D: "日勤(D)",
    E: "準夜勤(E)",
    N: "深夜勤(N)",
    O: "公休(O)",
  };
  const SHIFT_SHORT_JA: Record<BaseShiftCode, string> = {
    D: "日",
    E: "準",
    N: "深",
    O: "休",
  };
  const transMatrix = getShiftTransitionMatrix(config);

  // 1. At most 1 explicit shift per day per nurse, and Daytime-only nurses (nightOk === false)
  for (const nurse of nurses) {
    for (let d = 1; d <= numDays; d++) {
      if (!isDayIncluded(d)) continue;
      const idx = d - 1;
      const allDayShiftVars = getAllExplicitDayVars(nurse.id, idx);
      addTrackedConstraint(
        expr`${sum(allDayShiftVars)} <= 1`,
        {
          name: `one_shift_${nurse.id}_d${d}`,
          category: "coverage",
          labelJa: `${config.month}/${d}: ${nurse.name}(${nurse.id}) \u306F1日1\u30B7\u30D5\u30C8\u307E\u3067（重複不可）`,
          relatedNurseIds: [nurse.id],
          relatedDay: d,
        }
      );

      if (!nurse.nightOk) {
        addTrackedConstraint(
          expr`${sum(getNurseNighttimeVars(nurse.id, idx))} <= 0`,
          {
            name: `day_only_${nurse.id}_d${d}`,
            category: "skill",
            labelJa: `${config.month}/${d}: ${nurse.name}(${nurse.id}) \u306F日勤専従（準夜勤\u30FB深夜勤\u306E配置不可）`,
            relatedNurseIds: [nurse.id],
            relatedDay: d,
            relaxSuggestion: `${nurse.name}\u3055\u3093\u306E夜勤固定指定\u3092解除\u3059\u308B\u304B、日勤\u307E\u305F\u306F公休\u306B変更\u3057\u3066\u304F\u3060\u3055\u3044。`,
          }
        );
      }

      if (nurse.forbiddenShifts && nurse.forbiddenShifts.length > 0) {
        if (nurse.forbiddenShifts.includes("D")) {
          addTrackedConstraint(
            expr`${sum(getNurseDaytimeVars(nurse.id, idx))} <= 0`,
            {
              name: `forbid_contract_D_${nurse.id}_d${d}`,
              category: "skill",
              labelJa: `${config.month}/${d}: ${nurse.name}(${nurse.id}) \u306F夜勤専従（日勤帯\u306E配置不可）`,
              relatedNurseIds: [nurse.id],
              relatedDay: d,
              relaxSuggestion: `${nurse.name}\u3055\u3093\u306E日勤固定指定\u3092解除\u3059\u308B\u304B、夜勤専従契約\u3092変更\u3057\u3066\u304F\u3060\u3055\u3044。`,
            }
          );
        }
        if (nurse.forbiddenShifts.includes("E")) {
          addTrackedConstraint(
            expr`${sum(getNurseBaseShiftVars(nurse.id, idx, "E"))} <= 0`,
            {
              name: `forbid_contract_E_${nurse.id}_d${d}`,
              category: "skill",
              labelJa: `${config.month}/${d}: ${nurse.name}(${nurse.id}) \u306F準夜勤免除（準夜勤\u306E配置不可）`,
              relatedNurseIds: [nurse.id],
              relatedDay: d,
              relaxSuggestion: `${nurse.name}\u3055\u3093\u306E準夜勤指定\u3092解除\u3059\u308B\u304B、準夜勤免除契約\u3092変更\u3057\u3066\u304F\u3060\u3055\u3044。`,
            }
          );
        }
        if (nurse.forbiddenShifts.includes("N")) {
          addTrackedConstraint(
            expr`${sum(getNurseBaseShiftVars(nurse.id, idx, "N"))} <= 0`,
            {
              name: `forbid_contract_N_${nurse.id}_d${d}`,
              category: "skill",
              labelJa: `${config.month}/${d}: ${nurse.name}(${nurse.id}) \u306F深夜勤免除（深夜勤\u306E配置不可）`,
              relatedNurseIds: [nurse.id],
              relatedDay: d,
              relaxSuggestion: `${nurse.name}\u3055\u3093\u306E深夜勤指定\u3092解除\u3059\u308B\u304B、深夜勤免除契約\u3092変更\u3057\u3066\u304F\u3060\u3055\u3044。`,
            }
          );
        }
      }

      if (nurse.weekdayOnly) {
        const dow = getDayOfWeek(config.year, config.month, d);
        if (dow === 0 || dow === 6) {
          addTrackedConstraint(
            expr`${sum(getNurseDayWorkVars(nurse.id, idx))} <= 0`,
            {
              name: `weekday_only_${nurse.id}_d${d}`,
              category: "monthly",
              labelJa: `${config.month}/${d}(${WEEKDAY_NAMES_JA[dow]}): ${nurse.name}(${nurse.id}) \u306F平日\u306E\u307F勤務契約（土日休）`,
              relatedNurseIds: [nurse.id],
              relatedDay: d,
              relaxSuggestion: `${nurse.name}\u3055\u3093\u306E平日\u306E\u307F勤務契約\u3092解除\u3059\u308B\u304B、土日\u306E出勤固定\u3092変更\u3057\u3066\u304F\u3060\u3055\u3044。`,
            }
          );
        }
      }

      if (nurse.holidaysOff) {
        const holidayName = getJapaneseHolidayName(config.year, config.month, d);
        if (holidayName) {
          addTrackedConstraint(
            expr`${sum(getNurseDayWorkVars(nurse.id, idx))} <= 0`,
            {
              name: `holidays_off_${nurse.id}_d${d}`,
              category: "monthly",
              labelJa: `${config.month}/${d}(${holidayName}): ${nurse.name}(${nurse.id}) \u306F祝日休\u307F契約`,
              relatedNurseIds: [nurse.id],
              relatedDay: d,
              relaxSuggestion: `${nurse.name}\u3055\u3093\u306E祝日休\u307F契約\u3092解除\u3059\u308B\u304B、祝日\u306E出勤固定\u3092変更\u3057\u3066\u304F\u3060\u3055\u3044。`,
            }
          );
        }
      }
    }
  }

  // 2. Previous Month Carryover Constraints (前月末連続性遷移連勤引継)
  if (config.enforcePrevMonthCarryover && isDayIncluded(1)) {
    for (const nurse of nurses) {
      const prev = nurse.prevMonthShifts;
      if (!prev || prev.length === 0) continue;
      const lastPrev = prev[prev.length - 1];
      const secondLastPrev = prev.length >= 2 ? prev[prev.length - 2] : "O";
      const prevBase = getBaseOdenShift(lastPrev, customShiftDefs);

      if (prevBase !== "O") {
        const rowPolicy = transMatrix[prevBase];
        const reqTarget = (["D", "E", "N", "O"] as const).find(
          (t) => rowPolicy[t] === "require"
        );
        if (reqTarget) {
          addTrackedConstraint(
            expr`${getBaseShiftExpr(nurse.id, 0, reqTarget)} >= 1`,
            {
              name: `carryover_${prevBase}_to_Req_${reqTarget}_${nurse.id}_d1`,
              category: "carryover",
              ruleKey: `trans_${prevBase}_${reqTarget}`,
              labelJa: `前月引\u304D継\u304E(${SHIFT_SHORT_JA[prevBase]}→${SHIFT_SHORT_JA[reqTarget]}必須): ${nurse.name}(${nurse.id}) \u306F前月末日\u304C${SHIFT_LABEL_JA[prevBase]}\u306E\u305F\u3081、${config.month}/1\u306F${SHIFT_LABEL_JA[reqTarget]}必須`,
              relatedNurseIds: [nurse.id],
              relatedDay: 1,
              relaxSuggestion: `\u30B7\u30D5\u30C8遷移\u30DE\u30C8\u30EA\u30AF\u30B9\u306E「${SHIFT_SHORT_JA[prevBase]}→${SHIFT_SHORT_JA[reqTarget]} 必須」\u3092解除\u3059\u308B\u304B、${nurse.name}\u3055\u3093\u306E${config.month}/1\u306E固定\u30B7\u30D5\u30C8\u3092解除\u3057\u3066\u304F\u3060\u3055\u3044。`,
            }
          );
        } else {
          for (const toShift of ["D", "E", "N", "O"] as const) {
            if (rowPolicy[toShift] === "forbid") {
              const toExpr = getBaseShiftExpr(nurse.id, 0, toShift);
              if (toExpr.terms.size === 0 && !toExpr.constant) continue;
              addTrackedConstraint(
                expr`${toExpr} <= 0`,
                {
                  name: `carryover_${prevBase}_to_${toShift}_${nurse.id}_d1`,
                  category: "carryover",
                  ruleKey: `trans_${prevBase}_${toShift}`,
                  labelJa: `前月引\u304D継\u304E: ${nurse.name}(${nurse.id}) \u306F前月末日\u304C${SHIFT_LABEL_JA[prevBase]}\u306E\u305F\u3081、${config.month}/1\u306E${SHIFT_LABEL_JA[toShift]}\u306F禁止`,
                  relatedNurseIds: [nurse.id],
                  relatedDay: 1,
                  relaxSuggestion: `${nurse.name}\u3055\u3093\u306E${config.month}/1\u306E固定\u30B7\u30D5\u30C8\u3092解除\u3059\u308B\u304B、前月引\u304D継\u304E制約\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
                }
              );
            }
          }
        }
      }

      // Consecutive work days across month boundary
      const tailStreak = getPrevMonthTailWorkStreak(prev, customShiftDefs);
      const maxConsec = nurse.maxConsecutiveWorkDays ?? config.maxConsecutiveWorkDays;
      if (tailStreak > 0 && maxConsec >= 1) {
        const windowInCurrentMonth = Math.max(1, maxConsec + 1 - tailStreak);
        let allWindowDaysIncluded = windowInCurrentMonth >= 1 && windowInCurrentMonth <= numDays;
        for (let k = 1; k <= windowInCurrentMonth; k++) {
          if (!isDayIncluded(k)) allWindowDaysIncluded = false;
        }
        if (allWindowDaysIncluded) {
          const boundaryVars: Var[] = [];
          for (let k = 0; k < windowInCurrentMonth; k++) {
            boundaryVars.push(...getNurseDayWorkVars(nurse.id, k));
          }
          const allowedInWindow = maxConsec - tailStreak;
          addTrackedConstraint(
            expr`${sum(boundaryVars)} <= ${allowedInWindow}`,
            {
              name: `carryover_consec_${nurse.id}_d1_to_d${windowInCurrentMonth}`,
              category: "carryover",
              ruleKey: "consecutive",
              labelJa: `前月引\u304D継\u304E連勤制限: ${nurse.name}(${nurse.id}) \u306F前月末\u306B${tailStreak}連勤中\u306E\u305F\u3081、${config.month}/1〜${config.month}/${windowInCurrentMonth}\u306E間\u306B必\u305A公休\u304C必要（最大${maxConsec}連勤）`,
              relatedNurseIds: [nurse.id],
              relatedDay: windowInCurrentMonth,
              relaxSuggestion: `最大連勤日数\u306E上限（現在:${maxConsec}連勤）\u3092緩和\u3059\u308B\u304B、月初\u306E出勤指定\u3092調整\u3057\u3066\u304F\u3060\u3055\u3044。`,
            }
          );
        }
      }
    }
  }

  // 3. 3-Shift Forbidden Transitions within the Current Month (driven by ShiftTransitionMatrix)
  for (const nurse of nurses) {
    for (let d = 1; d < numDays; d++) {
      if (!isDayIncluded(d) || !isDayIncluded(d + 1)) continue;
      const idx = d - 1;
      const nextIdx = d;

      for (const fromShift of ["D", "E", "N"] as const) {
        const fromVars = getNurseBaseShiftVars(nurse.id, idx, fromShift);
        if (fromVars.length === 0) continue;
        const rowPolicy = transMatrix[fromShift];
        const reqTarget = (["D", "E", "N", "O"] as const).find(
          (t) => rowPolicy[t] === "require"
        );

        if (reqTarget) {
          const toReqExpr = getBaseShiftExpr(nurse.id, nextIdx, reqTarget);
          addTrackedConstraint(
            expr`${sum(fromVars)} - ${toReqExpr} <= 0`,
            {
              name: `trans_${fromShift}_to_Req_${reqTarget}_${nurse.id}_d${d}`,
              category: "transition",
              ruleKey: `trans_${fromShift}_${reqTarget}`,
              labelJa: `\u30B7\u30D5\u30C8遷移必須(${SHIFT_SHORT_JA[fromShift]}→${SHIFT_SHORT_JA[reqTarget]}): ${nurse.name}(${nurse.id}) \u306E ${config.month}/${d}${SHIFT_LABEL_JA[fromShift]}\u306E翌日(${config.month}/${d + 1})\u306F${SHIFT_LABEL_JA[reqTarget]}必須`,
              relatedNurseIds: [nurse.id],
              relatedDay: d,
              relaxSuggestion: `\u30B7\u30D5\u30C8遷移\u30DE\u30C8\u30EA\u30AF\u30B9\u306E「${SHIFT_SHORT_JA[fromShift]}→${SHIFT_SHORT_JA[reqTarget]} 必須」\u3092解除\u3059\u308B\u304B、${nurse.name}\u3055\u3093\u306E固定\u30B7\u30D5\u30C8\u3092調整\u3057\u3066\u304F\u3060\u3055\u3044。`,
            }
          );
        } else {
          for (const toShift of ["D", "E", "N", "O"] as const) {
            if (rowPolicy[toShift] === "forbid") {
              const toExpr = getBaseShiftExpr(nurse.id, nextIdx, toShift);
              if (toExpr.terms.size === 0 && !toExpr.constant) continue;
              addTrackedConstraint(
                expr`${sum(fromVars)} + ${toExpr} <= 1`,
                {
                  name: `trans_${fromShift}_to_${toShift}_${nurse.id}_d${d}`,
                  category: "transition",
                  ruleKey: `trans_${fromShift}_${toShift}`,
                  labelJa: `\u30B7\u30D5\u30C8遷移禁止(${SHIFT_SHORT_JA[fromShift]}→${SHIFT_SHORT_JA[toShift]}): ${nurse.name}(${nurse.id}) \u306E ${config.month}/${d}${SHIFT_LABEL_JA[fromShift]} → ${config.month}/${d + 1}${SHIFT_LABEL_JA[toShift]} \u306F禁止`,
                  relatedNurseIds: [nurse.id],
                  relatedDay: d,
                  relaxSuggestion: `${nurse.name}\u3055\u3093\u306E${config.month}/${d}〜${d + 1}\u306E固定\u30B7\u30D5\u30C8指定\u307E\u305F\u306F\u30B7\u30D5\u30C8遷移\u30DE\u30C8\u30EA\u30AF\u30B9\u3092見直\u3057\u3066\u304F\u3060\u3055\u3044。`,
                }
              );
            }
          }
        }
      }
    }
  }

  // 4. Max Consecutive Working Days
  for (const nurse of nurses) {
    const maxConsec = nurse.maxConsecutiveWorkDays ?? config.maxConsecutiveWorkDays;
    const windowSize = maxConsec + 1;
    for (let startDay = 1; startDay <= numDays - maxConsec; startDay++) {
      const endDay = startDay + maxConsec;
      let windowIncluded = true;
      for (let d = startDay; d <= endDay; d++) {
        if (!isDayIncluded(d)) {
          windowIncluded = false;
          break;
        }
      }
      if (!windowIncluded) continue;

      const windowVars: Var[] = [];
      for (let k = 0; k < windowSize; k++) {
        const idx = startDay - 1 + k;
        windowVars.push(...getNurseDayWorkVars(nurse.id, idx));
      }
      addTrackedConstraint(
        expr`${sum(windowVars)} <= ${maxConsec}`,
        {
          name: `consec_work_${nurse.id}_d${startDay}_to_d${endDay}`,
          category: "consecutive",
          ruleKey: "consecutive",
          labelJa: `最大${maxConsec}連勤制限: ${nurse.name}(${nurse.id}) \u306E ${config.month}/${startDay}〜${config.month}/${endDay}（${windowSize}日間）\u3067最低1日\u306F公休\u304C必要`,
          relatedNurseIds: [nurse.id],
          relatedDay: startDay,
          relaxSuggestion: `最大連続勤務日数（現在:${maxConsec}日）\u3092${maxConsec + 1}日\u306B緩和\u3059\u308B\u304B、出勤固定\u3092調整\u3057\u3066\u304F\u3060\u3055\u3044。`,
        }
      );
    }
  }

  // 5. Monthly Workload Bounds & 36 Agreement (only when building the full monthly model)
  if (!onlyDays) {
    const weekendDayIndices: number[] = [];
    for (let d = 1; d <= numDays; d++) {
      const dow = getDayOfWeek(config.year, config.month, d);
      if (dow === 0 || dow === 6) {
        weekendDayIndices.push(d - 1);
      }
    }

    for (const nurse of nurses) {
      const allWorkVars: Var[] = [];
      const allNightVars: Var[] = [];
      for (let idx = 0; idx < numDays; idx++) {
        allWorkVars.push(...getNurseDayWorkVars(nurse.id, idx));
        allNightVars.push(...getNurseNighttimeVars(nurse.id, idx));
      }

      const effectiveMinOff = nurse.minMonthlyDaysOff ?? config.minMonthlyDaysOff;
      const maxWorkDays = numDays - effectiveMinOff;
      addTrackedConstraint(
        expr`${sum(allWorkVars)} <= ${maxWorkDays}`,
        {
          name: `monthly_off_min_${nurse.id}`,
          category: "monthly",
          ruleKey: "monthlyDaysOff",
          labelJa: `月間最低公休数(${effectiveMinOff}日以上): ${nurse.name}(${nurse.id}) \u306E月間勤務日数\u306F最大${maxWorkDays}日\u307E\u3067`,
          relatedNurseIds: [nurse.id],
          relaxSuggestion: `月間最低公休日数（現在:${effectiveMinOff}日）\u30921日減\u3089\u3059\u304B、日別\u306E必要人数\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
        }
      );

      if (typeof nurse.maxMonthlyWorkDays === "number") {
        const maxContractWork = nurse.maxMonthlyWorkDays;
        addTrackedConstraint(
          expr`${sum(allWorkVars)} <= ${maxContractWork}`,
          {
            name: `monthly_work_max_${nurse.id}`,
            category: "monthly",
            labelJa: `月間最大勤務日数(${maxContractWork}日以下): ${nurse.name}(${nurse.id}) \u306E月間勤務日数\u306F最大${maxContractWork}日\u307E\u3067`,
            relatedNurseIds: [nurse.id],
            relaxSuggestion: `${nurse.name}\u3055\u3093個人\u306E月間最大勤務日数（現在:${maxContractWork}日）\u3092引\u304D上\u3052\u308B\u304B、出勤固定\u3092減\u3089\u3057\u3066\u304F\u3060\u3055\u3044。`,
          }
        );
      }

      const effectiveMinWork = nurse.minMonthlyWorkDays ?? config.minMonthlyWorkDays;
      if (effectiveMinWork > 0) {
        addTrackedConstraint(
          expr`${sum(allWorkVars)} >= ${effectiveMinWork}`,
          {
            name: `monthly_work_min_${nurse.id}`,
            category: "monthly",
            ruleKey: "minMonthlyWorkDays",
            labelJa: `月間最低勤務日数(${effectiveMinWork}日以上): ${nurse.name}(${nurse.id}) \u306E最低勤務日数確保`,
            relatedNurseIds: [nurse.id],
            relaxSuggestion: `${nurse.name}\u3055\u3093個人\u306E月間最低勤務日数（現在:${effectiveMinWork}日）\u3092引\u304D下\u3052\u308B\u304B、公休固定\u306E日数\u3092減\u3089\u3057\u3066\u304F\u3060\u3055\u3044。`,
          }
        );
      }

      if (nurse.nightOk) {
        const effectiveMaxNight =
          nurse.maxMonthlyNightShifts ?? config.maxMonthlyNightShifts;

        addTrackedConstraint(
          expr`${sum(allNightVars)} <= ${effectiveMaxNight}`,
          {
            name: `monthly_night_max_${nurse.id}`,
            category: "monthly",
            ruleKey: "monthlyNightCap",
            labelJa: `月間夜勤上限(${effectiveMaxNight}回以下): ${nurse.name}(${nurse.id}) \u306E準夜＋深夜合計\u306F月${effectiveMaxNight}回\u307E\u3067`,
            relatedNurseIds: [nurse.id],
            relaxSuggestion: `月間夜勤上限（現在:${effectiveMaxNight}回）\u3092増\u3084\u3059\u304B、準夜\u30FB深夜\u306E必要人数\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
          }
        );
      }

      if (config.requireWeekendOff && weekendDayIndices.length >= 2) {
        const weekendWorkVars: Var[] = [];
        for (const wIdx of weekendDayIndices) {
          weekendWorkVars.push(...getNurseDayWorkVars(nurse.id, wIdx));
        }
        const maxWeekendWork = Math.max(0, weekendDayIndices.length - 2);
        addTrackedConstraint(
          expr`${sum(weekendWorkVars)} <= ${maxWeekendWork}`,
          {
            name: `weekend_off_${nurse.id}`,
            category: "monthly",
            ruleKey: "requireWeekendOff",
            labelJa: `週末公休確保: ${nurse.name}(${nurse.id}) \u306F土日\u306E\u3046\u3061最低2日以上\u3092公休\u306B\u3059\u308B`,
            relatedNurseIds: [nurse.id],
            relaxSuggestion: `「週末休\u307F\u306E確保」\u30EB\u30FC\u30EB\u3092OFF\u306B\u3059\u308B\u304B、土日日勤\u306E必要人数\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
          }
        );
      }

      // 5b. 36協定（時間外労働月間上限 & 直近1年累計上限）
      if (config.enforce36Agreement) {
        const prev11Hours = nurse.yearly36Stats?.prev11MonthsOvertimeHours ?? 0;
        const remainingAnnualHours = Math.max(0, config.maxAnnualOvertimeHours - prev11Hours);
        const effectiveOvertimeCap = Math.min(config.maxMonthlyOvertimeHours, remainingAnnualHours);

        const excessWorkVar = m.continuous(`excess_work_${nurse.id}`, {
          lb: 0,
        });
        // excessWorkVar >= sum(allWorkVars) - 20
        m.constraint(expr`${sum(allWorkVars)} - ${excessWorkVar} <= 20`, `excess_work_def_${nurse.id}`);

        const customOvertimeTerms: LinExpr[] = customShiftDefs.map(
          (cs) => expr`${cs.overtimeHoursPerShift ?? 0.5} * ${sum(vCustom[cs.code][nurse.id])}` as LinExpr
        );

        const monthOvertimeExpr =
          customOvertimeTerms.length > 0
            ? expr`1.0 * ${sum(vD[nurse.id])} + 1.5 * ${sum(vE[nurse.id])} + 2.0 * ${sum(vN[nurse.id])} + ${sum(customOvertimeTerms)} + 8.0 * ${excessWorkVar}`
            : expr`1.0 * ${sum(vD[nurse.id])} + 1.5 * ${sum(vE[nurse.id])} + 2.0 * ${sum(vN[nurse.id])} + 8.0 * ${excessWorkVar}`;

        addTrackedConstraint(
          expr`${monthOvertimeExpr} <= ${effectiveOvertimeCap}`,
          {
            name: `labor36_overtime_${nurse.id}`,
            category: "labor_36",
            ruleKey: "enforce36Agreement",
            labelJa: `36協定 時間外労働上限: ${nurse.name}(${nurse.id}) \u306E当月時間外 <= ${effectiveOvertimeCap}h（過去11\u30F6月累計:${prev11Hours}h / 年間上限:${config.maxAnnualOvertimeHours}h\u30FB月上限:${config.maxMonthlyOvertimeHours}h）`,
            relatedNurseIds: [nurse.id],
            relaxSuggestion: `36協定\u306E年間時間外上限（現在:${config.maxAnnualOvertimeHours}h）\u307E\u305F\u306F月間上限（現在:${config.maxMonthlyOvertimeHours}h）\u3092調整\u3059\u308B\u304B、${nurse.name}\u3055\u3093\u306E公休\u3092増\u3084\u3057\u3066\u304F\u3060\u3055\u3044。`,
          }
        );
      }
    }
  }

  // 6. Daily Shift Coverage & Unified Skill / Role / Group Coverage
  const activeSkillDefs = state.skillDefs ?? createDefaultSkillDefs();

  for (let d = 1; d <= numDays; d++) {
    if (!isDayIncluded(d)) continue;
    const idx = d - 1;
    const dow = getDayOfWeek(config.year, config.month, d);
    const dowLabel = WEEKDAY_NAMES_JA[dow];
    const req = getRequiredDailyCoverage(state, d);

    for (const s of ["D", "E", "N"] as const) {
      const hasDateCoverage = customRules.some(
        (r) => r.enabled && r.isHard !== false && r.kind === "date_coverage" && r.day === d && r.shift === s
      );
      if (config.enforceSkillCoverage && !hasDateCoverage) {
        const hasRule = customRules.some((r) => {
          if (r.attribute && r.attribute !== "all") return false;
          if (!r.shifts?.includes(s)) return false;
          if (typeof r.minCount !== "number" || r.minCount <= 0) return false;
          return isStaffingRuleApplicableOnDay(r, d, config);
        });
        if (hasRule) continue;
      }

      const dayVars = nurses.flatMap((n) => getShiftVarsForNurseDay(s, n.id, idx));
      addTrackedConstraint(expr`${sum(dayVars)} >= ${req[s]}`, {
        name: `cov_${s}_d${d}`,
        category: "coverage",
        ruleKey: "dailyCoverage",
        labelJa: `${config.month}/${d}(${dowLabel}) ${SHIFT_LABEL_JA[s]}\u306E必要人数確保 (>= ${req[s]}名)`,
        relatedDay: d,
        relaxSuggestion: `${config.month}/${d}(${dowLabel})\u306E${SHIFT_LABEL_JA[s]}必要人数（${req[s]}名）\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
      });
    }

    // Unified skill / role / group min & max bounds across all SkillDefinitions
    if (config.enforceSkillCoverage) {
      for (const sd of activeSkillDefs) {
        const minByShift: Record<"D" | "E" | "N", number> = {
          D: sd.minDay ?? 0,
          E: sd.minEvening ?? 0,
          N: sd.minNight ?? 0,
        };
        const maxByShift: Record<"D" | "E" | "N", number | undefined> = {
          D: sd.maxDay,
          E: sd.maxEvening,
          N: sd.maxNight,
        };
        const hasAnyBound =
          minByShift.D > 0 ||
          minByShift.E > 0 ||
          minByShift.N > 0 ||
          typeof maxByShift.D === "number" ||
          typeof maxByShift.E === "number" ||
          typeof maxByShift.N === "number";
        if (!hasAnyBound) continue;

        const holders = nurses.filter((n) =>
          doesNurseMatchAttribute(n, sd.code, activeSkillDefs)
        );

        const hasStaffingOverride = (s: ActiveShiftCode, bound: "min" | "max") =>
          customRules.some((r) => {
            if ((r.attribute ?? "all") !== sd.code) return false;
            if (!r.shifts?.includes(s)) return false;
            if (!isStaffingRuleApplicableOnDay(r, d, config)) return false;
            return bound === "min"
              ? typeof r.minCount === "number"
              : typeof r.maxCount === "number";
          });

        for (const s of ["D", "E", "N"] as const) {
          const minReq = minByShift[s];
          if (minReq > 0 && !hasStaffingOverride(s, "min")) {
            addTrackedConstraint(
              expr`${sum(holders.flatMap((n) => getShiftVarsForNurseDay(s, n.id, idx)))} >= ${minReq}`,
              {
                name: `skill_${sd.code}_${s}_d${d}`,
                category: "skill",
                ruleKey: `skill_${sd.code}`,
                labelJa: `${config.month}/${d}(${dowLabel}) ${SHIFT_LABEL_JA[s]}\u306E「${sd.label}」配置 (>= ${minReq}名)`,
                relatedDay: d,
                relaxSuggestion: `「${sd.label}」\u306E${SHIFT_LABEL_JA[s]}必要人数（${minReq}名）\u3092緩和\u3059\u308B\u304B保持者\u3092増\u3084\u3057\u3066\u304F\u3060\u3055\u3044。`,
              }
            );
          }

          const maxCap = maxByShift[s];
          if (
            typeof maxCap === "number" &&
            maxCap >= 0 &&
            holders.length > 0 &&
            !hasStaffingOverride(s, "max")
          ) {
            addTrackedConstraint(
              expr`${sum(holders.flatMap((n) => getShiftVarsForNurseDay(s, n.id, idx)))} <= ${maxCap}`,
              {
                name: `skill_max_${sd.code}_${s}_d${d}`,
                category: "skill",
                ruleKey: `skill_${sd.code}`,
                labelJa: `${config.month}/${d}(${dowLabel}) ${SHIFT_LABEL_JA[s]}\u306E「${sd.label}」人数上限 (<= ${maxCap}名)`,
                relatedDay: d,
                relaxSuggestion: `「${sd.label}」\u306E${SHIFT_LABEL_JA[s]}上限人数（現在:${maxCap}名）\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
              }
            );
          }
        }
      }
    }
  }

  // 7. Pair Relations: Incompatible NG Pairs (同時配置禁止) & Preceptor Pairs (同行配置) across target shifts
  const nurseMap = new Map(nurses.map((n) => [n.id, n]));
  for (const rel of relations) {
    if (rel.type !== "ng_pair") continue;
    if (rel.enabled === false || (!config.enforceNgPairs && rel.enabled !== true)) continue;
    const nA = nurseMap.get(rel.nurseA);
    const nB = nurseMap.get(rel.nurseB);
    if (!nA || !nB) continue;
    const targetShifts: ShiftCode[] = rel.shifts?.length ? rel.shifts : ["E", "N"];

    for (let d = 1; d <= numDays; d++) {
      if (!isDayIncluded(d)) continue;
      const idx = d - 1;
      for (const s of targetShifts) {
        const varsA = getShiftVarsForNurseDay(s, nA.id, idx);
        const varsB = getShiftVarsForNurseDay(s, nB.id, idx);
        if (varsA.length === 0 || varsB.length === 0) continue;
        addTrackedConstraint(
          expr`${sum(varsA)} + ${sum(varsB)} <= 1`,
          {
            name: `ng_pair_${nA.id}_${nB.id}_${s}_d${d}`,
            category: "ng_pair",
            ruleKey: "enforceNgPairs",
            labelJa: `${config.month}/${d} ${SHIFT_LABEL_JA[s as ActiveShiftCode] ?? s}: 相性NG\u30DA\u30A2（${nA.name} × ${nB.name}）\u306E同時配置禁止`,
            relatedNurseIds: [nA.id, nB.id],
            relatedDay: d,
            relaxSuggestion: `相性NG\u30DA\u30A2制約\u3092OFF\u306B\u3059\u308B\u304B、${nA.name}\u3055\u3093\u30FB${nB.name}\u3055\u3093\u306E${config.month}/${d}\u306E\u30B7\u30D5\u30C8指定\u3092変更\u3057\u3066\u304F\u3060\u3055\u3044。`,
            isHard: rel.isHard,
            softWeight: rel.penaltyWeight,
          }
        );
      }
    }
  }

  for (const rel of relations) {
    if (rel.type !== "preceptor") continue;
    if (!config.enforcePreceptorPairs && rel.enabled === false) continue;
    const nA = nurseMap.get(rel.nurseA);
    const nB = nurseMap.get(rel.nurseB);
    if (!nA || !nB) continue;
    const targetShifts: ShiftCode[] = rel.shifts?.length ? rel.shifts : ["E", "N"];

    for (let d = 1; d <= numDays; d++) {
      if (!isDayIncluded(d)) continue;
      const idx = d - 1;
      for (const s of targetShifts) {
        const varsA = getShiftVarsForNurseDay(s, nA.id, idx);
        const varsB = getShiftVarsForNurseDay(s, nB.id, idx);
        if (varsA.length === 0 || varsB.length === 0) continue;
        addTrackedConstraint(
          expr`${sum(varsA)} - ${sum(varsB)} <= 0`,
          {
            name: `preceptor_${nA.id}_${nB.id}_${s}_d${d}`,
            category: "skill",
            ruleKey: "enforcePreceptorPairs",
            labelJa: `${config.month}/${d} ${SHIFT_LABEL_JA[s as ActiveShiftCode] ?? s}: \u30D7\u30EA\u30BB\u30D7\u30BF\u30FC同行配置（新人:${nA.name} ➔ 指導:${nB.name}）`,
            relatedNurseIds: [nA.id, nB.id],
            relatedDay: d,
            relaxSuggestion: `\u30D7\u30EA\u30BB\u30D7\u30BF\u30FC同行\u30EB\u30FC\u30EB\u3092OFF\u306B\u3059\u308B\u304B、${nA.name}\u3055\u3093\u30FB${nB.name}\u3055\u3093\u306E休日希望\u3092調整\u3057\u3066\u304F\u3060\u3055\u3044。`,
            isHard: rel.isHard,
            softWeight: rel.penaltyWeight,
          }
        );
      }
    }
  }

  // 8. Hard Shift Preferences (有給休暇確定希望)
  const nurseById = new Map(nurses.map((n) => [n.id, n]));
  if (config.enforceHardRequests) {
    for (const pref of preferences) {
      if (!pref.isHard) continue;
      if (pref.day < 1 || pref.day > numDays || !isDayIncluded(pref.day)) continue;
      const nurse = nurseById.get(pref.nurseId);
      if (!nurse) continue;
      const idx = pref.day - 1;

      const meta = getShiftMeta(pref.shift, customShiftDefs);
      addTrackedConstraint(expr`${getShiftExpr(pref.shift, nurse.id, idx)} >= 1`, {
        name: `req_hard_${pref.shift}_${nurse.id}_d${pref.day}`,
        category: "request",
        ruleKey: "enforceHardRequests",
        labelJa: `${config.month}/${pref.day}: ${nurse.name}(${nurse.id}) \u306E${meta.label}確定指定 [理由: ${pref.reason}]`,
        relatedNurseIds: [nurse.id],
        relatedDay: pref.day,
        relaxSuggestion: `${nurse.name}\u3055\u3093\u306E${config.month}/${pref.day}\u306E確定希望\u3092\u30BD\u30D5\u30C8希望\u306B変更\u3059\u308B\u304B、他\u30B9\u30BF\u30C3\u30D5\u3068日程調整\u3057\u3066\u304F\u3060\u3055\u3044。`,
      });
    }
  }

  // 9. Active Custom Rules (設定追加個別制約回数配置基準)
  for (const rule of customRules) {
    if (!rule.enabled) continue;
    const addRuleConstraint = (
      c: Constraint | ReturnType<typeof expr>,
      meta: ConstraintMeta
    ) =>
      addTrackedConstraint(c, {
        ...meta,
        isHard: rule.isHard,
        softWeight: rule.penaltyWeight,
      });

    if (rule.kind === "pin_shift" && rule.nurseId && rule.day && rule.shift) {
      if (rule.day < 1 || rule.day > numDays || !isDayIncluded(rule.day)) continue;
      const nurse = nurseById.get(rule.nurseId);
      if (!nurse) continue;
      const idx = rule.day - 1;
      const cName = `custom_pin_${rule.id}_${nurse.id}_d${rule.day}_${rule.shift}`;
      addRuleConstraint(expr`${getShiftExpr(rule.shift, nurse.id, idx)} >= 1`, {
        name: cName,
        category: "custom",
        labelJa: `${rule.description}`,
        relatedNurseIds: [nurse.id],
        relatedDay: rule.day,
        relaxSuggestion: `追加\u3055\u308C\u305F個別\u30EB\u30FC\u30EB「${rule.description}」\u3092解除\u307E\u305F\u306F変更\u3057\u3066\u304F\u3060\u3055\u3044。`,
      });
    } else if (
      rule.kind === "date_coverage" &&
      rule.isHard === false &&
      rule.day &&
      rule.shift &&
      typeof rule.minStaff === "number"
    ) {
      if (rule.day >= 1 && rule.day <= numDays && isDayIncluded(rule.day)) {
        const idx = rule.day - 1;
        const dayVars = nurses.flatMap((n) => getShiftVarsForNurseDay(rule.shift!, n.id, idx));
        if (dayVars.length > 0) {
          addRuleConstraint(expr`${sum(dayVars)} >= ${rule.minStaff}`, {
            name: `custom_date_cov_${rule.id}_d${rule.day}`,
            category: "coverage",
            labelJa: `${rule.description}`,
            relatedDay: rule.day,
            relaxSuggestion: `特定日人数\u30EB\u30FC\u30EB「${rule.description}」\u306E必要人数\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
          });
        }
      }
    } else if (rule.kind === "forbid_shift" && rule.nurseId && rule.day && rule.forbidShifts?.length) {
      if (rule.day < 1 || rule.day > numDays || !isDayIncluded(rule.day)) continue;
      const nurse = nurseById.get(rule.nurseId);
      if (!nurse) continue;
      const idx = rule.day - 1;
      addRuleConstraint(expr`${getShiftExpr(rule.forbidShifts, nurse.id, idx)} <= 0`, {
        name: `custom_forbid_${rule.id}_${nurse.id}_d${rule.day}`,
        category: "custom",
        labelJa: `${rule.description}`,
        relatedNurseIds: [nurse.id],
        relatedDay: rule.day,
        relaxSuggestion: `追加\u3055\u308C\u305F禁止\u30EB\u30FC\u30EB「${rule.description}」\u3092解除\u3057\u3066\u304F\u3060\u3055\u3044。`,
      });
    } else if (rule.kind === "staffing_rule" && rule.shifts?.length) {
      if (!config.enforceSkillCoverage) continue;
      const attr = rule.attribute ?? "all";
      const matchingNurses = nurses.filter((n) =>
        doesNurseMatchAttribute(n, attr, activeSkillDefs)
      );
      for (let d = 1; d <= numDays; d++) {
        if (!isDayIncluded(d)) continue;
        if (!isStaffingRuleApplicableOnDay(rule, d, config)) continue;
        const idx = d - 1;
        for (const s of rule.shifts) {
          if (!isDayAllowedForShift(d, s)) continue;
          const shiftExpr = expr`${sum(matchingNurses.map((n) => getShiftExpr(s, n.id, idx)))}`;
          const sLabel =
            SHIFT_LABEL_JA[s as ActiveShiftCode] ??
            getShiftMeta(s, customShiftDefs, state.shiftAliases).label;
          if (typeof rule.minCount === "number" && rule.minCount > 0) {
            addRuleConstraint(expr`${shiftExpr} >= ${rule.minCount}`, {
              name: `staffing_min_${rule.id}_${s}_d${d}`,
              category: "skill",
              labelJa: `${config.month}/${d}: ${rule.description}（${sLabel} >= ${rule.minCount}名）`,
              relatedDay: d,
              relaxSuggestion: `配置\u30EB\u30FC\u30EB「${rule.description}」\u306E必要人数（${rule.minCount}名）\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
            });
          }
          if (matchingNurses.length > 0 && typeof rule.maxCount === "number" && rule.maxCount >= 0) {
            addRuleConstraint(expr`${shiftExpr} <= ${rule.maxCount}`, {
              name: `staffing_max_${rule.id}_${s}_d${d}`,
              category: "skill",
              labelJa: `${config.month}/${d}: ${rule.description}（${sLabel} <= ${rule.maxCount}名）`,
              relatedDay: d,
              relaxSuggestion: `配置\u30EB\u30FC\u30EB「${rule.description}」\u306E上限人数（${rule.maxCount}名）\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
            });
          }
        }
      }
    } else if (!onlyDays && rule.kind === "shift_count_quota" && rule.shift) {
      const targetNurses = nurses.filter((n) => isNurseTargetedByRule(n, rule, activeSkillDefs));
      const shiftMeta = getShiftMeta(rule.shift, customShiftDefs);

      for (const nurse of targetNurses) {
        const prevCount = rule.includePrevMonth
          ? getNursePrevCompletedShiftCount(nurse, rule.shift, customShiftDefs)
          : 0;
        const effectiveMin =
          typeof rule.minCount === "number" ? Math.max(0, rule.minCount - prevCount) : undefined;
        const effectiveMax =
          typeof rule.maxCount === "number" ? rule.maxCount - prevCount : undefined;

        const monthShiftExpr = sum(
          Array.from({ length: numDays }, (_, idx) => getShiftExpr(rule.shift!, nurse.id, idx))
        );

        if (typeof effectiveMin === "number" && effectiveMin > 0) {
          addRuleConstraint(expr`${monthShiftExpr} >= ${effectiveMin}`, {
            name: `quota_min_${rule.id}_${nurse.id}`,
            category: "custom",
            labelJa: `${rule.description}（${nurse.name}(${nurse.id}) \u306E当月「${shiftMeta.label}」>= ${effectiveMin}回）`,
            relatedNurseIds: [nurse.id],
            relaxSuggestion: `追加\u30EB\u30FC\u30EB「${rule.description}」\u306E必要回数\u3092減\u3089\u3059\u304B解除\u3057\u3066\u304F\u3060\u3055\u3044。`,
          });
        }
        if (typeof effectiveMax === "number") {
          addRuleConstraint(expr`${monthShiftExpr} <= ${effectiveMax}`, {
            name: `quota_max_${rule.id}_${nurse.id}`,
            category: "custom",
            labelJa: `${rule.description}（${nurse.name}(${nurse.id}) \u306E当月「${shiftMeta.label}」<= ${effectiveMax}回）`,
            relatedNurseIds: [nurse.id],
            relaxSuggestion: `追加\u30EB\u30FC\u30EB「${rule.description}」\u306E上限回数\u3092緩和\u3059\u308B\u304B解除\u3057\u3066\u304F\u3060\u3055\u3044。`,
          });
        }
      }
    } else if (
      rule.kind === "daily_shift_cap" &&
      rule.shift &&
      (typeof rule.maxStaff === "number" || typeof rule.minStaff === "number")
    ) {
      const shiftMeta = getShiftMeta(rule.shift, customShiftDefs);
      const hasTargetFilter = Boolean(
        (rule.attribute && rule.attribute !== "all") || rule.nurseId
      );
      const targetNurses = hasTargetFilter
        ? nurses.filter((n) => isNurseTargetedByRule(n, rule, activeSkillDefs))
        : nurses;
      for (let d = 1; d <= numDays; d++) {
        if (!isDayIncluded(d)) continue;
        if (typeof rule.startDay === "number" && d < rule.startDay) continue;
        if (typeof rule.endDay === "number" && d > rule.endDay) continue;
        if (!isDayAllowedForShift(d, rule.shift)) continue;
        const idx = d - 1;
        const dayShiftVars = targetNurses.flatMap((n) =>
          getShiftVarsForNurseDay(rule.shift!, n.id, idx)
        );
        if (typeof rule.minStaff === "number" && rule.minStaff > 0) {
          addRuleConstraint(expr`${sum(dayShiftVars)} >= ${rule.minStaff}`, {
            name: `daily_min_${rule.id}_d${d}`,
            category: "custom",
            labelJa: `${config.month}/${d}: ${rule.description}（「${shiftMeta.label}」\u306F1日最低${rule.minStaff}名以上）`,
            relatedDay: d,
            relaxSuggestion: `追加\u30EB\u30FC\u30EB「${rule.description}」\u306E1日\u3042\u305F\u308A必要人数\u3092緩和\u3059\u308B\u304B解除\u3057\u3066\u304F\u3060\u3055\u3044。`,
          });
        }
        if (dayShiftVars.length > 0 && typeof rule.maxStaff === "number" && rule.maxStaff >= 0) {
          addRuleConstraint(expr`${sum(dayShiftVars)} <= ${rule.maxStaff}`, {
            name: `daily_cap_${rule.id}_d${d}`,
            category: "custom",
            labelJa: `${config.month}/${d}: ${rule.description}（「${shiftMeta.label}」\u306F1日最大${rule.maxStaff}名\u307E\u3067）`,
            relatedDay: d,
            relaxSuggestion: `追加\u30EB\u30FC\u30EB「${rule.description}」\u306E1日\u3042\u305F\u308A上限人数\u3092緩和\u3059\u308B\u304B解除\u3057\u3066\u304F\u3060\u3055\u3044。`,
          });
        }
      }
    } else if (
      rule.kind === "shift_day_restriction" &&
      rule.shift &&
      (rule.allowedDaysOfWeek?.length ||
        typeof rule.startDay === "number" ||
        typeof rule.endDay === "number")
    ) {
      const allowedSet = rule.allowedDaysOfWeek?.length ? new Set(rule.allowedDaysOfWeek) : null;
      const shiftMeta = getShiftMeta(rule.shift, customShiftDefs);
      for (let d = 1; d <= numDays; d++) {
        if (!isDayIncluded(d)) continue;
        const dow = getDayOfWeek(config.year, config.month, d);
        const okDow = !allowedSet || allowedSet.has(dow);
        const okStart = typeof rule.startDay !== "number" || d >= rule.startDay;
        const okEnd = typeof rule.endDay !== "number" || d <= rule.endDay;
        if (okDow && okStart && okEnd) continue;
        const idx = d - 1;
        const dayShiftVars = nurses.flatMap((n) =>
          getShiftVarsForNurseDay(rule.shift!, n.id, idx)
        );
        if (dayShiftVars.length > 0) {
          addRuleConstraint(expr`${sum(dayShiftVars)} <= 0`, {
            name: `day_restrict_${rule.id}_d${d}`,
            category: "custom",
            labelJa: `${config.month}/${d}(${WEEKDAY_NAMES_JA[dow]}): ${rule.description}（${shiftMeta.label}\u306E配置不可）`,
            relatedDay: d,
            relaxSuggestion: `追加\u30EB\u30FC\u30EB「${rule.description}」\u3092解除\u3057\u3066\u304F\u3060\u3055\u3044。`,
          });
        }
      }
    } else if (
      !onlyDays &&
      rule.kind === "shift_prerequisite" &&
      rule.prereqShift &&
      typeof rule.prereqMinCount === "number" &&
      rule.prereqMinCount > 0 &&
      rule.restrictedShifts?.length
    ) {
      const targetNurses = nurses.filter((n) => isNurseTargetedByRule(n, rule, activeSkillDefs));

      for (const nurse of targetNurses) {
        const prevCount = rule.includePrevMonth
          ? getNursePrevCompletedShiftCount(nurse, rule.prereqShift, customShiftDefs)
          : 0;
        const kReq = Math.max(0, rule.prereqMinCount - prevCount);
        if (kReq <= 0) {
          continue;
        }

        const prereqVarsByDay = Array.from({ length: numDays }, (_, idx) =>
          getShiftVarsForNurseDay(rule.prereqShift!, nurse.id, idx)
        );

        for (let d = 1; d <= numDays; d++) {
          const idx = d - 1;
          const rVars: Var[] = [];
          for (const rs of rule.restrictedShifts) {
            rVars.push(...getShiftVarsForNurseDay(rs, nurse.id, idx));
          }
          if (rVars.length === 0) continue;

          const earlierPrereqVars = prereqVarsByDay.slice(0, idx).flat();
          if (idx < kReq) {
            addRuleConstraint(expr`${sum(rVars)} <= 0`, {
              name: `prereq_${rule.id}_${nurse.id}_d${d}`,
              category: "custom",
              labelJa: `${config.month}/${d}: ${rule.description}（${nurse.name}(${nurse.id}) \u306F前日\u307E\u3067\u306B必要回数\u3092満\u305F\u305B\u306A\u3044\u305F\u3081配置不可）`,
              relatedNurseIds: [nurse.id],
              relatedDay: d,
              relaxSuggestion: `追加\u30EB\u30FC\u30EB「${rule.description}」\u3092解除\u307E\u305F\u306F緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
            });
          } else {
            addRuleConstraint(
              expr`${kReq} * ${sum(rVars)} - ${sum(earlierPrereqVars)} <= 0`,
              {
                name: `prereq_${rule.id}_${nurse.id}_d${d}`,
                category: "custom",
                labelJa: `${config.month}/${d}: ${rule.description}（${nurse.name}(${nurse.id})）`,
                relatedNurseIds: [nurse.id],
                relatedDay: d,
                relaxSuggestion: `追加\u30EB\u30FC\u30EB「${rule.description}」\u3092解除\u307E\u305F\u306F緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
              }
            );
          }
        }
      }
    }
  }

  // 10. Linear Objective Function
  if (elasticMode && elasticSlacks.length > 0) {
    m.objective(
      minimize(sum(elasticSlacks, (entry) => expr`${entry.weight} * ${entry.slackVar}`))
    );
  } else if (!onlyDays && !elasticMode) {
    const objTerms: Array<LinExpr | Var | number> = [1000, ...softPenaltyTerms];

    for (const pref of preferences) {
      if (pref.isHard) continue;
      if (pref.day < 1 || pref.day > numDays) continue;
      const nurse = nurseById.get(pref.nurseId);
      if (!nurse) continue;
      const idx = pref.day - 1;

      const wShift =
        typeof pref.penaltyWeight === "number" && pref.penaltyWeight > 0
          ? pref.penaltyWeight
          : pref.shift === "O"
            ? 20
            : 15;
      objTerms.push(expr`${wShift} * ${getShiftExpr(pref.shift, nurse.id, idx)}` as LinExpr);
    }

    const allAssignedVars: Var[] = [];
    for (const nurse of nurses) {
      for (let idx = 0; idx < numDays; idx++) {
        allAssignedVars.push(
          ...filterActiveVars([
            vD[nurse.id][idx],
            vE[nurse.id][idx],
            vN[nurse.id][idx],
            ...customShiftDefs.map((cs) => vCustom[cs.code][nurse.id][idx]),
          ])
        );
      }
    }
    objTerms.push(expr`-1 * ${sum(allAssignedVars)}` as LinExpr);

    const nightLevelRule = customRules.find(
      (r) => r.enabled && r.kind === "level_night_shifts"
    );
    if (nightLevelRule) {
      const groupBy = nightLevelRule.levelGroupBy ?? "skill";
      const eligibleNurses = nurses.filter((n) => n.nightOk);
      const getGroupKey = (n: NurseProfile): string => {
        if (groupBy === "all") return "all";
        return [...n.skills].sort().join(",");
      };
      const groups = new Map<string, NurseProfile[]>();
      for (const n of eligibleNurses) {
        const k = getGroupKey(n);
        const list = groups.get(k) ?? [];
        list.push(n);
        groups.set(k, list);
      }
      const totalNightSlots = numDays * (config.eveningStaff + config.nightStaff);
      const getNurseNightCap = (n: NurseProfile): number =>
        n.maxMonthlyNightShifts ?? config.maxMonthlyNightShifts;
      const totalCap = Math.max(
        1,
        eligibleNurses.reduce((acc, n) => acc + getNurseNightCap(n), 0)
      );

      for (const groupNurses of groups.values()) {
        const groupCap = groupNurses.reduce((acc, n) => acc + getNurseNightCap(n), 0);
        const expectedGroupTotal = (totalNightSlots * groupCap) / totalCap;
        const targetGroupNight = Math.floor(expectedGroupTotal / Math.max(1, groupNurses.length));

        for (const nurse of groupNurses) {
          const over1 = m.continuous(`lvl_over1_${nurse.id}`, {
            lb: 0,
          });
          const over2 = m.continuous(`lvl_over2_${nurse.id}`, {
            lb: 0,
          });
          const nurseNightVars = Array.from({ length: numDays }, (_, idx) =>
            getNurseNighttimeVars(nurse.id, idx)
          ).flat();

          m.constraint(
            expr`${sum(nurseNightVars)} - ${over1} <= ${targetGroupNight}`,
            `lvl_ub1_${nurse.id}`
          );
          m.constraint(
            expr`${sum(nurseNightVars)} - ${over2} <= ${targetGroupNight + 1}`,
            `lvl_ub2_${nurse.id}`
          );

          objTerms.push(expr`-40 * ${over1} - 80 * ${over2}` as LinExpr);
        }
      }
    }

    // Minimal Perturbation (既存維持 / 変更最小化):
    const refSched =
      config.preserveCurrentSchedule !== false ? options?.referenceSchedule : null;
    if (refSched) {
      const pinnedCellKeys = new Set<string>();
      for (const r of customRules) {
        if (
          r.enabled &&
          (r.kind === "pin_shift" || r.kind === "forbid_shift") &&
          r.nurseId &&
          typeof r.day === "number"
        ) {
          pinnedCellKeys.add(`${r.nurseId}_${r.day}`);
        }
      }

      const prevMatchExprs: LinExpr[] = [];
      let prevCellCount = 0;

      for (const nurse of nurses) {
        const prevRow = refSched[nurse.id];
        if (!prevRow) continue;
        for (let idx = 0; idx < numDays; idx++) {
          const d = idx + 1;
          if (pinnedCellKeys.has(`${nurse.id}_${d}`)) continue;
          const prevShift = prevRow[idx];
          if (!prevShift) continue;

          prevCellCount++;
          const prevIsOff = getBaseOdenShift(prevShift, customShiftDefs) === "O";
          const sameCategoryExpr = prevIsOff
            ? getBaseShiftExpr(nurse.id, idx, "O")
            : sum(getNurseDayWorkVars(nurse.id, idx));
          prevMatchExprs.push(
            expr`6 * ${getShiftExpr(prevShift, nurse.id, idx)} + 2 * ${sameCategoryExpr}` as LinExpr
          );
        }
      }

      if (prevCellCount > 0) {
        objTerms.push(-8 * prevCellCount);
        objTerms.push(sum(prevMatchExprs));
      }
    }

    m.objective(maximize(sum(objTerms)));
  }

  return { model: m, vD, vE, vN, vCustom, constraintMeta, elasticSlacks };
}

/**
 * Independently evaluates a monthly schedule against all active nurse scheduling rules.
 */
export function evaluateNurseSchedule(
  state: NurseSchedulingState,
  schedule: MonthlyScheduleMap
): ScheduleEvaluationReport {
  validateEnabledStaffingRules(state);
  const { config, nurses, relations, preferences, customRules } = state;
  const customShiftDefs = state.customShiftDefs ?? [];
  const numDays = config.numDays;
  const violations: ScheduleViolationItem[] = [];
  const dailySummaries: DailySlotSummary[] = [];
  const nurseSummaries: Record<string, NurseMonthlySummary> = {};

  if (nurses.length === 0) {
    return {
      valid: true,
      violations: [],
      dailySummaries: [],
      nurseSummaries: {},
      hardRequestSatisfactionRate: 100,
      softRequestSatisfactionRate: 100,
      objectiveScore: 1000,
    };
  }

  const nurseById = new Map(nurses.map((n) => [n.id, n]));
  const activeSkillDefs = state.skillDefs ?? createDefaultSkillDefs();
  const transMatrix = getShiftTransitionMatrix(config);

  const pushViolation = (
    item: ScheduleViolationItem,
    options?: { ruleKey?: string; customRule?: CustomConstraintRule }
  ) => {
    if (item.isSoft === undefined) {
      if (options?.customRule?.isHard === false) {
        item.isSoft = true;
      } else if (options?.ruleKey && (config.softRuleWeights?.[options.ruleKey] ?? 0) > 0) {
        item.isSoft = true;
      }
    }
    violations.push(item);
  };

  // 1. Daily coverage & skill checks
  for (let d = 1; d <= numDays; d++) {
    const idx = d - 1;
    const dow = getDayOfWeek(config.year, config.month, d);
    const isWeekend = dow === 0 || dow === 6;
    const required = getRequiredDailyCoverage(state, d);

    const counts: Record<string, number> = { D: 0, E: 0, N: 0, O: 0 };
    for (const cs of customShiftDefs) {
      counts[cs.code] = 0;
    }
    const skillCounts: Record<string, Record<ActiveShiftCode, number>> = {};
    for (const sd of activeSkillDefs) {
      skillCounts[sd.code] = { D: 0, E: 0, N: 0 };
    }

    for (const nurse of nurses) {
      const shift = schedule[nurse.id]?.[idx] ?? "O";
      counts[shift] = (counts[shift] ?? 0) + 1;
      const matchesDayGroup = doesShiftMatchGroup(
        shift,
        "D",
        customShiftDefs,
        state.shiftAliases
      );
      if (shift !== "D" && matchesDayGroup) {
        counts.D = (counts.D ?? 0) + 1;
      }
      const activeShiftKey: ActiveShiftCode | null = matchesDayGroup
        ? "D"
        : shift === "E"
          ? "E"
          : shift === "N"
            ? "N"
            : null;
      if (activeShiftKey) {
        for (const sd of activeSkillDefs) {
          if (doesNurseSatisfySkill(nurse, sd.code, activeSkillDefs)) {
            skillCounts[sd.code]![activeShiftKey]++;
          }
        }
      }
    }

    dailySummaries.push({
      day: d,
      dayOfWeek: dow,
      isWeekend,
      counts,
      required,
      skillCounts,
    });

    for (const s of ["D", "E", "N"] as const) {
      const hasDateCoverage = customRules.some(
        (r) => r.enabled && r.isHard !== false && r.kind === "date_coverage" && r.day === d && r.shift === s
      );
      if (config.enforceSkillCoverage && !hasDateCoverage) {
        const hasRule = customRules.some((r) => {
          if (r.attribute && r.attribute !== "all") return false;
          if (!r.shifts?.includes(s)) return false;
          if (typeof r.minCount !== "number" || r.minCount <= 0) return false;
          return isStaffingRuleApplicableOnDay(r, d, config);
        });
        if (hasRule) continue;
      }
      if (counts[s] < required[s]) {
        const sMeta = getShiftMeta(s, customShiftDefs);
        pushViolation(
          {
            id: `cov_${s}_d${d}`,
            category: "coverage",
            day: d,
            message: `${config.month}/${d} ${sMeta.label}\u306E人数不足（配置:${counts[s]}名 / 必要:${required[s]}名）`,
          },
          { ruleKey: "dailyCoverage" }
        );
      }
    }

    if (config.enforceSkillCoverage) {
      for (const sd of activeSkillDefs) {
        const hasMin = sd.minDay > 0 || sd.minEvening > 0 || sd.minNight > 0;
        const hasMax =
          typeof sd.maxDay === "number" ||
          typeof sd.maxEvening === "number" ||
          typeof sd.maxNight === "number";
        if (!hasMin && !hasMax) continue;

        const sdCounts = skillCounts[sd.code] ?? { D: 0, E: 0, N: 0 };

        const shiftBounds: Array<{
          s: ActiveShiftCode;
          sLabel: string;
          minVal: number;
          maxVal: number | undefined;
        }> = [
          { s: "D", sLabel: "日勤(D)", minVal: sd.minDay, maxVal: sd.maxDay },
          { s: "E", sLabel: "準夜勤(E)", minVal: sd.minEvening, maxVal: sd.maxEvening },
          { s: "N", sLabel: "深夜勤(N)", minVal: sd.minNight, maxVal: sd.maxNight },
        ];

        for (const { s, sLabel, minVal, maxVal } of shiftBounds) {
          const overriddenMin = customRules.some((r) => {
            if (!r.enabled || r.isHard === false || r.kind !== "staffing_rule") return false;
            if ((r.attribute ?? "all") !== sd.code) return false;
            if (typeof r.minCount !== "number") return false;
            if (!r.shifts?.includes(s)) return false;
            return isStaffingRuleApplicableOnDay(r, d, config);
          });
          if (minVal > 0 && !overriddenMin && sdCounts[s] < minVal) {
            pushViolation(
              {
                id: `skill_${sd.code}_${s}_d${d}`,
                category: "skill",
                day: d,
                message: `${config.month}/${d} ${sLabel}\u306E「${sd.label}」不足（${sdCounts[s]}/${minVal}名）`,
              },
              { ruleKey: `skill_${sd.code}` }
            );
          }

          const overriddenMax = customRules.some((r) => {
            if (!r.enabled || r.isHard === false || r.kind !== "staffing_rule") return false;
            if ((r.attribute ?? "all") !== sd.code) return false;
            if (typeof r.maxCount !== "number") return false;
            if (!r.shifts?.includes(s)) return false;
            return isStaffingRuleApplicableOnDay(r, d, config);
          });
          if (typeof maxVal === "number" && maxVal >= 0 && !overriddenMax && sdCounts[s] > maxVal) {
            pushViolation(
              {
                id: `skill_max_${sd.code}_${s}_d${d}`,
                category: "skill",
                day: d,
                message: `${config.month}/${d} ${sLabel}\u306E「${sd.label}」上限超過（${sdCounts[s]}/${maxVal}名）`,
              },
              { ruleKey: `skill_${sd.code}` }
            );
          }
        }
      }
    }

    for (const rule of customRules) {
      if (
        rule.enabled &&
        rule.kind === "daily_shift_cap" &&
        rule.shift &&
        (typeof rule.maxStaff === "number" || typeof rule.minStaff === "number")
      ) {
        const okStart = typeof rule.startDay !== "number" || d >= rule.startDay;
        const okEnd = typeof rule.endDay !== "number" || d <= rule.endDay;
        const restrictedByDayRule = customRules.some((r) => {
          if (!r.enabled || r.isHard === false || r.kind !== "shift_day_restriction" || r.shift !== rule.shift) return false;
          if (r.allowedDaysOfWeek?.length && !r.allowedDaysOfWeek.includes(dow)) return true;
          if (typeof r.startDay === "number" && d < r.startDay) return true;
          if (typeof r.endDay === "number" && d > r.endDay) return true;
          return false;
        });
        if (!okStart || !okEnd || restrictedByDayRule) continue;

        const hasTargetFilter = Boolean(
          (rule.attribute && rule.attribute !== "all") || rule.nurseId
        );
        const targetNurses = hasTargetFilter
          ? nurses.filter((n) => isNurseTargetedByRule(n, rule, activeSkillDefs))
          : nurses;
        const assignedCount = targetNurses.filter((n) => {
          const s = schedule[n.id]?.[idx] ?? "O";
          return doesShiftMatchGroup(s, rule.shift!, customShiftDefs, state.shiftAliases);
        }).length;
        const sMeta = getShiftMeta(rule.shift, customShiftDefs, state.shiftAliases);
        if (typeof rule.minStaff === "number" && assignedCount < rule.minStaff) {
          pushViolation(
            {
              id: `daily_min_${rule.id}_d${d}`,
              category: "custom",
              day: d,
              message: `${config.month}/${d} 「${sMeta.label}」\u306E1日\u3042\u305F\u308A人数不足（配置:${assignedCount}名 / 必要:${rule.minStaff}名以上）`,
            },
            { customRule: rule }
          );
        }
        if (typeof rule.maxStaff === "number" && assignedCount > rule.maxStaff) {
          pushViolation(
            {
              id: `daily_cap_${rule.id}_d${d}`,
              category: "custom",
              day: d,
              message: `${config.month}/${d} 「${sMeta.label}」\u306E1日\u3042\u305F\u308A上限超過（配置:${assignedCount}名 / 上限:${rule.maxStaff}名）`,
            },
            { customRule: rule }
          );
        }
      } else if (rule.enabled && rule.kind === "staffing_rule") {
        if (!config.enforceSkillCoverage) continue;
        if (!isStaffingRuleApplicableOnDay(rule, d, config)) continue;
        const targetShifts: ShiftCode[] = rule.shifts ?? [];
        const attr = rule.attribute ?? "all";
        const matchedNurses = nurses.filter((n) =>
          doesNurseMatchAttribute(n, attr, activeSkillDefs)
        );
        for (const ts of targetShifts) {
          const restrictedByDayRule = customRules.some((r) => {
            if (!r.enabled || r.isHard === false || r.kind !== "shift_day_restriction" || r.shift !== ts) return false;
            if (r.allowedDaysOfWeek?.length && !r.allowedDaysOfWeek.includes(dow)) return true;
            if (typeof r.startDay === "number" && d < r.startDay) return true;
            if (typeof r.endDay === "number" && d > r.endDay) return true;
            return false;
          });
          if (restrictedByDayRule) continue;

          const countInShift = matchedNurses.filter((n) => {
            const s = schedule[n.id]?.[idx] ?? "O";
            return doesShiftMatchGroup(s, ts, customShiftDefs, state.shiftAliases);
          }).length;
          const sMeta = getShiftMeta(ts, customShiftDefs, state.shiftAliases);
          if (typeof rule.minCount === "number" && countInShift < rule.minCount) {
            pushViolation(
              {
                id: `staffing_min_${rule.id}_${ts}_d${d}`,
                category: "skill",
                day: d,
                message: `${config.month}/${d} ${sMeta.label}\u306E「${attr}」人数不足（配置:${countInShift}名 / 下限:${rule.minCount}名）`,
              },
              { customRule: rule }
            );
          }
          if (typeof rule.maxCount === "number" && countInShift > rule.maxCount) {
            pushViolation(
              {
                id: `staffing_max_${rule.id}_${ts}_d${d}`,
                category: "skill",
                day: d,
                message: `${config.month}/${d} ${sMeta.label}\u306E「${attr}」上限超過（配置:${countInShift}名 / 上限:${rule.maxCount}名）`,
              },
              { customRule: rule }
            );
          }
        }
      } else if (
        rule.enabled &&
        rule.kind === "date_coverage" &&
        rule.isHard === false &&
        rule.day === d &&
        rule.shift &&
        rule.shift !== "O" &&
        typeof rule.minStaff === "number"
      ) {
        const assignedCount = nurses.filter((n) => {
          const s = schedule[n.id]?.[idx] ?? "O";
          return doesShiftMatchGroup(s, rule.shift!, customShiftDefs, state.shiftAliases);
        }).length;
        if (assignedCount < rule.minStaff) {
          const sMeta = getShiftMeta(rule.shift, customShiftDefs, state.shiftAliases);
          pushViolation(
            {
              id: `custom_date_cov_${rule.id}_d${d}`,
              category: "coverage",
              day: d,
              message: `${config.month}/${d} ${sMeta.label}\u306E特定日人数不足（配置:${assignedCount}名 / 目標:${rule.minStaff}名以上）`,
            },
            { customRule: rule }
          );
        }
      }
    }
  }

  // 2. Per-nurse workload, transition, carryover, 36協定, and request checks
  let hardMet = 0;
  let hardTotal = 0;
  let softMet = 0;
  let softTotal = 0;

  for (const nurse of nurses) {
    const row = schedule[nurse.id] ?? new Array(numDays).fill("O");
    const counts: Record<string, number> = { D: 0, E: 0, N: 0, O: 0 };
    for (const cs of customShiftDefs) {
      counts[cs.code] = 0;
    }
    const nurseViolations: string[] = [];
    let weekendDaysOff = 0;

    for (let d = 1; d <= numDays; d++) {
      const s = row[d - 1] ?? "O";
      counts[s] = (counts[s] ?? 0) + 1;
      const dow = getDayOfWeek(config.year, config.month, d);
      const baseOden = getBaseOdenShift(s, customShiftDefs);
      if ((dow === 0 || dow === 6) && baseOden === "O") {
        weekendDaysOff++;
      }
      if (!nurse.nightOk && (baseOden === "E" || baseOden === "N")) {
        const msg = `${config.month}/${d}: 日勤専従\u30B9\u30BF\u30C3\u30D5\u306B夜勤(${s})\u304C配置\u3055\u308C\u3066\u3044\u307E\u3059`;
        nurseViolations.push(msg);
        pushViolation({
          id: `day_only_${nurse.id}_d${d}`,
          category: "skill",
          nurseId: nurse.id,
          day: d,
          message: `${nurse.name}: ${msg}`,
        });
      }
      if (nurse.forbiddenShifts && nurse.forbiddenShifts.length > 0) {
        if (nurse.forbiddenShifts.includes("D") && baseOden === "D") {
          const msg = `${config.month}/${d}: 夜勤専従\u30B9\u30BF\u30C3\u30D5\u306B日勤帯(${s})\u304C配置\u3055\u308C\u3066\u3044\u307E\u3059`;
          nurseViolations.push(msg);
          pushViolation({
            id: `forbid_contract_D_${nurse.id}_d${d}`,
            category: "skill",
            nurseId: nurse.id,
            day: d,
            message: `${nurse.name}: ${msg}`,
          });
        }
        if (nurse.forbiddenShifts.includes("E") && baseOden === "E") {
          const msg = `${config.month}/${d}: 準夜勤免除\u30B9\u30BF\u30C3\u30D5\u306B準夜勤(${s})\u304C配置\u3055\u308C\u3066\u3044\u307E\u3059`;
          nurseViolations.push(msg);
          pushViolation({
            id: `forbid_contract_E_${nurse.id}_d${d}`,
            category: "skill",
            nurseId: nurse.id,
            day: d,
            message: `${nurse.name}: ${msg}`,
          });
        }
        if (nurse.forbiddenShifts.includes("N") && baseOden === "N") {
          const msg = `${config.month}/${d}: 深夜勤免除\u30B9\u30BF\u30C3\u30D5\u306B深夜勤(${s})\u304C配置\u3055\u308C\u3066\u3044\u307E\u3059`;
          nurseViolations.push(msg);
          pushViolation({
            id: `forbid_contract_N_${nurse.id}_d${d}`,
            category: "skill",
            nurseId: nurse.id,
            day: d,
            message: `${nurse.name}: ${msg}`,
          });
        }
      }
      if (nurse.weekdayOnly && (dow === 0 || dow === 6) && baseOden !== "O") {
        const msg = `${config.month}/${d}(${WEEKDAY_NAMES_JA[dow]}): 平日\u306E\u307F勤務\u30B9\u30BF\u30C3\u30D5\u306B土日勤務(${s})\u304C配置\u3055\u308C\u3066\u3044\u307E\u3059`;
        nurseViolations.push(msg);
        pushViolation({
          id: `weekday_only_${nurse.id}_d${d}`,
          category: "monthly",
          nurseId: nurse.id,
          day: d,
          message: `${nurse.name}: ${msg}`,
        });
      }
      if (nurse.holidaysOff && baseOden !== "O") {
        const holidayName = getJapaneseHolidayName(config.year, config.month, d);
        if (holidayName) {
          const msg = `${config.month}/${d}(${holidayName}): 祝日休\u307F\u30B9\u30BF\u30C3\u30D5\u306B祝日勤務(${s})\u304C配置\u3055\u308C\u3066\u3044\u307E\u3059`;
          nurseViolations.push(msg);
          pushViolation({
            id: `holidays_off_${nurse.id}_d${d}`,
            category: "monthly",
            nurseId: nurse.id,
            day: d,
            message: `${nurse.name}: ${msg}`,
          });
        }
      }
    }

    // Combined timeline: prevMonthShifts (if enforcePrevMonthCarryover) + current month
    const timeline: ShiftCode[] = config.enforcePrevMonthCarryover
      ? [...nurse.prevMonthShifts, ...row]
      : [...row];
    const offset = config.enforcePrevMonthCarryover ? nurse.prevMonthShifts.length : 0;

    const effectiveMaxConsec = nurse.maxConsecutiveWorkDays ?? config.maxConsecutiveWorkDays;
    let maxConsecutiveWork = 0;
    let currentStreak = 0;
    for (let t = 0; t < timeline.length; t++) {
      if (getBaseOdenShift(timeline[t]!, customShiftDefs) !== "O") {
        currentStreak++;
        if (t >= offset && currentStreak > maxConsecutiveWork) {
          maxConsecutiveWork = currentStreak;
        }
        if (currentStreak > effectiveMaxConsec && t >= offset) {
          const dayNum = t - offset + 1;
          const msg = `${config.month}/${dayNum}: ${currentStreak}連勤（上限${effectiveMaxConsec}連勤超過）`;
          nurseViolations.push(msg);
          pushViolation(
            {
              id: `consec_${nurse.id}_d${dayNum}`,
              category: t - effectiveMaxConsec < offset ? "carryover" : "consecutive",
              nurseId: nurse.id,
              day: dayNum,
              message: `${nurse.name}: ${msg}`,
            },
            { ruleKey: "consecutive" }
          );
        }
      } else {
        currentStreak = 0;
      }
    }

    // Check transitions across boundary and within month
    for (let d = 1; d <= numDays; d++) {
      const curr = row[d - 1] ?? "O";
      const prevShift: ShiftCode =
        d === 1
          ? config.enforcePrevMonthCarryover
            ? nurse.prevMonthShifts[nurse.prevMonthShifts.length - 1] ?? "O"
            : "O"
          : row[d - 2] ?? "O";

      const prevBase = getBaseOdenShift(prevShift, customShiftDefs);
      const currBase = getBaseOdenShift(curr, customShiftDefs);
      if (prevBase === "O") continue;
      const rowPolicies = transMatrix[prevBase];
      if (!rowPolicies) continue;

      const cat: ConstraintMeta["category"] = d === 1 ? "carryover" : "transition";
      const reqTarget = (["D", "E", "N", "O"] as const).find(
        (t) => rowPolicies[t] === "require"
      );
      if (reqTarget) {
        if (currBase !== reqTarget) {
          const msg = `${config.month}/${d}: 必須\u30B7\u30D5\u30C8遷移違反（${SHIFT_LABELS[prevBase]}${prevShift} → ${curr}、${SHIFT_LABELS[reqTarget]}${reqTarget}必須）`;
          nurseViolations.push(msg);
          pushViolation(
            {
              id: `trans_${prevBase}Req${reqTarget}_${nurse.id}_d${d}`,
              category: cat,
              nurseId: nurse.id,
              day: d,
              message: `${nurse.name}: ${msg}`,
            },
            { ruleKey: `trans_${prevBase}_${reqTarget}` }
          );
        }
      } else if (rowPolicies[currBase] === "forbid") {
        const msg = `${config.month}/${d}: 禁止\u30B7\u30D5\u30C8遷移（${SHIFT_LABELS[prevBase]}${prevShift} → ${SHIFT_LABELS[currBase]}${curr}）`;
        nurseViolations.push(msg);
        pushViolation(
          {
            id: `trans_${prevBase}${currBase}_${nurse.id}_d${d}`,
            category: cat,
            nurseId: nurse.id,
            day: d,
            message: `${nurse.name}: ${msg}`,
          },
          { ruleKey: `trans_${prevBase}_${currBase}` }
        );
      }
    }

    const customWorkDays = customShiftDefs.reduce(
      (acc, cs) =>
        acc + (getBaseOdenShift(cs.code, customShiftDefs) !== "O" ? counts[cs.code] ?? 0 : 0),
      0
    );
    const customOffDays = customShiftDefs.reduce(
      (acc, cs) =>
        acc + (getBaseOdenShift(cs.code, customShiftDefs) === "O" ? counts[cs.code] ?? 0 : 0),
      0
    );
    const customNightShifts = customShiftDefs.reduce((acc, cs) => {
      const b = getBaseOdenShift(cs.code, customShiftDefs);
      return acc + (b === "E" || b === "N" ? counts[cs.code] ?? 0 : 0);
    }, 0);
    const totalWorkDays = counts.D + counts.E + counts.N + customWorkDays;
    const totalOffDays = (counts.O ?? 0) + customOffDays;
    const totalNightShifts = counts.E + counts.N + customNightShifts;
    counts.W = totalWorkDays;
    counts.EN = totalNightShifts;

    const effectiveMinOff = nurse.minMonthlyDaysOff ?? config.minMonthlyDaysOff;
    if (totalOffDays < effectiveMinOff) {
      const msg = `月間公休不足（${totalOffDays}日 / 最低${effectiveMinOff}日）`;
      nurseViolations.push(msg);
      pushViolation(
        {
          id: `off_min_${nurse.id}`,
          category: "monthly",
          nurseId: nurse.id,
          message: `${nurse.name}: ${msg}`,
        },
        { ruleKey: "monthlyDaysOff" }
      );
    }

    if (typeof nurse.maxMonthlyWorkDays === "number" && totalWorkDays > nurse.maxMonthlyWorkDays) {
      const msg = `月間勤務日数超過（${totalWorkDays}日 / 上限${nurse.maxMonthlyWorkDays}日）`;
      nurseViolations.push(msg);
      pushViolation({
        id: `work_max_${nurse.id}`,
        category: "monthly",
        nurseId: nurse.id,
        message: `${nurse.name}: ${msg}`,
      });
    }

    const effectiveMinWork = nurse.minMonthlyWorkDays ?? config.minMonthlyWorkDays;
    if (effectiveMinWork > 0 && totalWorkDays < effectiveMinWork) {
      const msg = `月間勤務日数不足（${totalWorkDays}日 / 最小${effectiveMinWork}日）`;
      nurseViolations.push(msg);
      pushViolation(
        {
          id: `work_min_${nurse.id}`,
          category: "monthly",
          nurseId: nurse.id,
          message: `${nurse.name}: ${msg}`,
        },
        { ruleKey: "minMonthlyWorkDays" }
      );
    }

    const effectiveMaxNight =
      nurse.maxMonthlyNightShifts ?? config.maxMonthlyNightShifts;
    if (totalNightShifts > effectiveMaxNight) {
      const msg = `月間夜勤回数超過（${totalNightShifts}回 / 上限${effectiveMaxNight}回）`;
      nurseViolations.push(msg);
      pushViolation(
        {
          id: `night_max_${nurse.id}`,
          category: "monthly",
          nurseId: nurse.id,
          message: `${nurse.name}: ${msg}`,
        },
        { ruleKey: "monthlyNightCap" }
      );
    }

    if (config.requireWeekendOff && weekendDaysOff < 2) {
      const msg = `週末公休不足（土日公休${weekendDaysOff}日 / 最低2日）`;
      nurseViolations.push(msg);
      pushViolation(
        {
          id: `weekend_off_${nurse.id}`,
          category: "monthly",
          nurseId: nurse.id,
          message: `${nurse.name}: ${msg}`,
        },
        { ruleKey: "requireWeekendOff" }
      );
    }

    // 36協定（時間外労働月間年間累計）
    const estMonthOvertimeHours = computeNurseMonthOvertimeHours(counts, customShiftDefs);
    const prev11Hours = nurse.yearly36Stats?.prev11MonthsOvertimeHours ?? 0;
    const projectedAnnualOvertimeHours =
      Math.round((prev11Hours + estMonthOvertimeHours) * 10) / 10;
    const remainingAnnual36Hours =
      Math.round((config.maxAnnualOvertimeHours - projectedAnnualOvertimeHours) * 10) / 10;
    const is36Warning =
      prev11Hours >= config.maxAnnualOvertimeHours - 50 ||
      projectedAnnualOvertimeHours >= config.maxAnnualOvertimeHours - 15;

    if (config.enforce36Agreement) {
      if (estMonthOvertimeHours > config.maxMonthlyOvertimeHours + 1e-4) {
        const msg = `36協定 月間時間外超過（当月${estMonthOvertimeHours}h > 上限${config.maxMonthlyOvertimeHours}h）`;
        nurseViolations.push(msg);
        pushViolation(
          {
            id: `labor36_month_${nurse.id}`,
            category: "labor_36",
            nurseId: nurse.id,
            message: `${nurse.name}: ${msg}`,
          },
          { ruleKey: "enforce36Agreement" }
        );
      }
      if (projectedAnnualOvertimeHours > config.maxAnnualOvertimeHours + 1e-4) {
        const msg = `36協定 年間時間外超過（12\u30F6月累計${projectedAnnualOvertimeHours}h > 年間上限${config.maxAnnualOvertimeHours}h）`;
        nurseViolations.push(msg);
        pushViolation(
          {
            id: `labor36_annual_${nurse.id}`,
            category: "labor_36",
            nurseId: nurse.id,
            message: `${nurse.name}: ${msg}`,
          },
          { ruleKey: "enforce36Agreement" }
        );
      }
    }

    // Check active shift_count_quota rules for this nurse
    for (const rule of customRules) {
      if (!rule.enabled || rule.kind !== "shift_count_quota" || !rule.shift) continue;
      if (!isNurseTargetedByRule(nurse, rule, activeSkillDefs)) continue;

      const actualCount = row.filter((s) =>
        doesShiftMatchGroup(s, rule.shift!, customShiftDefs, state.shiftAliases)
      ).length;
      const prevCount = rule.includePrevMonth
        ? getNursePrevCompletedShiftCount(nurse, rule.shift, customShiftDefs)
        : 0;
      const totalCount = actualCount + prevCount;
      const meta = getShiftMeta(rule.shift, customShiftDefs, state.shiftAliases);
      if (typeof rule.minCount === "number" && totalCount < rule.minCount) {
        const msg = `${meta.label}\u306E回数不足（累計${totalCount}回 / 必要${rule.minCount}回以上）`;
        nurseViolations.push(msg);
        pushViolation(
          {
            id: `quota_min_${rule.id}_${nurse.id}`,
            category: "custom",
            nurseId: nurse.id,
            message: `${nurse.name}: ${msg}`,
          },
          { customRule: rule }
        );
      }
      if (typeof rule.maxCount === "number" && totalCount > rule.maxCount) {
        const msg = `${meta.label}\u306E回数超過（累計${totalCount}回 / 上限${rule.maxCount}回）`;
        nurseViolations.push(msg);
        pushViolation(
          {
            id: `quota_max_${rule.id}_${nurse.id}`,
            category: "custom",
            nurseId: nurse.id,
            message: `${nurse.name}: ${msg}`,
          },
          { customRule: rule }
        );
      }
    }

    // Check pin_shift, forbid_shift, shift_day_restriction, and shift_prerequisite rules
    for (const rule of customRules) {
      if (!rule.enabled) continue;
      if (
        rule.kind === "pin_shift" &&
        rule.nurseId === nurse.id &&
        typeof rule.day === "number" &&
        rule.day >= 1 &&
        rule.day <= numDays &&
        rule.shift
      ) {
        const s = row[rule.day - 1] ?? "O";
        if (!doesShiftMatchGroup(s, rule.shift, customShiftDefs, state.shiftAliases)) {
          const shiftMeta = getShiftMeta(rule.shift, customShiftDefs, state.shiftAliases);
          const msg = `${config.month}/${rule.day}: 固定指定（${shiftMeta.label}）違反（実際: ${s}）`;
          nurseViolations.push(msg);
          pushViolation(
            {
              id: `custom_pin_${rule.id}_${nurse.id}_d${rule.day}`,
              category: "custom",
              nurseId: nurse.id,
              day: rule.day,
              message: `${nurse.name}: ${msg}`,
            },
            { customRule: rule }
          );
        }
      } else if (
        rule.kind === "forbid_shift" &&
        rule.nurseId === nurse.id &&
        typeof rule.day === "number" &&
        rule.day >= 1 &&
        rule.day <= numDays &&
        rule.forbidShifts?.length
      ) {
        const s = row[rule.day - 1] ?? "O";
        if (
          rule.forbidShifts.some((fs) =>
            doesShiftMatchGroup(s, fs, customShiftDefs, state.shiftAliases)
          )
        ) {
          const msg = `${config.month}/${rule.day}: 禁止指定（${rule.forbidShifts.join("\u30FB")}）違反（実際: ${s}）`;
          nurseViolations.push(msg);
          pushViolation(
            {
              id: `custom_forbid_${rule.id}_${nurse.id}_d${rule.day}`,
              category: "custom",
              nurseId: nurse.id,
              day: rule.day,
              message: `${nurse.name}: ${msg}`,
            },
            { customRule: rule }
          );
        }
      } else if (
        rule.kind === "shift_day_restriction" &&
        rule.shift &&
        (rule.allowedDaysOfWeek?.length ||
          typeof rule.startDay === "number" ||
          typeof rule.endDay === "number")
      ) {
        const allowedSet = rule.allowedDaysOfWeek?.length ? new Set(rule.allowedDaysOfWeek) : null;
        const shiftMeta = getShiftMeta(rule.shift, customShiftDefs, state.shiftAliases);
        for (let d = 1; d <= numDays; d++) {
          const s = row[d - 1] ?? "O";
          if (doesShiftMatchGroup(s, rule.shift, customShiftDefs, state.shiftAliases)) {
            const dow = getDayOfWeek(config.year, config.month, d);
            const okDow = !allowedSet || allowedSet.has(dow);
            const okStart = typeof rule.startDay !== "number" || d >= rule.startDay;
            const okEnd = typeof rule.endDay !== "number" || d <= rule.endDay;
            if (!okDow || !okStart || !okEnd) {
              const msg = `${config.month}/${d}(${WEEKDAY_NAMES_JA[dow]}): ${rule.description} 違反（${shiftMeta.label}）`;
              nurseViolations.push(msg);
              pushViolation(
                {
                  id: `day_restrict_${rule.id}_${nurse.id}_d${d}`,
                  category: "custom",
                  nurseId: nurse.id,
                  day: d,
                  message: `${nurse.name}: ${msg}`,
                },
                { customRule: rule }
              );
            }
          }
        }
      } else if (
        rule.kind === "shift_prerequisite" &&
        rule.prereqShift &&
        typeof rule.prereqMinCount === "number" &&
        rule.restrictedShifts?.length
      ) {
        if (!isNurseTargetedByRule(nurse, rule, activeSkillDefs)) continue;

        let completedPrereq = rule.includePrevMonth
          ? getNursePrevCompletedShiftCount(nurse, rule.prereqShift, customShiftDefs)
          : 0;
        const prereqMeta = getShiftMeta(rule.prereqShift, customShiftDefs, state.shiftAliases);
        for (let d = 1; d <= numDays; d++) {
          const s = row[d - 1] ?? "O";
          if (
            rule.restrictedShifts.some((rs) =>
              doesShiftMatchGroup(s, rs, customShiftDefs, state.shiftAliases)
            ) &&
            completedPrereq < rule.prereqMinCount
          ) {
            const sMeta = getShiftMeta(s, customShiftDefs, state.shiftAliases);
            const msg = `${config.month}/${d}: ${prereqMeta.label}\u3092${rule.prereqMinCount}回受\u3051\u308B前\u306B${sMeta.label}\u304C配置\u3055\u308C\u3066\u3044\u307E\u3059（前日\u307E\u3067累計${completedPrereq}回）`;
            nurseViolations.push(msg);
            pushViolation(
              {
                id: `prereq_${rule.id}_${nurse.id}_d${d}`,
                category: "custom",
                nurseId: nurse.id,
                day: d,
                message: `${nurse.name}: ${msg}`,
              },
              { customRule: rule }
            );
          }
          if (doesShiftMatchGroup(s, rule.prereqShift, customShiftDefs, state.shiftAliases)) {
            completedPrereq++;
          }
        }
      }
    }

    const nPrefs = preferences.filter((p) => p.nurseId === nurse.id);
    let nHardMet = 0;
    let nHardTotal = 0;
    let nSoftMet = 0;
    let nSoftTotal = 0;

    for (const p of nPrefs) {
      if (p.day < 1 || p.day > numDays) continue;
      const actual = row[p.day - 1] ?? "O";
      const met = doesShiftMatchGroup(actual, p.shift, customShiftDefs, state.shiftAliases);
      if (p.isHard) {
        nHardTotal++;
        hardTotal++;
        if (met) {
          nHardMet++;
          hardMet++;
        } else if (config.enforceHardRequests) {
          const msg = `${config.month}/${p.day}: 確定希望（${p.shift}）未達成`;
          nurseViolations.push(msg);
          pushViolation(
            {
              id: `hard_pref_${nurse.id}_d${p.day}`,
              category: "request",
              nurseId: nurse.id,
              day: p.day,
              message: `${nurse.name}: ${msg}`,
            },
            { ruleKey: "enforceHardRequests" }
          );
        }
      } else {
        nSoftTotal++;
        softTotal++;
        if (met) {
          nSoftMet++;
          softMet++;
        }
      }
    }

    nurseSummaries[nurse.id] = {
      nurseId: nurse.id,
      counts,
      totalWorkDays,
      totalOffDays,
      totalNightShifts,
      maxConsecutiveWork,
      prevMonthTailStreak: getPrevMonthTailWorkStreak(nurse.prevMonthShifts, customShiftDefs),
      weekendDaysOff,
      hardRequestsMet: nHardMet,
      hardRequestsTotal: nHardTotal,
      softRequestsMet: nSoftMet,
      softRequestsTotal: nSoftTotal,
      estMonthOvertimeHours,
      projectedAnnualOvertimeHours,
      remainingAnnual36Hours,
      is36Warning,
      violations: nurseViolations,
    };
  }

  // 3. NG Pair & Preceptor Pair check across target shifts
  for (const rel of relations) {
    if (rel.type !== "ng_pair") continue;
    if (rel.enabled === false || (!config.enforceNgPairs && rel.enabled !== true)) continue;
    const nA = nurseById.get(rel.nurseA);
    const nB = nurseById.get(rel.nurseB);
    if (!nA || !nB) continue;
    const targetShifts = rel.shifts?.length ? rel.shifts : ["E", "N"];
    for (let d = 1; d <= numDays; d++) {
      const sA = schedule[nA.id]?.[d - 1] ?? "O";
      const sB = schedule[nB.id]?.[d - 1] ?? "O";
      for (const ts of targetShifts) {
        if (
          doesShiftMatchGroup(sA, ts, customShiftDefs, state.shiftAliases) &&
          doesShiftMatchGroup(sB, ts, customShiftDefs, state.shiftAliases)
        ) {
          pushViolation(
            {
              id: `ng_${nA.id}_${nB.id}_${ts}_d${d}`,
              category: "ng_pair",
              day: d,
              message: `${config.month}/${d} ${ts}\u30B7\u30D5\u30C8: 相性NG\u30DA\u30A2（${nA.name} × ${nB.name}）\u304C同時配置\u3055\u308C\u3066\u3044\u307E\u3059`,
              isSoft: rel.isHard === false ? true : undefined,
            },
            { ruleKey: "enforceNgPairs" }
          );
        }
      }
    }
  }

  for (const rel of relations) {
    if (rel.type !== "preceptor") continue;
    if (!config.enforcePreceptorPairs && rel.enabled === false) continue;
    const nA = nurseById.get(rel.nurseA);
    const nB = nurseById.get(rel.nurseB);
    if (!nA || !nB) continue;
    const targetShifts = rel.shifts?.length ? rel.shifts : ["E", "N"];
    for (let d = 1; d <= numDays; d++) {
      const sA = schedule[nA.id]?.[d - 1] ?? "O";
      const sB = schedule[nB.id]?.[d - 1] ?? "O";
      for (const ts of targetShifts) {
        if (
          doesShiftMatchGroup(sA, ts, customShiftDefs, state.shiftAliases) &&
          !doesShiftMatchGroup(sB, ts, customShiftDefs, state.shiftAliases)
        ) {
          pushViolation(
            {
              id: `prec_${nA.id}_${nB.id}_${ts}_d${d}`,
              category: "skill",
              day: d,
              message: `${config.month}/${d} ${ts}\u30B7\u30D5\u30C8: \u30D7\u30EA\u30BB\u30D7\u30BF\u30FC同行違反（新人:${nA.name} \u304C配置\u3055\u308C\u3066\u3044\u307E\u3059\u304C指導:${nB.name} \u304C別\u30B7\u30D5\u30C8\u3067\u3059）`,
              isSoft: rel.isHard === false ? true : undefined,
            },
            { ruleKey: "enforcePreceptorPairs" }
          );
        }
      }
    }
  }

  const hardViolations = violations.filter((v) => !v.isSoft);

  return {
    valid: hardViolations.length === 0,
    violations,
    dailySummaries,
    nurseSummaries,
    hardRequestSatisfactionRate: hardTotal > 0 ? Math.round((hardMet / hardTotal) * 100) : 100,
    softRequestSatisfactionRate: softTotal > 0 ? Math.round((softMet / softTotal) * 100) : 100,
    objectiveScore: 1000 + softMet * 15 - hardViolations.length * 50 - (violations.length - hardViolations.length) * 15,
  };
}

/**
 * Generates a readable TypeScript code preview showing how the current nurse scheduling model
 * is formulated, solved, verified, and diagnosed using only HiGHS via @ohtaman/washi.
 */
export function generateWashiCodePreview(state: NurseSchedulingState): string {
  const { config, nurses, relations, preferences, customRules } = state;
  const activeSkillDefs = state.skillDefs ?? createDefaultSkillDefs();
  const skillSummary = activeSkillDefs
    .filter((sd) => sd.minDay > 0 || sd.minEvening > 0 || sd.minNight > 0)
    .map((sd) => `${sd.code}(D>=${sd.minDay},E>=${sd.minEvening},N>=${sd.minNight})`)
    .join(", ");
  const ngCount = relations.filter((r) => r.type === "ng_pair").length;
  const hardCount = preferences.filter((p) => p.isHard).length;
  const softCount = preferences.filter((p) => !p.isHard).length;
  const activeCustom = customRules.filter((r) => r.enabled);

  return `import { Model, expr, sum, maximize, minimize } from "@ohtaman/washi";

// 1-Month 3-Shift Nurse Scheduling Model (${config.year}年${config.month}月: ${config.numDays}日間 × 看護師${nurses.length}名)
const m = new Model("NurseMonthlySchedule_3Shift", { solver: "highs" });

// Decision variables: D (日勤), E (準夜勤), N (深夜勤) in {0, 1} (0 across all three = O 公休)
// + Previous month tail (${PREV_MONTH_DAYS} days carryover) enforced on boundary transitions & streaks
// Active parameters:
//   Weekday D >= ${config.weekdayDayStaff}, Weekend D >= ${config.weekendDayStaff}, E >= ${config.eveningStaff}, N >= ${config.nightStaff}
//   Skill/Attr Min: ${skillSummary || "none"}
//   Max Consecutive Work <= ${config.maxConsecutiveWorkDays} days | Min Days Off >= ${config.minMonthlyDaysOff} days | Max Night <= ${config.maxMonthlyNightShifts}
//   NG Pairs: ${ngCount} pairs | Hard Requests: ${hardCount} | Soft Preferences: ${softCount} | Custom Rules: ${activeCustom.length}

// Export CPLEX LP representation (validates model integrity automatically)
const lpText = m.toLpString();

// Solve MIP with HiGHS WebAssembly (Web Worker)
const status = await m.solve({ timeLimit: 2.5, relativeGap: 0.01 });
if (status === "Optimal" || m.hasPrimalSolution) {
  // Independent mathematical verification
  const report = m.verify();
  console.log("Valid:", report.valid, "Max violation:", report.maxViolation);
} else if (status === "Infeasible") {
  // Diagnose conflicting rules using HiGHS Elastic Constraint Relaxation (minimize weighted slacks)
  const diag = await diagnoseNurseScheduleWithHiGHS(state);
  console.log("HiGHS Elastic Conflict Diagnosis:", diag.conflicts);
}`;
}

/**
 * Builds a compact Aggregate Monthly & Consecutive Window HiGHS Elastic Model (~90 integer variables)
 * so HiGHS can diagnose monthly capacity / consecutive-work / night-cap infeasibilities in < 15ms.
 */
function buildAggregateMonthlyHiGHSModel(
  state: NurseSchedulingState,
  elasticMode: ElasticWeightMode
): {
  model: Model;
  constraintMeta: Map<string, ConstraintMeta>;
  elasticSlacks: ElasticSlackEntry[];
} {
  const { config, nurses } = state;
  const numDays = config.numDays;
  const m = new Model("NurseAggregateCapacity_HiGHS", { solver: "highs" });
  const constraintMeta = new Map<string, ConstraintMeta>();
  const elasticSlacks: ElasticSlackEntry[] = [];

  const addTracked = (
    rawConstraint: Constraint | ReturnType<typeof expr>,
    meta: ConstraintMeta
  ) => {
    const isSoftByConfig = Boolean(
      meta.ruleKey && (config.softRuleWeights?.[meta.ruleKey] ?? 0) > 0
    );
    if (meta.isHard === false || isSoftByConfig) {
      return;
    }
    const c = rawConstraint as Constraint;
    constraintMeta.set(meta.name, meta);
    const s = m.continuous(`slk_${meta.name}`, { lb: 0 });
    const weight = getElasticPenaltyWeight(meta, elasticMode);
    elasticSlacks.push({ slackVar: s, meta, weight });
    if (c.sense === "<=") {
      m.constraint(expr`${c.lhs} - ${s} <= ${c.rhs}`, meta.name);
    } else if (c.sense === ">=") {
      m.constraint(expr`${c.lhs} + ${s} >= ${c.rhs}`, meta.name);
    } else {
      const sNeg = m.continuous(`slkn_${meta.name}`, { lb: 0 });
      elasticSlacks.push({ slackVar: sNeg, meta, weight });
      m.constraint(expr`${c.lhs} + ${s} - ${sNeg} == ${c.rhs}`, meta.name);
    }
  };

  let totalReqD = 0;
  let totalReqE = 0;
  let totalReqN = 0;
  for (let d = 1; d <= numDays; d++) {
    const req = getRequiredDailyCoverage(state, d);
    totalReqD += req.D;
    totalReqE += req.E;
    totalReqN += req.N;
  }

  const customShiftDefs = state.customShiftDefs ?? [];
  const activeSkillDefs = state.skillDefs ?? createDefaultSkillDefs();
  const aggD: Record<string, Var> = {};
  const aggE: Record<string, Var> = {};
  const aggN: Record<string, Var> = {};
  const aggCustom: Record<string, Record<string, Var>> = {};

  const isDayAllowedForShiftAgg = (d: number, shiftCode: ShiftCode): boolean => {
    const dow = getDayOfWeek(config.year, config.month, d);
    for (const r of state.customRules) {
      if (
        r.enabled &&
        r.isHard !== false &&
        r.kind === "shift_day_restriction" &&
        r.shift === shiftCode
      ) {
        if (r.allowedDaysOfWeek?.length && !r.allowedDaysOfWeek.includes(dow)) return false;
        if (typeof r.startDay === "number" && d < r.startDay) return false;
        if (typeof r.endDay === "number" && d > r.endDay) return false;
      }
    }
    return true;
  };

  for (const cs of customShiftDefs) {
    aggCustom[cs.code] = {};
    let allowedDaysForCs = 0;
    for (let d = 1; d <= numDays; d++) {
      if (isDayAllowedForShiftAgg(d, cs.code)) allowedDaysForCs++;
    }
    const baseOden = getBaseOdenShift(cs.code, customShiftDefs);
    for (const nurse of nurses) {
      const forbidByContract =
        Boolean(nurse.forbiddenShifts?.includes(cs.code as ActiveShiftCode)) ||
        (baseOden !== "O" && Boolean(nurse.forbiddenShifts?.includes(baseOden))) ||
        (!nurse.nightOk && (baseOden === "E" || baseOden === "N"));
      aggCustom[cs.code][nurse.id] = m.continuous(`aggC_${cs.code}_${nurse.id}`, {
        lb: 0,
        ub: forbidByContract ? 0 : allowedDaysForCs,
      });
    }
  }

  const getNurseAggWorkVars = (nurseId: string): Var[] => [
    aggD[nurseId],
    aggE[nurseId],
    aggN[nurseId],
    ...customShiftDefs
      .filter((cs) => getBaseOdenShift(cs.code, customShiftDefs) !== "O")
      .map((cs) => aggCustom[cs.code][nurseId]),
  ];

  const getNurseAggNightVars = (nurseId: string): Var[] => [
    aggE[nurseId],
    aggN[nurseId],
    ...customShiftDefs
      .filter((cs) => {
        const b = getBaseOdenShift(cs.code, customShiftDefs);
        return b === "E" || b === "N";
      })
      .map((cs) => aggCustom[cs.code][nurseId]),
  ];

  const getNurseAggVarsForSelector = (selector: ShiftCode, nurseId: string): Var[] => {
    const vars: Var[] = [];
    if (doesShiftMatchGroup("D", selector, customShiftDefs, state.shiftAliases)) {
      vars.push(aggD[nurseId]);
    }
    if (doesShiftMatchGroup("E", selector, customShiftDefs, state.shiftAliases)) {
      vars.push(aggE[nurseId]);
    }
    if (doesShiftMatchGroup("N", selector, customShiftDefs, state.shiftAliases)) {
      vars.push(aggN[nurseId]);
    }
    for (const cs of customShiftDefs) {
      if (doesShiftMatchGroup(cs.code, selector, customShiftDefs, state.shiftAliases)) {
        vars.push(aggCustom[cs.code][nurseId]);
      }
    }
    return vars;
  };

  const getNurseAggExprForSelector = (selector: ShiftCode, nurseId: string): LinExpr => {
    const explicitSet = new Set(getNurseAggVarsForSelector(selector, nurseId));
    if (doesShiftMatchGroup("O", selector, customShiftDefs, state.shiftAliases)) {
      const allExplicit = [
        aggD[nurseId],
        aggE[nurseId],
        aggN[nurseId],
        ...customShiftDefs.map((cs) => aggCustom[cs.code][nurseId]),
      ];
      const unmatched = allExplicit.filter((v) => !explicitSet.has(v));
      return expr`${numDays} - ${sum(unmatched)}` as LinExpr;
    }
    return sum(Array.from(explicitSet));
  };

  for (const nurse of nurses) {
    const forbidD = Boolean(nurse.forbiddenShifts?.includes("D"));
    const forbidE = !nurse.nightOk || Boolean(nurse.forbiddenShifts?.includes("E"));
    const forbidN = !nurse.nightOk || Boolean(nurse.forbiddenShifts?.includes("N"));
    aggD[nurse.id] = m.continuous(`aggD_${nurse.id}`, {
      lb: 0,
      ub: forbidD ? 0 : numDays,
    });
    aggE[nurse.id] = m.continuous(`aggE_${nurse.id}`, {
      lb: 0,
      ub: forbidE ? 0 : numDays,
    });
    aggN[nurse.id] = m.continuous(`aggN_${nurse.id}`, {
      lb: 0,
      ub: forbidN ? 0 : numDays,
    });
    const nurseWorkVars = getNurseAggWorkVars(nurse.id);
    const nurseNightVars = getNurseAggNightVars(nurse.id);

    const effectiveMinOff = nurse.minMonthlyDaysOff ?? config.minMonthlyDaysOff;
    const maxWorkByOff = Math.round(numDays - effectiveMinOff);
    addTracked(expr`${sum(nurseWorkVars)} <= ${maxWorkByOff}`, {
      name: `monthly_off_min_${nurse.id}`,
      category: "monthly",
      labelJa: `月間最低公休数(${effectiveMinOff}日以上): ${nurse.name}(${nurse.id}) \u306E月間勤務日数\u306F最大${maxWorkByOff}日\u307E\u3067`,
      relatedNurseIds: [nurse.id],
      relaxSuggestion: `月間最低公休日数（現在:${effectiveMinOff}日）\u3092減\u3089\u3059\u304B、日別\u306E必要人数\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
    });

    if (typeof nurse.maxMonthlyWorkDays === "number") {
      const maxContractWork = nurse.maxMonthlyWorkDays;
      addTracked(
        expr`${sum(nurseWorkVars)} <= ${maxContractWork}`,
        {
          name: `monthly_work_max_${nurse.id}`,
          category: "monthly",
          labelJa: `月間最大勤務日数(${maxContractWork}日以下): ${nurse.name}(${nurse.id})`,
          relatedNurseIds: [nurse.id],
          relaxSuggestion: `${nurse.name}\u3055\u3093個人\u306E月間最大勤務日数（現在:${maxContractWork}日）\u3092引\u304D上\u3052\u3066\u304F\u3060\u3055\u3044。`,
        }
      );
    }

    if (forbidD) {
      const dBaseVars = [
        aggD[nurse.id],
        ...customShiftDefs
          .filter((cs) => getBaseOdenShift(cs.code, customShiftDefs) === "D")
          .map((cs) => aggCustom[cs.code][nurse.id]),
      ];
      addTracked(expr`${sum(dBaseVars)} <= 0`, {
        name: `forbid_contract_D_${nurse.id}`,
        category: "custom",
        labelJa: `個別契約(夜勤専従\u30FB日勤免除): ${nurse.name}(${nurse.id}) \u306F日勤不可`,
        relatedNurseIds: [nurse.id],
        relaxSuggestion: `${nurse.name}\u3055\u3093個人\u306E月間最低勤務日数\u3092夜勤上限以下\u306B引\u304D下\u3052\u308B\u304B、個人\u306E月間夜勤上限\u3092引\u304D上\u3052\u3066\u304F\u3060\u3055\u3044。`,
      });
    }
    const effectiveMinWork = nurse.minMonthlyWorkDays ?? config.minMonthlyWorkDays;
    const pinnedOffDays = Array.from(
      new Set(
        state.customRules
          .filter(
            (r) =>
              r.enabled &&
              r.isHard !== false &&
              r.kind === "pin_shift" &&
              r.nurseId === nurse.id &&
              Boolean(
                r.shift &&
                  resolveShiftSelector(r.shift, state).every(
                    (c) => getBaseOdenShift(c, customShiftDefs) === "O"
                  )
              ) &&
              typeof r.day === "number"
          )
          .map((r) => r.day!)
      )
    ).sort((a, b) => a - b);
    if (pinnedOffDays.length > 0) {
      const maxWorkAfterPinnedOff = Math.max(0, numDays - pinnedOffDays.length);
      addTracked(
        expr`${sum(nurseWorkVars)} <= ${maxWorkAfterPinnedOff}`,
        {
          name: `custom_pin_off_cap_${nurse.id}`,
          category: "custom",
          labelJa: `${nurse.name}(${nurse.id}) \u306E公休(O)固定 (${pinnedOffDays.length}日間) \u306B\u3088\u308A当月勤務可能日数\u306F最大${maxWorkAfterPinnedOff}日`,
          relatedNurseIds: [nurse.id],
          relaxSuggestion: `${nurse.name}\u3055\u3093\u306E公休固定日数（${pinnedOffDays.length}日間）\u3092減\u3089\u3059\u304B、${nurse.name}\u3055\u3093個人\u306E月間最低勤務日数（現在:${effectiveMinWork}日）\u3092引\u304D下\u3052\u3066\u304F\u3060\u3055\u3044。`,
        }
      );
    }

    const pinnedWorkDays = Array.from(
      new Set(
        state.customRules
          .filter(
            (r) =>
              r.enabled &&
              r.isHard !== false &&
              r.kind === "pin_shift" &&
              r.nurseId === nurse.id &&
              Boolean(
                r.shift &&
                  resolveShiftSelector(r.shift, state).every(
                    (c) => getBaseOdenShift(c, customShiftDefs) !== "O"
                  )
              ) &&
              typeof r.day === "number"
          )
          .map((r) => r.day!)
      )
    ).sort((a, b) => a - b);
    if (pinnedWorkDays.length > 0) {
      addTracked(
        expr`${sum(nurseWorkVars)} >= ${pinnedWorkDays.length}`,
        {
          name: `custom_pin_work_min_${nurse.id}`,
          category: "custom",
          labelJa: `${nurse.name}(${nurse.id}) \u306E出勤固定 (${pinnedWorkDays.length}日間) \u306B\u3088\u308A当月勤務日数\u306F最低${pinnedWorkDays.length}日以上必要`,
          relatedNurseIds: [nurse.id],
          relaxSuggestion: `${nurse.name}\u3055\u3093\u306E出勤固定日数（${pinnedWorkDays.length}日間）\u3092減\u3089\u3059\u304B、月間最大勤務日数\u30FB公休条件\u3092見直\u3057\u3066\u304F\u3060\u3055\u3044。`,
        }
      );
    }

    if (effectiveMinWork > 0) {
      addTracked(
        expr`${sum(nurseWorkVars)} >= ${effectiveMinWork}`,
        {
          name: `monthly_work_min_${nurse.id}`,
          category: "monthly",
          labelJa: `月間最低勤務日数(${effectiveMinWork}日以上): ${nurse.name}(${nurse.id})`,
          relatedNurseIds: [nurse.id],
          relaxSuggestion: `${nurse.name}\u3055\u3093個人\u306E月間最低勤務日数（現在:${effectiveMinWork}日）\u3092引\u304D下\u3052\u308B\u304B、公休固定\u306E日数\u3092減\u3089\u3057\u3066\u304F\u3060\u3055\u3044。`,
        }
      );
    }

    const effectiveMaxConsec = nurse.maxConsecutiveWorkDays ?? config.maxConsecutiveWorkDays;
    const tailStreak = config.enforcePrevMonthCarryover
      ? getPrevMonthTailWorkStreak(nurse.prevMonthShifts, customShiftDefs)
      : 0;
    const minOffByConsec = Math.floor(
      (numDays + Math.min(tailStreak, effectiveMaxConsec)) / (effectiveMaxConsec + 1)
    );
    const maxWorkByConsec = Math.max(0, numDays - minOffByConsec);
    addTracked(
      expr`${sum(nurseWorkVars)} <= ${maxWorkByConsec}`,
      {
        name: `consec_monthly_cap_${nurse.id}`,
        category: "consecutive",
        labelJa: `最大${effectiveMaxConsec}連勤制限\u306B\u3088\u308B月間稼働上限: ${nurse.name}(${nurse.id}) \u306F最低${minOffByConsec}日\u306E公休\u304C必要（最大${maxWorkByConsec}日勤務）`,
        relatedNurseIds: [nurse.id],
        relaxSuggestion: `最大連続勤務日数（現在:${effectiveMaxConsec}連勤）\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
      }
    );

    if (nurse.nightOk) {
      const effectiveMaxNight =
        nurse.maxMonthlyNightShifts ?? config.maxMonthlyNightShifts;
      addTracked(
        expr`${sum(nurseNightVars)} <= ${effectiveMaxNight}`,
        {
          name: `night_max_${nurse.id}`,
          category: "monthly",
          labelJa: `月間夜勤上限(${effectiveMaxNight}回以下): ${nurse.name}(${nurse.id}) \u306E準夜＋深夜合計 <= ${effectiveMaxNight}回`,
          relatedNurseIds: [nurse.id],
          relaxSuggestion: `月間夜勤上限回数（現在:${effectiveMaxNight}回）\u30921〜2回引\u304D上\u3052\u3066\u304F\u3060\u3055\u3044。`,
        }
      );
    }

    if (config.enforce36Agreement) {
      const prev11Hours = nurse.yearly36Stats?.prev11MonthsOvertimeHours ?? 0;
      const remainingAnnualHours = Math.max(0, config.maxAnnualOvertimeHours - prev11Hours);
      const effectiveOvertimeCap = Math.min(config.maxMonthlyOvertimeHours, remainingAnnualHours);
      const aggExcess = m.continuous(`aggEx_${nurse.id}`, { lb: 0 });
      m.constraint(
        expr`${sum(nurseWorkVars)} - ${aggExcess} <= 20`,
        `aggEx_def_${nurse.id}`
      );
      const customOvertimeTerms: LinExpr[] = customShiftDefs.map(
        (cs) => expr`${cs.overtimeHoursPerShift ?? 0.5} * ${aggCustom[cs.code][nurse.id]}` as LinExpr
      );
      const aggOvertimeExpr =
        customOvertimeTerms.length > 0
          ? expr`1.0 * ${aggD[nurse.id]} + 1.5 * ${aggE[nurse.id]} + 2.0 * ${aggN[nurse.id]} + ${sum(customOvertimeTerms)} + 8.0 * ${aggExcess}`
          : expr`1.0 * ${aggD[nurse.id]} + 1.5 * ${aggE[nurse.id]} + 2.0 * ${aggN[nurse.id]} + 8.0 * ${aggExcess}`;
      addTracked(
        expr`${aggOvertimeExpr} <= ${effectiveOvertimeCap}`,
        {
          name: `labor36_overtime_${nurse.id}`,
          category: "labor_36",
          labelJa: `36協定 時間外労働上限: ${nurse.name}(${nurse.id}) \u306E当月時間外 <= ${effectiveOvertimeCap}h（過去11\u30F6月累計:${prev11Hours}h / 年間上限:${config.maxAnnualOvertimeHours}h\u30FB月上限:${config.maxMonthlyOvertimeHours}h）`,
          relatedNurseIds: [nurse.id],
          relaxSuggestion: `36協定\u306E年間時間外上限（現在:${config.maxAnnualOvertimeHours}h）\u307E\u305F\u306F月間上限（現在:${config.maxMonthlyOvertimeHours}h）\u3092調整\u3057\u3066\u304F\u3060\u3055\u3044。`,
        }
      );
    }
  }

  // Monthly shift_count_quota rules in Aggregate Model
  for (const rule of state.customRules) {
    if (!rule.enabled || rule.isHard === false || rule.kind !== "shift_count_quota" || !rule.shift) {
      continue;
    }
    const targetNurses = nurses.filter((n) => isNurseTargetedByRule(n, rule, activeSkillDefs));
    const shiftMeta = getShiftMeta(rule.shift, customShiftDefs, state.shiftAliases);
    for (const nurse of targetNurses) {
      const prevCount = rule.includePrevMonth
        ? getNursePrevCompletedShiftCount(nurse, rule.shift, customShiftDefs)
        : 0;
      const effectiveMin =
        typeof rule.minCount === "number" ? Math.max(0, rule.minCount - prevCount) : undefined;
      const effectiveMax =
        typeof rule.maxCount === "number" ? rule.maxCount - prevCount : undefined;

      const shiftCountExpr = getNurseAggExprForSelector(rule.shift, nurse.id);
      if (typeof effectiveMin === "number" && effectiveMin > 0) {
        addTracked(expr`${shiftCountExpr} >= ${effectiveMin}`, {
          name: `quota_min_${rule.id}_${nurse.id}`,
          category: "custom",
          labelJa: `${rule.description}（${nurse.name}(${nurse.id}) \u306E当月「${shiftMeta.label}」>= ${effectiveMin}回）`,
          relatedNurseIds: [nurse.id],
          relaxSuggestion: `追加\u30EB\u30FC\u30EB「${rule.description}」\u306E必要回数\u3092減\u3089\u3059\u304B解除\u3057\u3066\u304F\u3060\u3055\u3044。`,
        });
      }
      if (typeof effectiveMax === "number") {
        addTracked(expr`${shiftCountExpr} <= ${effectiveMax}`, {
          name: `quota_max_${rule.id}_${nurse.id}`,
          category: "custom",
          labelJa: `${rule.description}（${nurse.name}(${nurse.id}) \u306E当月「${shiftMeta.label}」<= ${effectiveMax}回）`,
          relatedNurseIds: [nurse.id],
          relaxSuggestion: `追加\u30EB\u30FC\u30EB「${rule.description}」\u306E上限回数\u3092緩和\u3059\u308B\u304B解除\u3057\u3066\u304F\u3060\u3055\u3044。`,
        });
      }
    }
  }

  addTracked(
    expr`${sum(nurses.flatMap((n) => getNurseAggVarsForSelector("D", n.id)))} >= ${totalReqD}`,
    {
      name: "monthly_total_cov_D",
      category: "coverage",
      labelJa: `月間\u306E日勤(D)総必要枠: 1\u30F6月計 ${totalReqD}\u30B7\u30D5\u30C8以上\u304C必要（平日${config.weekdayDayStaff}名\u30FB土日${config.weekendDayStaff}名）`,
      relaxSuggestion: "平日\u307E\u305F\u306F土日\u306E日勤必要人数\u3092減\u3089\u3057\u3066\u304F\u3060\u3055\u3044。",
    }
  );

  addTracked(expr`${sum(nurses.map((n) => aggE[n.id]))} >= ${totalReqE}`, {
    name: "monthly_total_cov_E",
    category: "coverage",
    labelJa: `月間\u306E準夜勤(E)総必要枠: 1\u30F6月計 ${totalReqE}\u30B7\u30D5\u30C8以上\u304C必要（毎日${config.eveningStaff}名）`,
    relaxSuggestion: "準夜勤\u306E必要人数\u3092減\u3089\u3059\u304B、月間夜勤上限\u3092引\u304D上\u3052\u3066\u304F\u3060\u3055\u3044。",
  });

  addTracked(expr`${sum(nurses.map((n) => aggN[n.id]))} >= ${totalReqN}`, {
    name: "monthly_total_cov_N",
    category: "coverage",
    labelJa: `月間\u306E深夜勤(N)総必要枠: 1\u30F6月計 ${totalReqN}\u30B7\u30D5\u30C8以上\u304C必要（毎日${config.nightStaff}名）`,
    relaxSuggestion: "深夜勤\u306E必要人数\u3092減\u3089\u3059\u304B、月間夜勤上限\u3092引\u304D上\u3052\u3066\u304F\u3060\u3055\u3044。",
  });

  if (config.enforceSkillCoverage) {
    const activeSkillDefs = state.skillDefs ?? createDefaultSkillDefs();
    for (const sd of activeSkillDefs) {
      if (typeof sd.maxEvening !== "number" && typeof sd.maxNight !== "number") continue;
      const nonMatched = nurses.filter(
        (n) => !doesNurseSatisfySkill(n, sd.code, activeSkillDefs) && n.nightOk
      );
      const reqNonMatchedE =
        typeof sd.maxEvening === "number"
          ? numDays * Math.max(0, config.eveningStaff - sd.maxEvening)
          : 0;
      const reqNonMatchedN =
        typeof sd.maxNight === "number"
          ? numDays * Math.max(0, config.nightStaff - sd.maxNight)
          : 0;
      if (nonMatched.length > 0 && (reqNonMatchedE > 0 || reqNonMatchedN > 0)) {
        addTracked(
          expr`${sum(nonMatched.map((n) => aggE[n.id]))} + ${sum(nonMatched.map((n) => aggN[n.id]))} >= ${
            reqNonMatchedE + reqNonMatchedN
          }`,
          {
            name: `monthly_non_${sd.code}_night_cov`,
            category: "skill",
            labelJa: `夜勤\u306E「${sd.label}」上限（準夜${sd.maxEvening ?? "制限\u306A\u3057"}名\u30FB深夜${sd.maxNight ?? "制限\u306A\u3057"}名\u307E\u3067）\u306B\u3088\u308A、他\u30B9\u30BF\u30C3\u30D5(${nonMatched.length}名)\u3067月間計${
              reqNonMatchedE + reqNonMatchedN
            }枠以上\u306E夜勤\u30AB\u30D0\u30FC\u304C必要`,
            relaxSuggestion: `月間夜勤上限（現在:${config.maxMonthlyNightShifts}回）\u3092引\u304D上\u3052\u308B\u304B、「${sd.label}」\u306E夜勤上限\u3092緩和\u3057\u3066\u304F\u3060\u3055\u3044。`,
          }
        );
      }
    }
  }

  m.objective(
    minimize(sum(elasticSlacks, (entry) => expr`${entry.weight} * ${entry.slackVar}`))
  );

  return { model: m, constraintMeta, elasticSlacks };
}

function maxWorkDaysCap(v: number): number {
  return Math.max(0, Math.round(v));
}

function collectViolatedSlacks(
  elasticSlacks: readonly ElasticSlackEntry[],
  targetMap: Map<string, ConstraintMeta>
): void {
  for (const entry of elasticSlacks) {
    const val = entry.slackVar.value ?? 0;
    if (val > 1e-4) {
      targetMap.set(entry.meta.name, entry.meta);
    }
  }
}

/**
 * Diagnoses conflicting constraints using ONLY HiGHS (`@ohtaman/washi`) via two-pass
 * Elastic Constraint Relaxation (Slack Penalty Minimization).
 *
 * Requires no `SharedArrayBuffer` / COOP-COEP headers, runs in < 30ms, and works
 * out-of-the-box on GitHub Pages.
 */
export async function diagnoseNurseScheduleWithHiGHS(
  state: NurseSchedulingState,
  options?: { assumeInfeasibleFromMip?: boolean; signal?: AbortSignal; useWorker?: boolean }
): Promise<{ status: "Sat" | "Unsat"; conflicts: ConstraintMeta[]; rawNames: string[] }> {
  const workerOpt = options?.useWorker !== undefined ? { useWorker: options.useWorker } : {};
  // Determine candidate active days (boundary days + days with custom rules + date spans + days with multiple hard requests)
  const candidateDays = new Set<number>([1, 2, 3]);
  const addDayWithNeighbors = (d: number) => {
    if (d >= 1 && d <= state.config.numDays) {
      candidateDays.add(d);
      if (d > 1) candidateDays.add(d - 1);
      if (d < state.config.numDays) candidateDays.add(d + 1);
    }
  };
  for (const r of state.customRules) {
    if (!r.enabled || r.isHard === false) continue;
    if (typeof r.day === "number") {
      addDayWithNeighbors(r.day);
    }
    if (typeof r.startDay === "number" || typeof r.endDay === "number") {
      const sDay = Math.max(1, r.startDay ?? 1);
      const eDay = Math.min(state.config.numDays, r.endDay ?? state.config.numDays);
      for (let d = sDay; d <= eDay; d++) {
        candidateDays.add(d);
      }
      addDayWithNeighbors(sDay);
      addDayWithNeighbors(eDay);
    }
    if (r.kind === "staffing_rule") {
      for (let d = 1; d <= state.config.numDays; d++) {
        if (isStaffingRuleApplicableOnDay(r, d, state.config)) {
          candidateDays.add(d);
        }
      }
    }
    if (Array.isArray(r.allowedDaysOfWeek) && r.allowedDaysOfWeek.length > 0) {
      for (let d = 1; d <= state.config.numDays; d++) {
        const dow = getDayOfWeek(state.config.year, state.config.month, d);
        if (r.allowedDaysOfWeek.includes(dow)) {
          candidateDays.add(d);
        }
      }
    }
  }
  const hardCountByDay = new Map<number, number>();
  for (const p of state.preferences) {
    if (p.isHard) {
      hardCountByDay.set(p.day, (hardCountByDay.get(p.day) ?? 0) + 1);
    }
  }
  for (const [d, cnt] of hardCountByDay.entries()) {
    if (cnt >= 2) candidateDays.add(d);
  }

  // Stage 1: Fast HiGHS Elastic check on Aggregate Monthly & Consecutive Capacity (~90 continuous vars, < 10ms)
  const pass1Agg = buildAggregateMonthlyHiGHSModel(state, "prefer_structural");
  await pass1Agg.model.solve({ timeLimit: 1.0, signal: options?.signal, ...workerOpt });
  if ((pass1Agg.model.objectiveValue ?? 0) > 1e-4) {
    const found = new Map<string, ConstraintMeta>();
    collectViolatedSlacks(pass1Agg.elasticSlacks, found);

    const pass2Agg = buildAggregateMonthlyHiGHSModel(state, "prefer_user");
    await pass2Agg.model.solve({ timeLimit: 1.0, signal: options?.signal, ...workerOpt });
    collectViolatedSlacks(pass2Agg.elasticSlacks, found);

    const conflicts = Array.from(found.values());
    if (conflicts.length > 0) {
      return {
        status: "Unsat",
        conflicts,
        rawNames: conflicts.map((c) => c.name),
      };
    }
  }

  // Stage 2: Fast HiGHS Elastic check on the focused daily/boundary constraint subset
  const pass1Daily = buildNurseWashiModel(state, {
    solver: "highs",
    onlyDays: candidateDays,
    elasticWeightMode: "prefer_structural",
  });
  await pass1Daily.model.solve({ timeLimit: 1.0, signal: options?.signal, ...workerOpt });
  if ((pass1Daily.model.objectiveValue ?? 0) > 1e-4) {
    const found = new Map<string, ConstraintMeta>();
    collectViolatedSlacks(pass1Daily.elasticSlacks, found);

    // Run Pass 2 ("prefer_user") to also capture the structural/carryover/skill/coverage rules that clashed with the user rules
    const pass2Daily = buildNurseWashiModel(state, {
      solver: "highs",
      onlyDays: candidateDays,
      elasticWeightMode: "prefer_user",
    });
    await pass2Daily.model.solve({ timeLimit: 1.0, signal: options?.signal, ...workerOpt });
    collectViolatedSlacks(pass2Daily.elasticSlacks, found);

    const conflicts = Array.from(found.values());
    if (conflicts.length > 0) {
      return {
        status: "Unsat",
        conflicts,
        rawNames: conflicts.map((c) => c.name),
      };
    }
  }

  // Stage 3: Full-month HiGHS Elastic check (when MIP proved infeasibility or when full-month custom rules like quotas/prerequisites are active)
  const hasFullMonthCustomRules = state.customRules.some(
    (r) =>
      r.enabled &&
      r.isHard !== false &&
      (r.kind === "shift_count_quota" || r.kind === "shift_prerequisite")
  );
  if (
    (options?.assumeInfeasibleFromMip || hasFullMonthCustomRules) &&
    candidateDays.size < state.config.numDays
  ) {
    let needsFullElastic = Boolean(options?.assumeInfeasibleFromMip);
    if (!needsFullElastic) {
      const checkFull = buildNurseWashiModel(state, { solver: "highs" });
      const checkStatus = await checkFull.model.solve({
        timeLimit: 2.0,
        relativeGap: 1.0,
        signal: options?.signal,
        ...workerOpt,
      });
      needsFullElastic = !(checkStatus === "Optimal" || checkFull.model.hasPrimalSolution);
    }
    if (needsFullElastic) {
      const pass1Full = buildNurseWashiModel(state, {
        solver: "highs",
        elasticWeightMode: "prefer_structural",
      });
      await pass1Full.model.solve({ timeLimit: 1.5, signal: options?.signal, ...workerOpt });
      if ((pass1Full.model.objectiveValue ?? 0) > 1e-4) {
        const found = new Map<string, ConstraintMeta>();
        collectViolatedSlacks(pass1Full.elasticSlacks, found);

        const pass2Full = buildNurseWashiModel(state, {
          solver: "highs",
          elasticWeightMode: "prefer_user",
        });
        await pass2Full.model.solve({ timeLimit: 1.5, signal: options?.signal, ...workerOpt });
        collectViolatedSlacks(pass2Full.elasticSlacks, found);

        const conflicts = Array.from(found.values());
        if (conflicts.length > 0) {
          return {
            status: "Unsat",
            conflicts,
            rawNames: conflicts.map((c) => c.name),
          };
        }
      }
    }
  }

  if (options?.assumeInfeasibleFromMip) {
    return {
      status: "Unsat",
      conflicts: [],
      rawNames: [],
    };
  }

  return {
    status: "Sat",
    conflicts: [],
    rawNames: [],
  };
}

/**
 * Computes a cell-by-cell diff summary between a previous schedule and a newly solved schedule.
 */
export function computeScheduleDiff(
  state: NurseSchedulingState,
  prevSchedule: MonthlyScheduleMap | null | undefined,
  nextSchedule: MonthlyScheduleMap | null | undefined
): ScheduleDiffSummary | null {
  if (!prevSchedule || !nextSchedule) return null;
  const changes: ScheduleCellChange[] = [];
  const affectedNurses = new Set<string>();
  let totalCells = 0;

  for (const nurse of state.nurses) {
    const prevRow = prevSchedule[nurse.id];
    const nextRow = nextSchedule[nurse.id];
    if (!prevRow || !nextRow) continue;
    for (let idx = 0; idx < state.config.numDays; idx++) {
      totalCells++;
      const prevShift = prevRow[idx] ?? "O";
      const nextShift = nextRow[idx] ?? "O";
      if (prevShift !== nextShift) {
        affectedNurses.add(nurse.id);
        changes.push({
          nurseId: nurse.id,
          nurseName: nurse.name,
          day: idx + 1,
          prevShift,
          nextShift,
        });
      }
    }
  }

  if (totalCells === 0) return null;
  const changedCellsCount = changes.length;
  const unchangedCellsCount = totalCells - changedCellsCount;
  const retentionRatePct = Math.round((unchangedCellsCount / totalCells) * 1000) / 10;

  return {
    totalCells,
    changedCellsCount,
    unchangedCellsCount,
    retentionRatePct,
    affectedNursesCount: affectedNurses.size,
    changes,
  };
}

/**
 * Solves the 1-month nurse scheduling problem using WaSHI (HiGHS), verifies with `verify()`,
 * and automatically diagnoses conflicts using HiGHS Elastic Constraint Relaxation if `Infeasible`.
 */
export async function solveNurseScheduleWithWashi(
  state: NurseSchedulingState,
  options?: {
    signal?: AbortSignal;
    timeLimit?: number;
    useWorker?: boolean;
    referenceSchedule?: MonthlyScheduleMap | null;
  }
): Promise<WashiSolveOutcome> {
  const t0 = performance.now();

  if (state.nurses.length === 0) {
    const emptySchedule: MonthlyScheduleMap = {};
    return {
      status: "Optimal",
      solverUsed: "HiGHS (WASM)",
      buildTimeMs: 0,
      solveTimeMs: 0,
      numVariables: 0,
      numConstraints: 0,
      objectiveValue: 0,
      validatedByWashi: true,
      maxViolation: 0,
      schedule: emptySchedule,
      evaluation: evaluateNurseSchedule(state, emptySchedule),
      modelCodePreview: "// (\u30B9\u30BF\u30C3\u30D5\u30C7\u30FC\u30BF\u304C未登録\u3067\u3059。\u30B5\u30F3\u30D7\u30EB生成\u307E\u305F\u306FCSV\u30A4\u30F3\u30DD\u30FC\u30C8\u3092行\u3063\u3066\u304F\u3060\u3055\u3044。)",
      lpPreview: "// (Empty model)",
      conflicts: [],
      rawConflictNames: [],
    };
  }
  const useRefSchedule =
    state.config.preserveCurrentSchedule !== false && Boolean(options?.referenceSchedule);
  const { model, vD, vE, vN, vCustom, constraintMeta } = buildNurseWashiModel(state, {
    solver: "highs",
    referenceSchedule: useRefSchedule ? options?.referenceSchedule : null,
  });
  const customShiftDefs = state.customShiftDefs ?? [];

  const lpFull = model.toLpString();
  const lpLines = lpFull.split("\n");
  const lpPreview =
    lpLines.length > 140
      ? lpLines.slice(0, 120).join("\n") +
        `\n... (${lpLines.length - 140} lines omitted) ...\n` +
        lpLines.slice(-20).join("\n")
      : lpFull;

  const buildTimeMs = Math.max(1, Math.round(performance.now() - t0));
  const numVariables = model.variables.size;
  const numConstraints = model.constraints.size;
  const modelCodePreview = generateWashiCodePreview(state);

  const tSolve0 = performance.now();
  let status: string;
  try {
    status = await model.solve({
      timeLimit: options?.timeLimit ?? 10.0,
      relativeGap: useRefSchedule ? 0.0005 : 0.01,
      signal: options?.signal,
      ...(options?.useWorker !== undefined ? { useWorker: options.useWorker } : {}),
    });
  } catch (err: any) {
    return {
      status: "Error",
      solverUsed: "HiGHS (WASM)",
      buildTimeMs,
      solveTimeMs: Math.round(performance.now() - tSolve0),
      numVariables,
      numConstraints,
      objectiveValue: null,
      validatedByWashi: false,
      maxViolation: 0,
      schedule: null,
      evaluation: null,
      lpPreview,
      modelCodePreview,
      conflicts: [],
      rawConflictNames: [],
      errorMessage: err?.message ?? String(err),
    };
  }
  const solveTimeMs = Math.max(1, Math.round(performance.now() - tSolve0));

  if (status === "Optimal" || model.hasPrimalSolution) {
    const schedule: MonthlyScheduleMap = {};
    for (const nurse of state.nurses) {
      const row: ShiftCode[] = [];
      for (let idx = 0; idx < state.config.numDays; idx++) {
        const isD = Math.round(vD[nurse.id][idx]?.value ?? 0) === 1;
        const isE = Math.round(vE[nurse.id][idx].value ?? 0) === 1;
        const isN = Math.round(vN[nurse.id][idx].value ?? 0) === 1;
        let assigned: ShiftCode = isD ? "D" : isE ? "E" : isN ? "N" : "O";
        if (assigned === "O" && customShiftDefs.length > 0) {
          for (const cs of customShiftDefs) {
            if (Math.round(vCustom[cs.code]?.[nurse.id]?.[idx]?.value ?? 0) === 1) {
              assigned = cs.code;
              break;
            }
          }
        }
        row.push(assigned);
      }
      schedule[nurse.id] = row;
    }

    // Mandatory WaSHI self-verification
    const report = model.verify();
    const evaluation = evaluateNurseSchedule(state, schedule);
    const diffFromPrevious = options?.referenceSchedule
      ? computeScheduleDiff(state, options.referenceSchedule, schedule)
      : null;

    return {
      status: status === "Optimal" ? "Optimal" : "Feasible",
      solverUsed: "HiGHS (WASM)",
      buildTimeMs,
      solveTimeMs,
      numVariables,
      numConstraints,
      objectiveValue:
        model.objectiveValue !== null && model.objectiveValue !== undefined
          ? Math.round(model.objectiveValue * 10) / 10
          : null,
      validatedByWashi: report.valid,
      maxViolation: report.maxViolation,
      schedule,
      evaluation,
      diffFromPrevious,
      lpPreview,
      modelCodePreview,
      conflicts: [],
      rawConflictNames: [],
    };
  }

  // If Infeasible, diagnose conflicts with HiGHS Elastic Relaxation
  if (status === "Infeasible") {
    try {
      const highsDiag = await diagnoseNurseScheduleWithHiGHS(state, {
        assumeInfeasibleFromMip: true,
        signal: options?.signal,
        ...(options?.useWorker !== undefined ? { useWorker: options.useWorker } : {}),
      });
      return {
        status: "Infeasible",
        solverUsed: "HiGHS (WASM)",
        buildTimeMs,
        solveTimeMs: Math.max(1, Math.round(performance.now() - tSolve0)),
        numVariables,
        numConstraints,
        objectiveValue: null,
        validatedByWashi: false,
        maxViolation: 0,
        schedule: null,
        evaluation: null,
        lpPreview,
        modelCodePreview,
        conflicts: highsDiag.conflicts,
        rawConflictNames: highsDiag.rawNames,
      };
    } catch (diagErr: any) {
      return {
        status: "Infeasible",
        solverUsed: "HiGHS (WASM)",
        buildTimeMs,
        solveTimeMs,
        numVariables,
        numConstraints,
        objectiveValue: null,
        validatedByWashi: false,
        maxViolation: 0,
        schedule: null,
        evaluation: null,
        lpPreview,
        modelCodePreview,
        conflicts: [],
        rawConflictNames: [],
        errorMessage: diagErr?.message ?? String(diagErr),
      };
    }
  }

  return {
    status: "Error",
    solverUsed: "HiGHS (WASM)",
    buildTimeMs,
    solveTimeMs,
    numVariables,
    numConstraints,
    objectiveValue: null,
    validatedByWashi: false,
    maxViolation: 0,
    schedule: null,
    evaluation: null,
    lpPreview,
    modelCodePreview,
    conflicts: [],
    rawConflictNames: [],
    errorMessage: `Solver returned status: ${status}`,
  };
}

