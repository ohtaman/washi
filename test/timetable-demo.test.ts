import { describe, it, expect, vi } from "vitest";

vi.mock("../src/modeler/solvers/highs/worker-client.js", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("../src/modeler/solvers/highs/worker-client.js")
  >();
  return {
    ...actual,
    solveLp: (lpString: string, options?: Parameters<typeof actual.solveLp>[1]) =>
      actual.solveLp(
        lpString,
        options?.useWorker ? { ...options, useWorker: false } : options
      ),
    solveBinary: (
      payload: Parameters<typeof actual.solveBinary>[0],
      options?: Parameters<typeof actual.solveBinary>[1],
      initialSolution?: Parameters<typeof actual.solveBinary>[2]
    ) =>
      actual.solveBinary(
        payload,
        options?.useWorker ? { ...options, useWorker: false } : options,
        initialSolution
      ),
  };
});
import {
  createBlankTimetableState,
  generateTimetableState,
  injectTimetableConflictScenario,
} from "../examples/web-demo/apps/ai-timetable/generator.js";
import {
  buildTimetableWashiModel,
  computeTimetableDiff,
  diagnoseTimetableWithHiGHS,
  solveTimetableWithWashi,
} from "../examples/web-demo/apps/ai-timetable/solver.js";
import {
  applyTimetableChatOperationsToState,
  buildCompactStateCatalogPrompt,
  checkGeminiNanoAvailability,
  convertToolCallToTimetableOperation,
  createTimetableGeminiNanoManager,
  resolveCourseFromText,
  resolveProfessorFromText,
  resolveRoomFromText,
} from "../examples/web-demo/apps/ai-timetable/nano-client.js";
import {
  COURSE_PROFILE_I18N,
  PROFESSOR_PROFILE_I18N,
  ROOM_PROFILE_I18N,
  UI_TEXT_I18N,
  detectBrowserTimetableLang,
  formatConstraintMetaI18n,
  formatCustomRuleI18n,
  formatDiffReasonI18n,
  getTimetableLang,
} from "../examples/web-demo/apps/ai-timetable/i18n.js";
import {
  resolveDayToken,
  resolvePeriodNumbers,
} from "../examples/web-demo/apps/ai-timetable/types.js";
import {
  isGeminiNanoVisibleStatus,
  setAiDrawerOpen,
  updateNanoStatusUI,
} from "../examples/web-demo/apps/ai-timetable/main.js";

describe("University Course Timetabling AI Copilot Demo (UCTP, HiGHS)", () => {
  it("solves the default 30-course (36-session) 7-room 10-professor timetable to Optimal and passes verify()", async () => {
    const state = generateTimetableState();
    expect(state.courses.length).toBe(30);
    expect(state.rooms.length).toBe(7);
    expect(state.professors.length).toBe(10);
    expect(state.config.maxProfessorSessionsPerDay).toBe(2);
    expect(state.config.maxCohortCompulsoryPerDay).toBe(3);
    expect(state.customRules.length).toBe(3);
    expect(state.customRules[0].kind).toBe("course_precedence");

    const t0 = performance.now();
    const res = await solveTimetableWithWashi(state);
    const elapsed = Math.round(performance.now() - t0);

    console.log(
      `[UCTP Default] status=${res.status}, vars=${res.numVariables}, constrs=${res.numConstraints}, build=${res.buildTimeMs}ms, solve=${res.solveTimeMs}ms, total=${elapsed}ms, obj=${res.objectiveValue}`
    );

    expect(res.status).toBe("Optimal");
    expect(res.validatedByWashi).toBe(true);
    expect(res.maxViolation).toBeLessThanOrEqual(1e-6);
    expect(res.evaluation?.valid).toBe(true);
    expect(res.evaluation?.hardViolationCount).toBe(0);
    expect(res.timetable?.sessions.length).toBe(36);

    // Verify all 10 professors' unavailable days and unavailable slots are obeyed
    for (const prof of state.professors) {
      const profCourses = state.courses.filter((x) => x.professorId === prof.id);
      for (const c of profCourses) {
        const assigned = res.timetable!.byCourse[c.id];
        for (const s of assigned) {
          expect(prof.unavailableDays).not.toContain(s.day);
          expect(
            prof.unavailableSlots.some((u) => u.day === s.day && u.period === s.period)
          ).toBe(false);
        }
      }
    }

    // Verify adjunct professors only teach on their contracted days:
    // P09 (小林 拓海): only Tue or Thu
    for (const c of state.courses.filter((x) => x.professorId === "P09")) {
      const assigned = res.timetable!.byCourse[c.id];
      for (const s of assigned) {
        expect(["Tue", "Thu"]).toContain(s.day);
      }
    }
    // P10 (加藤 優奈): only Wed or Fri
    for (const c of state.courses.filter((x) => x.professorId === "P10")) {
      const assigned = res.timetable!.byCourse[c.id];
      for (const s of assigned) {
        expect(["Wed", "Fri"]).toContain(s.day);
      }
    }

    // Verify student cohort curriculum no-overlap:
    // No cohort should have more than 1 course session in the same slot (day, period)
    const cohortSlots: Record<string, Set<string>> = { Y1: new Set(), Y2: new Set(), Y3: new Set(), Y4: new Set() };
    for (const session of res.timetable!.sessions) {
      const course = state.courses.find((c) => c.id === session.courseId)!;
      for (const cohortId of course.cohorts) {
        const slotKey = `${session.day}_P${session.period}`;
        expect(cohortSlots[cohortId].has(slotKey)).toBe(false);
        cohortSlots[cohortId].add(slotKey);
      }
    }

    // Verify PC lab courses are strictly assigned to PC labs (R301 or R302)
    for (const cId of ["C05", "C06", "C12", "C19", "C20", "C27", "C28", "C29", "C30"]) {
      const assigned = res.timetable!.byCourse[cId];
      expect(assigned.length).toBeGreaterThan(0);
      for (const s of assigned) {
        expect(["R301", "R302"]).toContain(s.roomId);
      }
    }

    // Verify the 3 default curriculum rules are strictly satisfied
    const DAY_ORDER = ["Mon", "Tue", "Wed", "Thu", "Fri"];
    const c01Day = DAY_ORDER.indexOf(res.timetable!.byCourse["C01"][0].day);
    const c05Day = DAY_ORDER.indexOf(res.timetable!.byCourse["C05"][0].day);
    const c06Day = DAY_ORDER.indexOf(res.timetable!.byCourse["C06"][0].day);
    expect(c01Day).toBeLessThanOrEqual(c05Day);
    expect(c05Day).toBeLessThanOrEqual(c06Day);

    const c16Sessions = res.timetable!.byCourse["C16"];
    const c19Sessions = res.timetable!.byCourse["C19"];
    expect(c19Sessions).toHaveLength(1);
    expect(
      c16Sessions.some(
        (s16) =>
          s16.day === c19Sessions[0].day &&
          Math.abs(s16.period - c19Sessions[0].period) === 1
      )
    ).toBe(true);

    // Verify key prompt-chip scenarios remain Optimal under the high-density dataset
    for (const scenarioOps of [
      [{ op: "set_professor_unavailability" as const, professorId: "P01", days: ["Fri" as const], periods: [3 as const, 4 as const, 5 as const], isHard: true }],
      [{ op: "set_professor_unavailability" as const, professorId: "P01", days: ["Mon" as const], periods: [1 as const, 2 as const, 3 as const, 4 as const, 5 as const], isHard: true }],
      [{ op: "add_room_closure" as const, roomId: "R301", days: ["Thu" as const], periods: [3 as const, 4 as const, 5 as const] }],
      [{ op: "set_config_param" as const, paramName: "maxProfessorConsecutivePeriods" as const, paramValue: 1 }],
    ]) {
      const { updatedState } = applyTimetableChatOperationsToState(state, scenarioOps);
      const chipRes = await solveTimetableWithWashi(updatedState);
      expect(chipRes.status).toBe("Optimal");
      expect(chipRes.validatedByWashi).toBe(true);
    }
  }, 30_000);

  it("applies natural-language tool operations (pin slot, consecutive sessions, no-overlap, adjunct afternoon-only) and re-optimizes", async () => {
    const baseState = generateTimetableState();
    const ops = [
      convertToolCallToTimetableOperation(
        {
          tool_name: "pin_course_slot",
          args: { course: "数理最適化", days: ["Tue", "Thu"], periods: [2], room: "101大講義室", isHard: true },
        },
        baseState
      )!,
      convertToolCallToTimetableOperation(
        {
          tool_name: "add_course_relation_rule",
          args: {
            relationKind: "course_consecutive",
            course: "\u30BD\u30D5\u30C8\u30A6\u30A7\u30A2\u8A2D\u8A08\u6F14\u7FD2",
            isHard: true,
          },
        },
        baseState
      )!,
      convertToolCallToTimetableOperation(
        {
          tool_name: "add_course_relation_rule",
          args: {
            relationKind: "course_no_overlap",
            course: "機械学習",
            secondCourse: "自然言語処理",
            isHard: true,
          },
        },
        baseState
      )!,
      convertToolCallToTimetableOperation(
        {
          tool_name: "set_professor_unavailability",
          args: {
            professor: "小林 拓海",
            days: ["Tue", "Thu"],
            periods: [3, 4, 5],
            exclusiveAvailable: true,
            isHard: true,
          },
        },
        baseState
      )!,
    ];

    const { updatedState, appliedLogs } = applyTimetableChatOperationsToState(baseState, ops);
    expect(appliedLogs.length).toBe(4);

    const res = await solveTimetableWithWashi(updatedState);
    expect(res.status).toBe("Optimal");
    expect(res.validatedByWashi).toBe(true);

    // 1. Verify C15 (数理最適化, 2 sessions/wk) has sessions at both Tue Period 2 and Thu Period 2 in R101
    const c15Sessions = res.timetable!.byCourse["C15"];
    expect(
      c15Sessions.some((s) => s.day === "Tue" && s.period === 2 && s.roomId === "R101")
    ).toBe(true);
    expect(
      c15Sessions.some((s) => s.day === "Thu" && s.period === 2 && s.roomId === "R101")
    ).toBe(true);

    // 2. Verify C12 (Software Design Lab) has 2 sessions on the same day in consecutive periods
    const c12Sessions = res.timetable!.byCourse["C12"];
    expect(c12Sessions.length).toBe(2);
    expect(c12Sessions[0].day).toBe(c12Sessions[1].day);
    expect(Math.abs(c12Sessions[0].period - c12Sessions[1].period)).toBe(1);

    // 3. Verify P09 (小林) only teaches on Tue/Thu in periods 3, 4, or 5
    for (const cId of ["C18", "C22"]) {
      for (const s of res.timetable!.byCourse[cId]) {
        expect(["Tue", "Thu"]).toContain(s.day);
        expect([3, 4, 5]).toContain(s.period);
      }
    }
  }, 30_000);

  it("diagnoses all 3 conflict scenarios (prof_impossible_day, room_double_book, pc_lab_overload) with HiGHS Elastic Relaxation", async () => {
    const baseState = generateTimetableState();
    const satDiag = await diagnoseTimetableWithHiGHS(baseState);
    expect(satDiag.status).toBe("Sat");
    expect(satDiag.conflicts).toEqual([]);

    for (const scenario of [
      "prof_impossible_day",
      "room_double_book",
      "pc_lab_overload",
    ] as const) {
      const { updatedState } = injectTimetableConflictScenario(baseState, scenario);
      const res = await solveTimetableWithWashi(updatedState);
      expect(res.status).toBe("Infeasible");
      expect(res.conflicts.length).toBeGreaterThan(0);

      const diag = await diagnoseTimetableWithHiGHS(updatedState);
      expect(diag.status).toBe("Unsat");
      expect(diag.conflicts.length).toBeGreaterThan(0);
    }
  }, 30_000);

  it("enforces strict argument fidelity, zero cross-domain side-effects, and honest infeasibility", async () => {
    const baseState = generateTimetableState();
    const snapshotRooms = JSON.stringify(baseState.rooms);
    const snapshotCourses = JSON.stringify(baseState.courses);
    const snapshotProfessors = JSON.stringify(baseState.professors);
    const snapshotConfig = JSON.stringify(baseState.config);

    // 1. Adding custom rules must NEVER mutate rooms, courses, professors, or config
    const ruleOps = [
      convertToolCallToTimetableOperation(
        {
          tool_name: "pin_course_slot",
          args: { course: "C01", days: ["Mon"], periods: [3], room: "R401", isHard: true },
        },
        baseState
      )!,
      convertToolCallToTimetableOperation(
        {
          tool_name: "set_course_room_rule",
          args: { course: "C05", room: "R101", mode: "forbid", isHard: false },
        },
        baseState
      )!,
      convertToolCallToTimetableOperation(
        {
          tool_name: "add_room_closure",
          args: { room: "R202", days: ["Fri"], periods: [4, 5], reason: "機器点検" },
        },
        baseState
      )!,
    ];

    expect(ruleOps[0]).toEqual({
      op: "pin_course_slot",
      courseId: "C01",
      days: ["Mon"],
      periods: [3],
      roomId: "R401",
      isHard: true,
    });
    expect(ruleOps[1]).toEqual({
      op: "set_course_room_rule",
      courseId: "C05",
      roomId: "R101",
      roomType: undefined,
      mode: "forbid",
      isHard: false,
    });

    const { updatedState } = applyTimetableChatOperationsToState(baseState, ruleOps);
    expect(JSON.stringify(updatedState.rooms)).toBe(snapshotRooms);
    expect(JSON.stringify(updatedState.courses)).toBe(snapshotCourses);
    expect(JSON.stringify(updatedState.professors)).toBe(snapshotProfessors);
    expect(JSON.stringify(updatedState.config)).toBe(snapshotConfig);
    // Existing default custom rule is preserved alongside the 3 newly added rules
    expect(updatedState.customRules.length).toBe(baseState.customRules.length + 3);

    // 2. Honest Infeasibility: C01 has 135 students, pinned to R401 (capacity 40) -> Solver must report Infeasible rather than mutating room capacity
    const resInfeasible = await solveTimetableWithWashi(updatedState);
    expect(resInfeasible.status).toBe("Infeasible");
    expect(resInfeasible.conflicts.some((c) => c.name.includes("C01"))).toBe(true);

    // 3. Updating a professor's preference must ONLY mutate that single professor and nothing else
    const profOp = convertToolCallToTimetableOperation(
      {
        tool_name: "set_professor_preference",
        args: { professor: "P03", avoidPeriod1: true, maxSessionsPerDay: 1 },
      },
      baseState
    )!;
    const afterProf = applyTimetableChatOperationsToState(baseState, [profOp]).updatedState;
    expect(JSON.stringify(afterProf.rooms)).toBe(snapshotRooms);
    expect(JSON.stringify(afterProf.courses)).toBe(snapshotCourses);
    expect(JSON.stringify(afterProf.config)).toBe(snapshotConfig);
    expect(afterProf.customRules).toEqual(baseState.customRules);
    for (const p of afterProf.professors) {
      const orig = baseState.professors.find((x) => x.id === p.id)!;
      if (p.id === "P03") {
        expect(p.avoidPeriod1).toBe(true);
        expect(p.maxSessionsPerDay).toBe(1);
        expect(p.unavailableDays).toEqual(orig.unavailableDays);
        expect(p.unavailableSlots).toEqual(orig.unavailableSlots);
      } else {
        expect(p).toEqual(orig);
      }
    }
  }, 30_000);

  it("supports full Japanese, English, and Chinese (ja / en / zh) localization and entity resolution", async () => {
    const state = generateTimetableState();

    // 1. Every course, professor, and room has ja, en, and zh translations
    for (const c of state.courses) {
      expect(COURSE_PROFILE_I18N[c.id]?.ja.title.length).toBeGreaterThan(0);
      expect(COURSE_PROFILE_I18N[c.id]?.en.title.length).toBeGreaterThan(0);
      expect(COURSE_PROFILE_I18N[c.id]?.zh.title.length).toBeGreaterThan(0);
    }
    for (const p of state.professors) {
      expect(PROFESSOR_PROFILE_I18N[p.id]?.ja.name.length).toBeGreaterThan(0);
      expect(PROFESSOR_PROFILE_I18N[p.id]?.en.name.length).toBeGreaterThan(0);
      expect(PROFESSOR_PROFILE_I18N[p.id]?.zh.name.length).toBeGreaterThan(0);
    }
    for (const r of state.rooms) {
      expect(ROOM_PROFILE_I18N[r.id]?.ja.name.length).toBeGreaterThan(0);
      expect(ROOM_PROFILE_I18N[r.id]?.en.name.length).toBeGreaterThan(0);
      expect(ROOM_PROFILE_I18N[r.id]?.zh.name.length).toBeGreaterThan(0);
    }

    // 2. Natural-language entity resolution works in ja, en, and zh
    expect(resolveCourseFromText("Mathematical Optimization", state.courses)?.id).toBe("C15");
    expect(resolveCourseFromText("数学规划与优化", state.courses)?.id).toBe("C15");
    expect(resolveProfessorFromText("Kobayashi", state.professors)?.id).toBe("P09");
    expect(resolveProfessorFromText("铃木", state.professors)?.id).toBe("P02");
    expect(resolveRoomFromText("Hall 101 (Large)", state.rooms)?.id).toBe("R101");
    expect(resolveRoomFromText("301 PC机房A", state.rooms)?.id).toBe("R301");

    expect(
      convertToolCallToTimetableOperation(
        {
          tool_name: "pin_course_slot",
          args: {
            course: "Mathematical Optimization",
            days: ["Tuesday"],
            periods: [2],
            room: "Hall 101 (Large)",
            isHard: true,
          },
        },
        state
      )
    ).toEqual({
      op: "pin_course_slot",
      courseId: "C15",
      days: ["Tue"],
      periods: [2],
      roomId: "R101",
      isHard: true,
    });

    expect(
      convertToolCallToTimetableOperation(
        {
          tool_name: "pin_course_slot",
          args: {
            course: "数学规划与优化",
            days: ["周二"],
            periods: [2],
            room: "101大阶梯教室",
            isHard: true,
          },
        },
        state
      )
    ).toEqual({
      op: "pin_course_slot",
      courseId: "C15",
      days: ["Tue"],
      periods: [2],
      roomId: "R101",
      isHard: true,
    });

    expect(resolveDayToken("Tuesday")).toBe("Tue");
    expect(resolveDayToken("周四")).toBe("Thu");
    expect(resolvePeriodNumbers([5, 3, 4])).toEqual([3, 4, 5]);

    // 3. Rule and conflict formatters localize into ja, en, and zh
    const rule = state.customRules[0];
    expect(rule.kind).toBe("course_precedence");
    expect(formatCustomRuleI18n(rule, state, "en")).toBe(
      'Curriculum Order: Schedule "Prog Lab A (C05)" on the same day or an earlier day than "Prog Lab B (C06)"'
    );
    expect(formatCustomRuleI18n(rule, state, "zh")).toBe(
      "教学顺序约束: 《编程实验A (C05)》必须排在《编程实验B (C06)》之前（或同一天）"
    );
    expect(formatCustomRuleI18n(rule, state, "ja")).toBe(
      "\u30AB\u30EA\u30AD\u30E5\u30E9\u30E0\u9806\u5E8F: \u300C\u30D7\u30ED\u5165\u9580A (C05)\u300D\u3092\u300C\u30D7\u30ED\u5165\u9580B (C06)\u300D\u3068\u540C\u3058\u66DC\u65E5\u307E\u305F\u306F\u3088\u308A\u524D\u306E\u66DC\u65E5\u306B\u958B\u8B1B"
    );

    const { updatedState } = injectTimetableConflictScenario(state, "prof_impossible_day");
    const diag = await diagnoseTimetableWithHiGHS(updatedState);
    expect(diag.conflicts.length).toBeGreaterThan(0);
    for (const lang of ["ja", "en", "zh"] as const) {
      expect(UI_TEXT_I18N[lang].promptChips.length).toBe(8);
      expect(UI_TEXT_I18N[lang].btnApplyConfigSave.length).toBeGreaterThan(0);
      expect(UI_TEXT_I18N[lang].cfgCohortNoOverlapHtml.length).toBeGreaterThan(0);
      const formatted = formatConstraintMetaI18n(diag.conflicts[0], updatedState, lang);
      expect(formatted.label.length).toBeGreaterThan(0);
    }
  });

  it("rejects out-of-contract tool calls instead of silently substituting defaults (no ad-hoc fallbacks)", () => {
    const state = generateTimetableState();
    const convert = (tool_name: string, args: Record<string, unknown>) =>
      convertToolCallToTimetableOperation({ tool_name, args }, state);

    // Periods / days: no fallback to "all" or "first element"
    expect(resolvePeriodNumbers(undefined)).toBeNull();
    expect(resolvePeriodNumbers([])).toBeNull();
    expect(resolvePeriodNumbers(["P2"])).toBeNull();
    expect(resolvePeriodNumbers([2, 9])).toBeNull();
    expect(resolvePeriodNumbers("afternoon")).toBeNull();
    expect(convert("pin_course_slot", { course: "C15", days: ["Tue"], periods: ["P2"] })).toBeNull();
    expect(convert("pin_course_slot", { course: "C15", days: ["Tue"] })).toBeNull();
    expect(convert("pin_course_slot", { course: "C15", days: ["Someday"], periods: [2] })).toBeNull();
    // Multi-day or multi-period pin is accepted and preserves all specified days/periods
    expect(convert("pin_course_slot", { course: "C15", days: ["Tue", "Thu"], periods: [2] })).toEqual({
      op: "pin_course_slot",
      courseId: "C15",
      days: ["Tue", "Thu"],
      periods: [2],
      roomId: undefined,
      isHard: true,
    });
    expect(convert("pin_course_slot", { course: "C12", days: ["Wed"], periods: [3, 4] })).toEqual({
      op: "pin_course_slot",
      courseId: "C12",
      days: ["Wed"],
      periods: [3, 4],
      roomId: undefined,
      isHard: true,
    });
    expect(convert("forbid_course_slot", { course: "C16", periods: [1] })).toBeNull();
    expect(convert("forbid_course_slot", { course: "C16", days: ["Mon"] })).toBeNull();
    expect(convert("set_professor_unavailability", { professor: "P01", days: ["Fri"] })).toBeNull();
    expect(convert("add_room_closure", { room: "R301", periods: [3] })).toBeNull();

    // Unresolvable optional arguments are not silently dropped
    expect(
      convert("pin_course_slot", { course: "C15", days: ["Tue"], periods: [2], room: "Nowhere Hall" })
    ).toBeNull();

    // Enums: no substitute values
    expect(convert("add_course_relation_rule", { course: "C16", secondCourse: "C17" })).toBeNull();
    expect(
      convert("add_course_relation_rule", { course: "C16", relationKind: "course_no_overlap" })
    ).toBeNull();
    expect(convert("inject_conflict_demo", {})).toBeNull();
    expect(convert("inject_conflict_demo", { scenario: "unknown" })).toBeNull();
    expect(convert("set_course_room_rule", { course: "C05", room: "R301" })).toBeNull();
    expect(
      convert("set_config_param", { paramName: "enforceRoomCapacity", paramValueNumber: 0 })
    ).toBeNull();
    expect(
      convert("set_config_param", { paramName: "maxProfessorSessionsPerDay", paramValueBoolean: true })
    ).toBeNull();
    expect(convert("set_config_param", { paramName: "seed", paramValueNumber: 3 })).toBeNull();
    expect(convert("pin_course_slot", { course: "C15", days: ["Tue"], periods: [2], isHard: "yes" })).toBeNull();

    // Entity resolution: exact match only — a longer name must not resolve to a shorter one
    expect(resolveCourseFromText("\u6570\u7406\u6700\u9069\u5316\u30BC\u30DF", state.courses)?.id).toBe("C23");
    expect(resolveCourseFromText("数理最適化", state.courses)?.id).toBe("C15");
    expect(resolveCourseFromText("数理最適", state.courses)).toBeNull();
    expect(resolveRoomFromText("Hall 101", state.rooms)).toBeNull();
    expect(resolveProfessorFromText("小林先生", state.professors)?.id).toBe("P09");

    // Valid calls are applied exactly as given
    expect(
      convert("forbid_course_slot", { course: "C16", days: ["Mon", "Fri"], periods: [1, 5], isHard: false })
    ).toEqual({
      op: "forbid_course_slot",
      courseId: "C16",
      days: ["Mon", "Fri"],
      periods: [1, 5],
      isHard: false,
    });
    expect(
      convert("add_room_closure", { room: "R301", days: ["Thu"], periods: [3, 4, 5] })
    ).toEqual({ op: "add_room_closure", roomId: "R301", days: ["Thu"], periods: [3, 4, 5], reason: undefined });
  });

  it("tags custom-rule conflicts with the exact originating rule id", async () => {
    const { updatedState } = injectTimetableConflictScenario(
      generateTimetableState(),
      "room_double_book"
    );
    const res = await solveTimetableWithWashi(updatedState);
    expect(res.status).toBe("Infeasible");
    const ruleIds = new Set(updatedState.customRules.map((r) => r.id));
    for (const c of res.conflicts) {
      if (c.category === "custom") {
        expect(c.relatedRuleId).toBeDefined();
        expect(ruleIds.has(c.relatedRuleId!)).toBe(true);
      }
    }
  }, 30_000);

  it("handles room-type forbids, collision-free rule IDs, soft professor unavailability, reverse consecutive pairs, and slot-based diff matching", async () => {
    const baseState = generateTimetableState();

    // 1. Multiple custom rules created in the same synchronous call receive unique IDs and pass automatic integrity validation
    const { updatedState: multiRuleState } = applyTimetableChatOperationsToState(baseState, [
      { op: "forbid_course_slot", courseId: "C16", days: ["Mon"], periods: [1], isHard: true },
      { op: "forbid_course_slot", courseId: "C16", days: ["Fri"], periods: [5], isHard: true },
      { op: "set_course_room_rule", courseId: "C15", mode: "forbid", roomType: "seminar_room", isHard: true },
      { op: "set_course_room_rule", courseId: "C15", mode: "forbid", roomType: "pc_lab", isHard: true },
    ]);
    const ruleIds = multiRuleState.customRules.map((r) => r.id);
    expect(new Set(ruleIds).size).toBe(ruleIds.length);
    const builtMulti = buildTimetableWashiModel(multiRuleState);
    expect(() => builtMulti.model.toLpString()).not.toThrow();

    // 2. Room-type forbid (`forbid_room` with `roomType` only) is enforced by the solver
    // C23 (Optimization Seminar, preferredRoomIds: ["R401"] which is seminar_room) is moved out of seminar_room when forbidden
    const { updatedState: forbidTypeState } = applyTimetableChatOperationsToState(baseState, [
      { op: "set_course_room_rule", courseId: "C23", mode: "forbid", roomType: "seminar_room", isHard: true },
    ]);
    const forbidTypeRes = await solveTimetableWithWashi(forbidTypeState);
    expect(forbidTypeRes.status).toBe("Optimal");
    const c23Sessions = forbidTypeRes.timetable!.byCourse["C23"];
    expect(c23Sessions.length).toBe(1);
    const assignedRoom = forbidTypeState.rooms.find((r) => r.id === c23Sessions[0].roomId)!;
    expect(assignedRoom.roomType).not.toBe("seminar_room");

    // 3. Soft professor unavailability (`isHard: false`) adds soft custom rule(s) instead of hard unavailableDays
    const { updatedState: softProfState } = applyTimetableChatOperationsToState(baseState, [
      {
        op: "set_professor_unavailability",
        professorId: "P01",
        days: ["Mon", "Tue", "Wed", "Thu", "Fri"],
        periods: [1, 2, 3, 4, 5],
        exclusiveAvailable: false,
        isHard: false,
      },
    ]);
    const p01After = softProfState.professors.find((p) => p.id === "P01")!;
    const p01Before = baseState.professors.find((p) => p.id === "P01")!;
    expect(p01After.unavailableDays).toEqual(p01Before.unavailableDays);
    expect(p01After.unavailableSlots).toEqual(p01Before.unavailableSlots);
    expect(
      softProfState.customRules.some(
        (r) => r.kind === "forbid_slot" && r.professorId === "P01" && r.isHard === false
      )
    ).toBe(true);
    const softProfRes = await solveTimetableWithWashi(softProfState);
    expect(softProfRes.status).toBe("Optimal");

    // 4. Two-course `course_consecutive` accepts either orientation (Course B at P2 followed by Course A at P3)
    const { updatedState: revConsecState } = applyTimetableChatOperationsToState(baseState, [
      { op: "pin_course_slot", courseId: "C16", days: ["Wed"], periods: [2], isHard: true },
      { op: "pin_course_slot", courseId: "C15", days: ["Wed"], periods: [3], isHard: true },
      {
        op: "add_course_relation_rule",
        kind: "course_consecutive",
        courseId: "C15",
        secondCourseId: "C16",
        isHard: true,
      },
    ]);
    const revConsecRes = await solveTimetableWithWashi(revConsecState);
    expect(revConsecRes.status).toBe("Optimal");
    expect(
      revConsecRes.timetable!.byCourse["C16"].some((s) => s.day === "Wed" && s.period === 2)
    ).toBe(true);
    expect(
      revConsecRes.timetable!.byCourse["C15"].some((s) => s.day === "Wed" && s.period === 3)
    ).toBe(true);

    // 5. `computeTimetableDiff` matches retained sessions by slot rather than list index
    const baseSol = forbidTypeRes.timetable!;
    const c12Prev = baseSol.byCourse["C12"];
    expect(c12Prev.length).toBe(2);
    // Construct two artificial solutions for C12: [Mon P1 R101, Tue P2 R101] -> [Tue P2 R101, Wed P3 R101]
    const prevSol = {
      ...baseSol,
      byCourse: {
        ...baseSol.byCourse,
        C12: [
          { courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" },
          { courseId: "C12", sessionIndex: 1, day: "Tue" as const, period: 2 as const, roomId: "R101" },
        ],
      },
    };
    const nextSol = {
      ...baseSol,
      byCourse: {
        ...baseSol.byCourse,
        C12: [
          { courseId: "C12", sessionIndex: 0, day: "Tue" as const, period: 2 as const, roomId: "R101" },
          { courseId: "C12", sessionIndex: 1, day: "Wed" as const, period: 3 as const, roomId: "R101" },
        ],
      },
    };
    const diff = computeTimetableDiff(baseState, prevSol, nextSol)!;
    const c12Changes = diff.changes.filter((ch) => ch.courseId === "C12");
    expect(c12Changes.length).toBe(1);
    expect(c12Changes[0].prevDay).toBe("Mon");
    expect(c12Changes[0].prevPeriod).toBe(1);
    expect(c12Changes[0].nextDay).toBe("Wed");
    expect(c12Changes[0].nextPeriod).toBe(3);

    // 6. Multi-session `course_precedence` requires every scheduled session of C12 to precede or match C15's day
    const { updatedState: badPrecState } = applyTimetableChatOperationsToState(baseState, [
      { op: "pin_course_slot", courseId: "C12", days: ["Mon", "Fri"], periods: [2], isHard: true },
      { op: "pin_course_slot", courseId: "C15", days: ["Thu"], periods: [2], isHard: true },
      {
        op: "add_course_relation_rule",
        kind: "course_precedence",
        courseId: "C12",
        secondCourseId: "C15",
        isHard: true,
      },
    ]);
    const badPrecRes = await solveTimetableWithWashi(badPrecState);
    expect(badPrecRes.status).toBe("Infeasible");
    expect(badPrecRes.rawConflictNames.some((n) => n.startsWith("custom_prec_"))).toBe(true);

    // 7. `streamConsultationReply` propagates unavailable errors for `en` and emits an explicit unsupported-language notice + summary for `zh`
    const mgr = createTimetableGeminiNanoManager();
    const consumeStream = async (iter: AsyncIterable<string>): Promise<string> => {
      let out = "";
      for await (const chunk of iter) out += chunk;
      return out;
    };
    await expect(
      consumeStream(
        mgr.streamConsultationReply(
          "Optimize",
          ["Pinned C15"],
          baseState,
          forbidTypeRes,
          undefined,
          "en"
        )
      )
    ).rejects.toThrow();

    const prevLmConsult = (globalThis as any).LanguageModel;
    try {
      let capturedEnPrompt = "";
      (globalThis as any).LanguageModel = {
        availability: async () => "available",
        create: async () => ({
          async clone() {
            return {
              async *promptStreaming(prompt: string) {
                capturedEnPrompt = prompt;
                yield "English consultation reply";
              },
              destroy() {},
            };
          },
          destroy() {},
        }),
      };
      const enMgr = createTimetableGeminiNanoManager();
      await enMgr.initialize(undefined, "en");
      const enText = await consumeStream(
        enMgr.streamConsultationReply(
          "Optimize",
          ["Pinned C15"],
          baseState,
          forbidTypeRes,
          undefined,
          "en"
        )
      );
      expect(capturedEnPrompt).toContain("[Solve Result]");
      expect(enText).toBe("English consultation reply");
      enMgr.destroy();
    } finally {
      if (prevLmConsult === undefined) delete (globalThis as any).LanguageModel;
      else (globalThis as any).LanguageModel = prevLmConsult;
    }

    let zhText = "";
    for await (const chunk of mgr.streamConsultationReply(
      "优化",
      ["已固定 C15"],
      baseState,
      forbidTypeRes,
      undefined,
      "zh"
    )) {
      zhText += chunk;
    }
    expect(zhText).toMatch(/不支持|暂不支持/);
    expect(zhText).toContain("【求解结果】");

    // 8. Hard `set_professor_unavailability` is enforced even when `config.enforceProfessorAvailability` is disabled
    const noProfPolicyState = {
      ...baseState,
      config: {
        ...baseState.config,
        enforceProfessorAvailability: false,
        enforceAdjunctDayRestrictions: false,
      },
    };
    const { updatedState: hardProfState, appliedLogs: enLogs } =
      applyTimetableChatOperationsToState(
        noProfPolicyState,
        [
          {
            op: "set_professor_unavailability",
            professorId: "P01",
            days: ["Mon", "Tue", "Wed", "Thu"],
            periods: [1, 2, 3, 4, 5],
            exclusiveAvailable: false,
            isHard: true,
          },
          {
            op: "pin_course_slot",
            courseId: "C15",
            days: ["Mon"],
            periods: [2],
            isHard: true,
          },
        ],
        "en"
      );
    expect(enLogs[0]).toContain("Marked Mon/Tue/Wed/Thu (All Day) as unavailable (NG)");
    expect(enLogs[1]).toContain('Pin "Mathematical Optimization (C15)" to Mon P2');
    const hardProfRes = await solveTimetableWithWashi(hardProfState);
    expect(hardProfRes.status).toBe("Infeasible");

    // Disabling or removing the custom unavailability rule restores feasibility without stale profile mutations
    const clearedProfState = {
      ...hardProfState,
      customRules: hardProfState.customRules.filter((r) => r.professorId !== "P01"),
    };
    const clearedProfRes = await solveTimetableWithWashi(clearedProfState);
    expect(clearedProfRes.status).toBe("Optimal");

    const { appliedLogs: zhLogs } = applyTimetableChatOperationsToState(
      baseState,
      [{ op: "pin_course_slot", courseId: "C15", days: ["Tue"], periods: [2], isHard: true }],
      "zh"
    );
    expect(zhLogs[0]).toContain("将《数学规划与优化 (C15)》固定在 周二第2节");
  }, 30_000);

  it("supports Chrome 148+ LanguageModel API with supported languages only ([de, en, es, fr, ja]) and requires output language", async () => {
    const prevLM = (globalThis as any).LanguageModel;
    const CHROME_SUPPORTED_LANGUAGES = ["de", "en", "es", "fr", "ja"];

    try {
      const receivedAvailOpts: any[] = [];
      const receivedCreateOpts: any[] = [];
      (globalThis as any).LanguageModel = {
        async availability(opts?: any) {
          receivedAvailOpts.push(opts);
          if (!opts?.expectedOutputs || opts.expectedOutputs.length === 0) {
            throw new Error(
              "No output language was specified in a LanguageModel API request. An output language should be specified to ensure optimal output quality and properly attest to output safety. Please specify a supported output language code: [de, en, es, fr, ja]"
            );
          }
          for (const item of [...(opts.expectedInputs ?? []), ...opts.expectedOutputs]) {
            for (const lang of item.languages ?? []) {
              if (!CHROME_SUPPORTED_LANGUAGES.includes(lang)) {
                throw new Error(
                  `Unsupported LanguageModel API languages were specified (${lang}), and the request was aborted. API calls must only specify supported languages: [de, en, es, fr, ja]`
                );
              }
            }
          }
          return "available";
        },
        async create(opts?: any) {
          if (!opts?.expectedOutputs || opts.expectedOutputs.length === 0) {
            throw new Error(
              "No output language was specified in a LanguageModel API request. An output language should be specified to ensure optimal output quality and properly attest to output safety. Please specify a supported output language code: [de, en, es, fr, ja]"
            );
          }
          for (const item of [...(opts.expectedInputs ?? []), ...opts.expectedOutputs]) {
            for (const lang of item.languages ?? []) {
              if (!CHROME_SUPPORTED_LANGUAGES.includes(lang)) {
                throw new Error(
                  `Unsupported LanguageModel API languages were specified (${lang}), and the request was aborted. API calls must only specify supported languages: [de, en, es, fr, ja]`
                );
              }
            }
          }
          receivedCreateOpts.push(opts);
          return {
            async clone() {
              return this;
            },
            async prompt() {
              return "{}";
            },
            destroy() {},
          };
        },
      };

      // 1. Japanese initialization
      const mgrJa = createTimetableGeminiNanoManager();
      const stJa = await mgrJa.initialize(undefined, "ja");
      expect(stJa).toBe("available");
      expect(receivedCreateOpts.length).toBe(2);
      // Extractor declares Japanese in expectedOutputs to attest replyJa/schema outputs
      expect(receivedCreateOpts[0].expectedOutputs).toEqual([{ type: "text", languages: ["ja", "en"] }]);
      expect(receivedCreateOpts[0].expectedInputs).toEqual([{ type: "text", languages: ["en", "ja"] }]);
      // Consultation session targets Japanese
      expect(receivedCreateOpts[1].expectedOutputs).toEqual([{ type: "text", languages: ["ja"] }]);

      // Language switch: re-initializing with English recreates consult session with English outputs
      const stSwitched = await mgrJa.initialize(undefined, "en");
      expect(stSwitched).toBe("available");
      expect(receivedCreateOpts.length).toBe(3);
      expect(receivedCreateOpts[2].expectedOutputs).toEqual([{ type: "text", languages: ["en"] }]);
      mgrJa.destroy();

      // Retains existing sessions until replacement creation succeeds, but rejects stale sessions for wrong language
      let shouldFailCreate = false;
      let sessionDestroyCount = 0;
      let promptCallCount = 0;
      const mgrRetain = createTimetableGeminiNanoManager();
      const origCreate = (globalThis as any).LanguageModel.create;
      (globalThis as any).LanguageModel.create = async (opts: any) => {
        if (shouldFailCreate) {
          throw new Error("Simulated creation failure during language switch");
        }
        const s = await origCreate(opts);
        const origDestroy = s.destroy;
        const origPrompt = s.prompt;
        s.destroy = () => {
          sessionDestroyCount += 1;
          origDestroy?.call(s);
        };
        s.prompt = async (...args: any[]) => {
          promptCallCount += 1;
          return origPrompt ? origPrompt.apply(s, args) : "{}";
        };
        return s;
      };

      await mgrRetain.initialize(undefined, "ja");
      expect(sessionDestroyCount).toBe(0);

      // Simulate failure on language switch to English
      shouldFailCreate = true;
      const failStatus = await mgrRetain.initialize(undefined, "en");
      expect(failStatus).toBe("unavailable");
      // Old sessions must not be destroyed when creation of replacement rejects
      expect(sessionDestroyCount).toBe(0);

      // Operations in the failed language ("en") must reject or bypass without calling the stale Japanese session
      const sampleState = generateTimetableState();
      await expect(
        mgrRetain.extractPlan("Fix course C01", sampleState, undefined, undefined, "en")
      ).rejects.toThrow();
      expect(promptCallCount).toBe(0);

      // Consultation in the failed language must reject honestly without prompting the stale session
      await expect(
        (async () => {
          for await (const _chunk of mgrRetain.streamConsultationReply(
            "Fix course C01",
            [],
            sampleState,
            null,
            undefined,
            "en"
          )) {
            // drain
          }
        })()
      ).rejects.toThrow();
      expect(promptCallCount).toBe(0);

      (globalThis as any).LanguageModel.create = origCreate;
      mgrRetain.destroy();
      expect(sessionDestroyCount).toBe(2);

      // 2. English initialization
      receivedAvailOpts.length = 0;
      receivedCreateOpts.length = 0;
      const mgrEn = createTimetableGeminiNanoManager();
      const stEn = await mgrEn.initialize(undefined, "en");
      expect(stEn).toBe("available");
      expect(receivedCreateOpts.length).toBe(2);
      expect(receivedCreateOpts[0].expectedOutputs).toEqual([{ type: "text", languages: ["ja", "en"] }]);
      expect(receivedCreateOpts[1].expectedOutputs).toEqual([{ type: "text", languages: ["en"] }]);
      mgrEn.destroy();

      // 3. Languages unsupported by Chrome (e.g. "zh") are honestly reported as unavailable without fake options
      receivedCreateOpts.length = 0;
      const availZh = await checkGeminiNanoAvailability("zh");
      expect(availZh).toBe("unavailable");
      const mgrZh = createTimetableGeminiNanoManager();
      const stZh = await mgrZh.initialize(undefined, "zh");
      expect(stZh).toBe("unavailable");
      expect(receivedCreateOpts.length).toBe(0);
      mgrZh.destroy();

      // 4. Serializes overlapping language-model initialization cleanly
      receivedCreateOpts.length = 0;
      const mgrRace = createTimetableGeminiNanoManager();
      const [raceSt1, raceSt2] = await Promise.all([
        mgrRace.initialize(undefined, "ja"),
        mgrRace.initialize(undefined, "en"),
      ]);
      expect(raceSt2).toBe("available");
      // The final active sessions should be English ("en")
      expect(receivedCreateOpts[receivedCreateOpts.length - 1].expectedOutputs).toEqual([
        { type: "text", languages: ["en"] },
      ]);
      mgrRace.destroy();

      // 5. Does not fall through to optionless availability() when language-specific availability is unavailable
      let optionlessAvailCalled = false;
      const prevAvail = (globalThis as any).LanguageModel.availability;
      (globalThis as any).LanguageModel.availability = async (opts?: any) => {
        if (!opts) {
          optionlessAvailCalled = true;
          return "available";
        }
        return "unavailable";
      };
      const unavailEn = await checkGeminiNanoAvailability("en");
      expect(unavailEn).toBe("unavailable");
      expect(optionlessAvailCalled).toBe(false);
      (globalThis as any).LanguageModel.availability = prevAvail;
    } finally {
      (globalThis as any).LanguageModel = prevLM;
    }
  });

  it("detects default timetable language from browser settings without defaulting to ja", () => {
    // 1. Japanese browser settings -> "ja"
    expect(detectBrowserTimetableLang({ language: "ja-JP" })).toBe("ja");
    expect(detectBrowserTimetableLang({ languages: ["ja", "en-US"] })).toBe("ja");

    // 2. Chinese browser settings -> "zh"
    expect(detectBrowserTimetableLang({ language: "zh-CN" })).toBe("zh");
    expect(detectBrowserTimetableLang({ languages: ["zh-TW", "en"] })).toBe("zh");

    // 3. English or other languages -> defaults to "en", never "ja"
    expect(detectBrowserTimetableLang({ language: "en-US" })).toBe("en");
    expect(detectBrowserTimetableLang({ languages: ["en", "ja"] })).toBe("en");
    expect(detectBrowserTimetableLang({ language: "de-DE" })).toBe("en");
    expect(detectBrowserTimetableLang({ language: "fr-FR" })).toBe("en");
    expect(detectBrowserTimetableLang({ languages: [] })).toBe("en");
    expect(detectBrowserTimetableLang({})).toBe("en");
  });

  it("builds compact catalog prompt and fails cleanly on first truncation, parse error, or invalid intentType without retries", async () => {
    const state = generateTimetableState();
    const compactPrompt = buildCompactStateCatalogPrompt(state);
    expect(compactPrompt).toContain("C01:Intro to Computer Science");
    expect(compactPrompt).not.toContain("enrollment"); // Pruned to save tokens
    expect(compactPrompt).toContain("P01:Kenichi Sato");
    expect(compactPrompt).toContain("R101:101 Large Lecture Hall");

    // Empty state (blank slate) produces clean placeholders
    const blankState = { ...state, courses: [], professors: [], rooms: [] };
    expect(buildCompactStateCatalogPrompt(blankState)).toContain("[Courses] (None)");

    const prevLM = (globalThis as any).LanguageModel;
    try {
      // 1. Prompt rejection (e.g., output limits exceeded) fails on first call without retrying
      let promptCallCount = 0;
      (globalThis as any).LanguageModel = {
        async availability() {
          return "available";
        },
        async create() {
          return {
            async clone() {
              return {
                async prompt() {
                  promptCallCount += 1;
                  throw new Error("The response exceeded output limits and was truncated.");
                },
                destroy() {},
              };
            },
            destroy() {},
          };
        },
      };

      const mgr = createTimetableGeminiNanoManager();
      await mgr.initialize(undefined, "en");
      await expect(
        mgr.extractPlan("Prof Sato unavailable Mon", state, undefined, undefined, "en")
      ).rejects.toThrow(/output limits/i);
      expect(promptCallCount).toBe(1);
      mgr.destroy();

      // 2. Truncated/invalid JSON fails on first attempt without retrying or repairing
      promptCallCount = 0;
      (globalThis as any).LanguageModel = {
        async availability() {
          return "available";
        },
        async create() {
          return {
            async clone() {
              return {
                async prompt() {
                  promptCallCount += 1;
                  return '{"intentType":"modify_and_solve","toolCalls":[';
                },
                destroy() {},
              };
            },
            destroy() {},
          };
        },
      };
      const mgrBadJson = createTimetableGeminiNanoManager();
      await mgrBadJson.initialize(undefined, "en");
      await expect(
        mgrBadJson.extractPlan("Prof Sato unavailable Mon", state, undefined, undefined, "en")
      ).rejects.toThrow();
      expect(promptCallCount).toBe(1);
      mgrBadJson.destroy();

      // 3. Missing or unknown intentType is rejected as a parse error instead of coerced to "unsupported"
      for (const badPayload of [
        JSON.stringify({ toolCalls: [] }),
        JSON.stringify({ intentType: "update", toolCalls: [] }),
      ]) {
        (globalThis as any).LanguageModel = {
          async availability() {
            return "available";
          },
          async create() {
            return {
              async clone() {
                return {
                  async prompt() {
                    return badPayload;
                  },
                  destroy() {},
                };
              },
              destroy() {},
            };
          },
        };
        const mgrBadIntent = createTimetableGeminiNanoManager();
        await mgrBadIntent.initialize(undefined, "en");
        await expect(
          mgrBadIntent.extractPlan("Test request", state, undefined, undefined, "en")
        ).rejects.toThrow(/intentType/i);
        mgrBadIntent.destroy();
      }
    } finally {
      (globalThis as any).LanguageModel = prevLM;
    }
  });

  test("supports multi-step onboarding workflow: blank state -> master data inspection -> solve -> AI refinement", async () => {
    const {
      getAppState,
      getCurrentTimetable,
      handleClearToBlank,
      handleGenerateSample,
      readConfigFromForm,
      triggerSolve,
      updateToolbarButtonsState,
      switchTab,
    } = await import("../examples/web-demo/apps/ai-timetable/main.js");

    // Setup lightweight mock DOM document to drive UI buttons and form synchronization
    const elements = new Map<string, any>();
    const createMockElement = (id = "", initialProps: Record<string, any> = {}) => {
      const listeners: Record<string, ((e?: any) => void)[]> = {};
      return {
        id,
        disabled: false,
        hidden: false,
        value: "",
        checked: false,
        textContent: "",
        title: "",
        className: "",
        innerHTML: "",
        style: {} as Record<string, string>,
        children: [],
        options: [],
        listeners,
        click() {
          listeners["click"]?.forEach((fn) => fn());
        },
        addEventListener(evt: string, fn: (e?: any) => void) {
          listeners[evt] = listeners[evt] || [];
          listeners[evt].push(fn);
        },
        setAttribute: () => {},
        getAttribute: () => null,
        appendChild: () => {},
        append: () => {},
        prepend: () => {},
        remove: () => {},
        replaceChildren: () => {},
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        dataset: {},
        ...initialProps,
      };
    };
    const registerMock = (id: string, initialProps: Record<string, any> = {}) => {
      const el = createMockElement(id, initialProps);
      elements.set(id, el);
      return el;
    };

    const btnSolve = registerMock("btn-solve-washi");
    const btnCheck = registerMock("btn-check-current");
    const btnExport = registerMock("btn-export-csvs");
    const btnClear = registerMock("btn-clear-blank");
    const btnReset = registerMock("btn-reset-clean");
    const tutBanner = registerMock("tutorial-banner");
    registerMock("kpi-status-badge");
    registerMock("kpi-summary-text");
    registerMock("kpi-solve-time");
    registerMock("conflict-alert");
    registerMock("btn-abort-solve");
    registerMock("timetable-empty-state");
    registerMock("btn-tut-step1");
    registerMock("btn-tut-step2");
    registerMock("btn-tut-step3");

    // Form inputs for Step 2
    const cfgCapacity = registerMock("cfg-enforceRoomCapacity", { checked: true });
    const cfgEquipment = registerMock("cfg-enforceRoomEquipment", { checked: true });
    registerMock("cfg-enforceCohortNoOverlap", { checked: true });
    registerMock("cfg-forbidSameCourseSameDay", { checked: true });
    registerMock("cfg-enforceAdjunctDayRestrictions", { checked: true });
    registerMock("cfg-enforceProfessorAvailability", { checked: true });
    registerMock("cfg-enforceMaxConsecutivePeriods", { checked: true });
    registerMock("cfg-maxProfessorConsecutivePeriods", { value: "2" });
    const cfgSessionsPerDay = registerMock("cfg-maxProfessorSessionsPerDay", { value: "3" });
    registerMock("cfg-maxCohortCompulsoryPerDay", { value: "4" });
    registerMock("cfg-weightCohortIdleGaps", { value: "25" });

    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = {
      getElementById: (id: string) => {
        if (!elements.has(id)) {
          registerMock(id);
        }
        return elements.get(id);
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag: string) => createMockElement(`tag_${tag}`),
      createTextNode: (text: string) => createMockElement("text", { textContent: text }),
    };

    try {
      // 1. Initial blank slate: start fresh via UI handler
      handleClearToBlank(true);
      const blank = getAppState();
      expect(blank.courses).toHaveLength(0);
      expect(blank.professors).toHaveLength(0);
      expect(blank.rooms).toHaveLength(0);
      expect(getCurrentTimetable()).toBeNull();

      // Master data catalog on blank state: red prominent button and empty counts
      const catGenBtn = elements.get("btn-cat-generate-sample");
      expect(catGenBtn.className).toBe("btn-solve-primary");
      expect(catGenBtn.textContent).toContain("Sample Data");
      expect(elements.get("btn-cat-clear-blank").hidden).toBe(true);
      expect(elements.get("tutorial-banner").hidden).toBe(false);
      expect(elements.get("cat-prof-title").textContent).toContain("0");

      updateToolbarButtonsState();
      expect(btnSolve.disabled).toBe(true);
      expect(btnCheck.disabled).toBe(true);
      expect(btnClear.disabled).toBe(true);

      // 2. Step 1: Loading sample data via handler populates master data WITHOUT auto-solving
      handleGenerateSample(false);
      const loaded = getAppState();
      expect(loaded.professors).toHaveLength(10);
      expect(loaded.rooms).toHaveLength(7);
      expect(loaded.courses).toHaveLength(30);
      const totalSessions = loaded.courses.reduce((sum, c) => sum + c.sessionsPerWeek, 0);
      expect(totalSessions).toBe(36);

      // Catalog view updates after sample generation: normal outline button, clear button shown, 10 professors
      expect(catGenBtn.className).toBe("btn-toolbar-outline");
      expect(catGenBtn.textContent).toContain("Regenerate");
      expect(elements.get("btn-cat-clear-blank").hidden).toBe(false);
      expect(elements.get("tutorial-banner").hidden).toBe(false);
      expect(elements.get("cat-prof-title").textContent).toContain("10");

      // Verify that sample generation does NOT auto-solve: timetable must remain unscheduled (null)
      expect(getCurrentTimetable()).toBeNull();

      // Verify switchTab correctly activates the "catalog" tab and hides other panels
      switchTab("catalog");
      expect(elements.get("tab-panel-catalog").hidden).toBe(false);
      expect(elements.get("tab-panel-timetable").hidden).toBe(true);
      expect(elements.get("tab-panel-constraints").hidden).toBe(true);

      updateToolbarButtonsState();
      expect(btnSolve.disabled).toBe(false);
      expect(btnCheck.disabled).toBe(false);

      // 3. Step 2: Modifying configuration inputs and verifying readConfigFromForm() synchronization
      cfgEquipment.checked = false;
      cfgSessionsPerDay.value = "2";
      readConfigFromForm();
      expect(getAppState().config.enforceRoomEquipment).toBe(false);
      expect(getAppState().config.maxProfessorSessionsPerDay).toBe(2);

      // Restore setting for optimal solve
      cfgEquipment.checked = true;
      readConfigFromForm();
      expect(getAppState().config.enforceRoomEquipment).toBe(true);

      // 4. Multi-language UI text integrity for catalog management and step progression
      for (const lang of ["ja", "en", "zh"] as const) {
        const ui = UI_TEXT_I18N[lang];
        expect(ui.catEmptyTitle.length).toBeGreaterThan(0);
        expect(ui.catEmptyDesc.length).toBeGreaterThan(0);
        expect(ui.catEmptyGenMain.length).toBeGreaterThan(0);
        expect(ui.catEmptyGenSub.length).toBeGreaterThan(0);
        expect(ui.catEmptyImportMain.length).toBeGreaterThan(0);
        expect(ui.catEmptyImportSub.length).toBeGreaterThan(0);
        expect(ui.catEmptySamplesBtn.length).toBeGreaterThan(0);
        expect(ui.step1Badge).toBe("STEP 1");
        expect(ui.step2Badge).toBe("STEP 2");
        expect(ui.step3Badge).toBe("STEP 3");
        expect(ui.catMgmtTitle.length).toBeGreaterThan(0);
        expect(ui.catMgmtDesc.length).toBeGreaterThan(0);
        expect(ui.btnCatGenerate.length).toBeGreaterThan(0);
        expect(ui.btnCatImportCsv.length).toBeGreaterThan(0);
        expect(ui.chatWelcomeMarkdown.length).toBeGreaterThan(0);
      }
      expect(UI_TEXT_I18N.ja.chatWelcomeMarkdown).not.toContain("\u6642\u9593\u5272\u3092\u521D\u671F\u7DE8\u6210\u3057\u307E\u3059");
      expect(UI_TEXT_I18N.ja.chatWelcomeMarkdown).toContain("\u6642\u9593\u5272\u30DC\u30FC\u30C9");

      // 5. Step 3: Triggering solve transitions state from unscheduled (null) to scheduled (Optimal)
      const outcome = await triggerSolve();
      expect(outcome).not.toBeNull();
      expect(outcome?.status).toBe("Optimal");
      expect(getCurrentTimetable()).not.toBeNull();
      expect(getCurrentTimetable()?.sessions).toHaveLength(36);
      expect(outcome?.conflicts).toHaveLength(0);

      // 6. Confirmation safety: click events and non-boolean arguments must NOT bypass confirm dialog
      let confirmResult = false;
      let confirmCallCount = 0;
      (globalThis as any).confirm = (_msg: string) => {
        confirmCallCount++;
        return confirmResult;
      };

      // Verify state currently has courses loaded
      expect(getAppState().courses.length).toBeGreaterThan(0);

      // When called with MouseEvent-like object (as passed by addEventListener directly), confirm must be prompted
      handleClearToBlank({ type: "click" } as any);
      expect(confirmCallCount).toBe(1);
      expect(getAppState().courses.length).toBeGreaterThan(0); // not cleared because confirm returned false

      // When called without arguments, confirm must also be prompted
      handleClearToBlank();
      expect(confirmCallCount).toBe(2);
      expect(getAppState().courses.length).toBeGreaterThan(0);

      // When confirm returns true, clear proceeds
      confirmResult = true;
      handleClearToBlank();
      expect(confirmCallCount).toBe(3);
      expect(getAppState().courses).toHaveLength(0);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      delete (globalThis as any).confirm;
    }
  });

  test("supports drag-and-drop pinning and re-optimization across timetable slots", async () => {
    const {
      getAppState,
      getCurrentTimetable,
      handleGenerateSample,
      applyDropMove,
      triggerSolve,
    } = await import("../examples/web-demo/apps/ai-timetable/main.js");

    const elements = new Map<string, any>();
    const createMockElement = (id = "", initialProps: Record<string, any> = {}) => {
      const listeners: Record<string, ((e?: any) => void)[]> = {};
      return {
        id,
        disabled: false,
        hidden: false,
        value: "",
        checked: false,
        textContent: "",
        title: "",
        className: "",
        innerHTML: "",
        style: {} as Record<string, string>,
        children: [],
        options: [],
        listeners,
        click() {
          listeners["click"]?.forEach((fn) => fn());
        },
        addEventListener(evt: string, fn: (e?: any) => void) {
          listeners[evt] = listeners[evt] || [];
          listeners[evt].push(fn);
        },
        setAttribute: () => {},
        getAttribute: () => null,
        appendChild: () => {},
        append: () => {},
        prepend: () => {},
        remove: () => {},
        replaceChildren: () => {},
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        dataset: {},
        ...initialProps,
      };
    };
    const registerMock = (id: string, initialProps: Record<string, any> = {}) => {
      const el = createMockElement(id, initialProps);
      elements.set(id, el);
      return el;
    };

    registerMock("kpi-status-badge");
    registerMock("kpi-summary-text");
    registerMock("kpi-solve-time");
    registerMock("conflict-alert");
    registerMock("btn-abort-solve");
    registerMock("chat-messages");
    registerMock("view-cohorts-grid");
    registerMock("view-matrix-wrap");
    registerMock("chk-highlight-diff", { checked: false });
    registerMock("matrix-25-thead");
    registerMock("matrix-25-tbody");
    registerMock("matrix-25-tfoot");

    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = {
      getElementById: (id: string) => {
        if (!elements.has(id)) {
          registerMock(id);
        }
        return elements.get(id);
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag: string) => createMockElement(`tag_${tag}`),
      createTextNode: (text: string) => createMockElement("text", { textContent: text }),
    };

    try {
      // 1. Generate sample and solve initial timetable
      handleGenerateSample(false);
      const initialOutcome = await triggerSolve();
      expect(initialOutcome?.status).toBe("Optimal");
      const tt1 = getCurrentTimetable()!;
      expect(tt1).not.toBeNull();

      // Pick a single-session course (e.g. C01)
      const c01Session = tt1.sessions.find((s) => s.courseId === "C01")!;
      expect(c01Session).toBeDefined();
      const origDay = c01Session.day;
      const origPeriod = c01Session.period;

      // Choose a different target slot
      const targetDay: typeof origDay = origDay === "Mon" ? "Wed" : "Mon";
      const targetPeriod: typeof origPeriod = origPeriod === 1 ? 3 : 1;

      // 2. Perform drag-and-drop move
      await applyDropMove(
        {
          courseId: "C01",
          sessionIndex: c01Session.sessionIndex,
          fromDay: origDay,
          fromPeriod: origPeriod,
          fromRoomId: c01Session.roomId,
          fromProfId: "P07",
          sourceView: "cohorts_4",
        },
        targetDay,
        targetPeriod
      );

      // Verify custom rule was added
      const stateAfterMove1 = getAppState();
      const pinRule1 = stateAfterMove1.customRules.find(
        (r) => r.kind === "pin_slot" && r.courseId === "C01"
      );
      expect(pinRule1).toBeDefined();
      expect(pinRule1?.days).toEqual([targetDay]);
      expect(pinRule1?.periods).toEqual([targetPeriod]);

      // Verify timetable was re-optimized and C01 is at the target slot
      const tt2 = getCurrentTimetable()!;
      expect(tt2).not.toBeNull();
      const movedC01 = tt2.sessions.find((s) => s.courseId === "C01")!;
      expect(movedC01.day).toBe(targetDay);
      expect(movedC01.period).toBe(targetPeriod);

      // 3. Move it again to a third slot: verify old pin is replaced rather than causing double-pin conflicts
      const thirdDay: typeof origDay = "Fri";
      const thirdPeriod: typeof origPeriod = 4;
      await applyDropMove(
        {
          courseId: "C01",
          sessionIndex: movedC01.sessionIndex,
          fromDay: targetDay,
          fromPeriod: targetPeriod,
          fromRoomId: movedC01.roomId,
          fromProfId: "P07",
          sourceView: "cohorts_4",
        },
        thirdDay,
        thirdPeriod
      );

      const stateAfterMove2 = getAppState();
      const c01Pins = stateAfterMove2.customRules.filter(
        (r) => r.kind === "pin_slot" && r.courseId === "C01"
      );
      expect(c01Pins).toHaveLength(1);
      expect(c01Pins[0].days).toEqual([thirdDay]);
      expect(c01Pins[0].periods).toEqual([thirdPeriod]);

      const tt3 = getCurrentTimetable()!;
      const thirdC01 = tt3.sessions.find((s) => s.courseId === "C01")!;
      expect(thirdC01.day).toBe(thirdDay);
      expect(thirdC01.period).toBe(thirdPeriod);

      // 4. Room matrix drag-and-drop: move to specific room R101 (large hall) and slot
      const r101RoomId = "R101";
      await applyDropMove(
        {
          courseId: "C01",
          sessionIndex: thirdC01.sessionIndex,
          fromDay: thirdDay,
          fromPeriod: thirdPeriod,
          fromRoomId: thirdC01.roomId,
          fromProfId: "P07",
          sourceView: "rooms_matrix",
        },
        "Mon",
        2,
        r101RoomId
      );

      const stateAfterMove3 = getAppState();
      const roomPin = stateAfterMove3.customRules.find(
        (r) => r.kind === "pin_slot" && r.courseId === "C01"
      );
      expect(roomPin).toBeDefined();
      expect(roomPin?.roomId).toBe(r101RoomId);
      expect(roomPin?.days).toEqual(["Mon"]);
      expect(roomPin?.periods).toEqual([2]);

      const tt4 = getCurrentTimetable()!;
      const r101C01 = tt4.sessions.find((s) => s.courseId === "C01")!;
      expect(r101C01.day).toBe("Mon");
      expect(r101C01.period).toBe(2);
      expect(r101C01.roomId).toBe(r101RoomId);

      // 5. Multi-session course: move 1 session of C02 (sessionsPerWeek = 2) without removing the other
      const c02Sessions = tt4.sessions.filter((s) => s.courseId === "C02");
      expect(c02Sessions).toHaveLength(2);
      const sessionToMove = c02Sessions[0];
      const otherSession = c02Sessions[1];

      // Pick target day not colliding with otherSession's day
      const targetDaysAvailable = (["Tue", "Wed", "Thu", "Fri"] as const).filter(
        (d) => d !== otherSession.day && d !== sessionToMove.day
      );
      const c02TargetDay = targetDaysAvailable[0];

      await applyDropMove(
        {
          courseId: "C02",
          sessionIndex: sessionToMove.sessionIndex,
          fromDay: sessionToMove.day,
          fromPeriod: sessionToMove.period,
          fromRoomId: sessionToMove.roomId,
          fromProfId: "P01",
          sourceView: "cohorts_4",
        },
        c02TargetDay,
        3
      );

      const tt5 = getCurrentTimetable()!;
      const c02SessionsAfter = tt5.sessions.filter((s) => s.courseId === "C02");
      expect(c02SessionsAfter).toHaveLength(2);
      const hasSessionOnTargetDay = c02SessionsAfter.some(
        (s) => s.day === c02TargetDay && s.period === 3
      );
      expect(hasSessionOnTargetDay).toBe(true);

      // 6. When enforceProfessorAvailability is disabled, professor unavailable slots are not blocked
      const stateForRelaxedAvail = getAppState();
      stateForRelaxedAvail.config.enforceProfessorAvailability = false;

      // P01 has Wed P5 as unavailable slot in master profile
      const p01Session = tt5.sessions.find((s) => s.courseId === "C02" && s.day === c02TargetDay)!;
      await applyDropMove(
        {
          courseId: "C02",
          sessionIndex: p01Session.sessionIndex,
          fromDay: p01Session.day,
          fromPeriod: p01Session.period,
          fromRoomId: p01Session.roomId,
          fromProfId: "P01",
          sourceView: "professors_matrix",
        },
        "Wed",
        5
      );

      const tt6 = getCurrentTimetable()!;
      const c02AtWedP5 = tt6.sessions.find((s) => s.courseId === "C02" && s.day === "Wed" && s.period === 5);
      expect(c02AtWedP5).toBeDefined();

      // 7. Composite multi-day pin rule decomposition & unpinning
      // Create a composite rule pinning C02 to both Tue and Thu at period 2
      const compositeRuleId = "composite_pin_c02_tue_thu";
      getAppState().customRules = getAppState().customRules.filter((r) => r.courseId !== "C02");
      getAppState().customRules.push({
        id: compositeRuleId,
        kind: "pin_slot",
        enabled: true,
        isHard: true,
        courseId: "C02",
        days: ["Tue", "Thu"],
        periods: [2],
        description: "Composite pin C02 on Tue/Thu P2",
      });

      // Move the Tuesday session of C02 to Fri P2
      await applyDropMove(
        {
          courseId: "C02",
          sessionIndex: 0,
          fromDay: "Tue",
          fromPeriod: 2,
          fromRoomId: "R101",
          fromProfId: "P01",
          sourceView: "cohorts_4",
        },
        "Fri",
        2
      );

      const rulesAfterCompositeMove = getAppState().customRules.filter((r) => r.courseId === "C02");
      // The composite rule should now have only ["Thu"] remaining
      const retainedCompositeRule = rulesAfterCompositeMove.find((r) => r.id === compositeRuleId);
      expect(retainedCompositeRule).toBeDefined();
      expect(retainedCompositeRule?.days).toEqual(["Thu"]);
      expect(retainedCompositeRule?.periods).toEqual([2]);

      // A new pin rule should exist for Fri P2
      const newFriPinRule = rulesAfterCompositeMove.find(
        (r) => r.days?.includes("Fri") && r.periods?.includes(2)
      );
      expect(newFriPinRule).toBeDefined();

      // 8. Prevent duplicate pin rule accumulation when dropping on the same target slot
      const initialFriRulesCount = rulesAfterCompositeMove.filter(
        (r) => r.days?.includes("Fri") && r.periods?.includes(2)
      ).length;
      expect(initialFriRulesCount).toBe(1);

      // Trigger another drop to Fri P2 from Thu P2 (with different room or re-application)
      await applyDropMove(
        {
          courseId: "C02",
          sessionIndex: 0,
          fromDay: "Thu",
          fromPeriod: 2,
          fromRoomId: "R101",
          fromProfId: "P01",
          sourceView: "cohorts_4",
        },
        "Fri",
        2
      );
      const friRulesAfterReapply = getAppState().customRules.filter(
        (r) => r.courseId === "C02" && r.days?.includes("Fri") && r.periods?.includes(2)
      );
      expect(friRulesAfterReapply).toHaveLength(1);

      // 9. Infeasible DnD Move: Attempt to move adjunct professor's course to an unavailable day
      // P09 (Takumi Kobayashi, Adjunct) is unavailable on Mon, Wed, Fri.
      getAppState().config.enforceAdjunctDayRestrictions = true;
      const rulesBeforeInfeasibleMove = [...getAppState().customRules];
      const ttBeforeInfeasibleMove = getCurrentTimetable()!;
      const c18Before = ttBeforeInfeasibleMove.sessions.find((s) => s.courseId === "C18")!;

      await applyDropMove(
        {
          courseId: "C18",
          sessionIndex: c18Before.sessionIndex,
          fromDay: c18Before.day,
          fromPeriod: c18Before.period,
          fromRoomId: c18Before.roomId,
          fromProfId: "P09",
          sourceView: "cohorts_4",
        },
        "Mon",
        3
      );

      // Verify timetable was reverted to previous state
      const ttAfterInfeasibleMove = getCurrentTimetable()!;
      const c18After = ttAfterInfeasibleMove.sessions.find((s) => s.courseId === "C18")!;
      expect(c18After.day).toBe(c18Before.day);
      expect(c18After.period).toBe(c18Before.period);

      // Verify the added "pin to Mon P3" rule was removed / rolled back
      const rulesAfterInfeasibleMove = getAppState().customRules;
      const monPinRule = rulesAfterInfeasibleMove.find(
        (r) => r.kind === "pin_slot" && r.courseId === "C18" && r.days?.includes("Mon")
      );
      expect(monPinRule).toBeUndefined();
      expect(rulesAfterInfeasibleMove.length).toBe(rulesBeforeInfeasibleMove.length);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
    }
  }, 30_000);

  test("keeps vacated source slot open and preserves the non-dragged session of multi-session courses during drag-and-drop", async () => {
    const {
      getAppState,
      getCurrentTimetable,
      handleGenerateSample,
      applyDropMove,
      triggerSolve,
    } = await import("../examples/web-demo/apps/ai-timetable/main.js");

    const elements = new Map<string, any>();
    const createMockElement = (id = "", initialProps: Record<string, any> = {}) => {
      const listeners: Record<string, ((e?: any) => void)[]> = {};
      return {
        id,
        disabled: false,
        hidden: false,
        value: "",
        checked: false,
        textContent: "",
        title: "",
        className: "",
        innerHTML: "",
        style: {} as Record<string, string>,
        children: [],
        options: [],
        listeners,
        click() {
          listeners["click"]?.forEach((fn) => fn());
        },
        addEventListener(evt: string, fn: (e?: any) => void) {
          listeners[evt] = listeners[evt] || [];
          listeners[evt].push(fn);
        },
        setAttribute: () => {},
        getAttribute: () => null,
        appendChild: () => {},
        append: () => {},
        prepend: () => {},
        remove: () => {},
        replaceChildren: () => {},
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        dataset: {},
        ...initialProps,
      };
    };
    const registerMock = (id: string, initialProps: Record<string, any> = {}) => {
      const el = createMockElement(id, initialProps);
      elements.set(id, el);
      return el;
    };

    registerMock("kpi-status-badge");
    registerMock("kpi-summary-text");
    registerMock("kpi-solve-time");
    registerMock("conflict-alert");
    registerMock("btn-abort-solve");
    registerMock("chat-messages");
    registerMock("view-cohorts-grid");
    registerMock("view-matrix-wrap");
    registerMock("chk-highlight-diff", { checked: false });
    registerMock("matrix-25-thead");
    registerMock("matrix-25-tbody");
    registerMock("matrix-25-tfoot");

    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = {
      getElementById: (id: string) => {
        if (!elements.has(id)) {
          registerMock(id);
        }
        return elements.get(id);
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag: string) => createMockElement(`tag_${tag}`),
      createTextNode: (text: string) => createMockElement("text", { textContent: text }),
    };

    try {
      // 1. Multi-session course (C15 Mathematical Optimization: 2 sessions/week):
      // Moving session 2/2 out of its slot to an earlier empty slot must vacate session 2/2's slot
      // and keep session 1/2 in place (never keeping session 2/2's old slot and moving 1/2 instead).
      handleGenerateSample(false);
      const initRes = await triggerSolve();
      expect(initRes?.status).toBe("Optimal");
      const baseTt = getCurrentTimetable()!;
      const c15Before = baseTt.byCourse["C15"];
      expect(c15Before).toHaveLength(2);
      const firstC15 = c15Before[0];
      const secondC15 = c15Before[1];

      // Move 2/2 (Thu P5) to an open Y3 slot on an earlier day (Tue P3)
      await applyDropMove(
        {
          courseId: "C15",
          sessionIndex: secondC15.sessionIndex,
          fromDay: secondC15.day,
          fromPeriod: secondC15.period,
          fromRoomId: secondC15.roomId,
          fromProfId: "P01",
          sourceView: "cohorts_4",
        },
        "Tue",
        3
      );

      const ttAfterC15Move = getCurrentTimetable()!;
      const c15After = ttAfterC15Move.byCourse["C15"];
      expect(c15After).toHaveLength(2);
      // Target slot Tue P3 has C15
      expect(c15After.some((s) => s.day === "Tue" && s.period === 3)).toBe(true);
      // Non-dragged session (1/2) remained at its original slot
      expect(
        c15After.some((s) => s.day === firstC15.day && s.period === firstC15.period)
      ).toBe(true);
      // Vacated source slot (secondC15) is now completely empty for Y3, P01, and C15 itself
      const y3AtVacatedAfterC15 = (ttAfterC15Move.bySlot[`${secondC15.day}_${secondC15.period}`] ?? []).filter(
        (s) => getAppState().courses.find((c) => c.id === s.courseId)?.cohorts.includes("Y3")
      );
      expect(y3AtVacatedAfterC15).toEqual([]);

      // 2. Same-day conflict on multi-session course:
      // Reset and drag C15 (2/2) from Thu P5 onto the same day as 1/2 (Wed P2 while 1/2 is at Wed P4).
      // Because forbidSameCourseSameDay is ON, 1/2 must move off Wed — it must move to another open day
      // rather than sliding into the vacated Thu P5 slot.
      handleGenerateSample(false);
      await triggerSolve();
      const ttSameDayBase = getCurrentTimetable()!;
      const c15SameDayBase = ttSameDayBase.byCourse["C15"];
      const s1 = c15SameDayBase[0];
      const s2 = c15SameDayBase[1];

      await applyDropMove(
        {
          courseId: "C15",
          sessionIndex: s2.sessionIndex,
          fromDay: s2.day,
          fromPeriod: s2.period,
          fromRoomId: s2.roomId,
          fromProfId: "P01",
          sourceView: "cohorts_4",
        },
        s1.day,
        2
      );

      const ttAfterSameDay = getCurrentTimetable()!;
      const c15AfterSameDay = ttAfterSameDay.byCourse["C15"];
      expect(c15AfterSameDay).toHaveLength(2);
      expect(c15AfterSameDay.some((s) => s.day === s1.day && s.period === 2)).toBe(true);
      expect(c15AfterSameDay.some((s) => s.day === s2.day && s.period === s2.period)).toBe(false);

      // 3. Moving onto an occupied slot (C01 Fri P5 -> Mon P4 occupied by C02):
      // Displaced C02 must move to another open Y1 slot rather than swapping into C01's vacated Fri P5.
      handleGenerateSample(false);
      await triggerSolve();
      const ttOccBase = getCurrentTimetable()!;
      const c01Base = ttOccBase.byCourse["C01"][0];
      const c02Base = ttOccBase.byCourse["C02"][0];

      await applyDropMove(
        {
          courseId: "C01",
          sessionIndex: c01Base.sessionIndex,
          fromDay: c01Base.day,
          fromPeriod: c01Base.period,
          fromRoomId: c01Base.roomId,
          fromProfId: "P07",
          sourceView: "cohorts_4",
        },
        c02Base.day,
        c02Base.period
      );

      const ttAfterOccMove = getCurrentTimetable()!;
      const c01After = ttAfterOccMove.byCourse["C01"][0];
      expect(c01After.day).toBe(c02Base.day);
      expect(c01After.period).toBe(c02Base.period);
      // C01's vacated slot should stay open for Y1 since other open Y1 slots exist
      const y1AtVacatedC01 = (ttAfterOccMove.bySlot[`${c01Base.day}_${c01Base.period}`] ?? []).filter(
        (s) => getAppState().courses.find((c) => c.id === s.courseId)?.cohorts.includes("Y1")
      );
      expect(y1AtVacatedC01).toEqual([]);

      // 4. Room-only move in rooms_matrix (same day/period, different room):
      // Vacated room at (day, period) stays open when another room/slot is free, and for multi-session courses the other session stays put.
      handleGenerateSample(false);
      await triggerSolve();
      const ttRoomBase = getCurrentTimetable()!;
      const c15RoomBase = ttRoomBase.byCourse["C15"];
      const rFirst = c15RoomBase[0];
      const rSecond = c15RoomBase[1];
      const altRoom = rSecond.roomId === "R102" ? "R201" : "R102";

      await applyDropMove(
        {
          courseId: "C15",
          sessionIndex: rSecond.sessionIndex,
          fromDay: rSecond.day,
          fromPeriod: rSecond.period,
          fromRoomId: rSecond.roomId,
          fromProfId: "P01",
          sourceView: "rooms_matrix",
        },
        rSecond.day,
        rSecond.period,
        altRoom
      );

      const ttAfterRoomMove = getCurrentTimetable()!;
      const c15AfterRoom = ttAfterRoomMove.byCourse["C15"];
      expect(
        c15AfterRoom.some(
          (s) => s.day === rSecond.day && s.period === rSecond.period && s.roomId === altRoom
        )
      ).toBe(true);
      expect(
        c15AfterRoom.some(
          (s) => s.day === rFirst.day && s.period === rFirst.period && s.roomId === rFirst.roomId
        )
      ).toBe(true);
      expect(ttAfterRoomMove.bySlotAndRoom[`${rSecond.day}_${rSecond.period}_${rSecond.roomId}`]).toBeUndefined();

      // 5. Honest feasibility fallback: if a displaced course has NO other valid slot except the vacated slot
      // (a forced swap), the move must still succeed rather than reporting Infeasible.
      const { solveTimetableWithWashi } = await import("../examples/web-demo/apps/ai-timetable/solver.js");
      const { generateTimetableState } = await import("../examples/web-demo/apps/ai-timetable/generator.js");
      const tightState = generateTimetableState();
      tightState.rooms = tightState.rooms.slice(0, 1); // Only R101
      tightState.courses = [
        { ...tightState.courses[0], id: "C01", cohorts: ["Y1"], professorId: "P07", enrollment: 50, sessionsPerWeek: 1, requiredEquipment: [] },
        { ...tightState.courses[2], id: "C03", cohorts: ["Y1"], professorId: "P06", enrollment: 50, sessionsPerWeek: 1, requiredEquipment: [] },
      ];
      for (const d of ["Mon", "Wed", "Thu", "Fri"] as const) {
        for (const cId of ["C01", "C03"]) {
          tightState.customRules.push({
            id: `forbid_${cId}_${d}`,
            kind: "forbid_slot",
            enabled: true,
            isHard: true,
            courseId: cId,
            days: [d],
            periods: [1, 2, 3, 4, 5],
            description: `Forbid ${cId} on ${d}`,
          });
        }
      }
      for (const p of [1, 4, 5] as const) {
        for (const cId of ["C01", "C03"]) {
          tightState.customRules.push({
            id: `forbid_${cId}_Tue_P${p}`,
            kind: "forbid_slot",
            enabled: true,
            isHard: true,
            courseId: cId,
            days: ["Tue"],
            periods: [p],
            description: `Forbid ${cId} on Tue P${p}`,
          });
        }
      }
      tightState.customRules = tightState.customRules.filter((r) => !r.id.startsWith("rule_default_"));

      const tightBase = await solveTimetableWithWashi(tightState);
      expect(tightBase.status).toBe("Optimal");
      const sA = tightBase.timetable!.byCourse["C01"][0];
      const sB = tightBase.timetable!.byCourse["C03"][0];

      const forcedSwapState = {
        ...tightState,
        customRules: [
          ...tightState.customRules,
          {
            id: "pin_c01_to_c03",
            kind: "pin_slot" as const,
            enabled: true,
            isHard: true,
            courseId: "C01",
            days: [sB.day],
            periods: [sB.period],
            description: "Pin C01 to C03 slot",
          },
        ],
      };
      const forcedSwapRes = await solveTimetableWithWashi(forcedSwapState, {
        referenceTimetable: tightBase.timetable,
        movedSession: {
          courseId: "C01",
          fromDay: sA.day,
          fromPeriod: sA.period,
          fromRoomId: sA.roomId,
          toDay: sB.day,
          toPeriod: sB.period,
        },
      });
      expect(forcedSwapRes.status).toBe("Optimal");
      expect(forcedSwapRes.validatedByWashi).toBe(true);
      expect(forcedSwapRes.timetable!.byCourse["C01"][0].day).toBe(sB.day);
      expect(forcedSwapRes.timetable!.byCourse["C01"][0].period).toBe(sB.period);
      expect(forcedSwapRes.timetable!.byCourse["C03"][0].day).toBe(sA.day);
      expect(forcedSwapRes.timetable!.byCourse["C03"][0].period).toBe(sA.period);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
    }
  }, 30_000);

  test("starts with default master data, empty timetable on first view, and solves via triggerSolve (nurse shift demo parity)", async () => {
    const {
      getAppState,
      getCurrentTimetable,
      triggerSolve,
      handleGenerateSample,
    } = await import("../examples/web-demo/apps/ai-timetable/main.js");

    const elements = new Map<string, any>();
    const createMockElement = (id = "", initialProps: Record<string, any> = {}) => {
      const listeners: Record<string, ((e?: any) => void)[]> = {};
      return {
        id,
        disabled: false,
        hidden: false,
        value: "",
        checked: false,
        textContent: "",
        title: "",
        className: "",
        innerHTML: "",
        style: {} as Record<string, string>,
        children: [],
        options: [],
        listeners,
        click() {
          listeners["click"]?.forEach((fn) => fn());
        },
        addEventListener(evt: string, fn: (e?: any) => void) {
          listeners[evt] = listeners[evt] || [];
          listeners[evt].push(fn);
        },
        setAttribute: () => {},
        getAttribute: () => null,
        appendChild: () => {},
        append: () => {},
        prepend: () => {},
        remove: () => {},
        replaceChildren: () => {},
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        dataset: {},
        ...initialProps,
      };
    };

    const registerMock = (id: string, initialProps: Record<string, any> = {}) => {
      const el = createMockElement(id, initialProps);
      elements.set(id, el);
      return el;
    };

    const btnSolve = registerMock("btn-solve-washi");
    registerMock("btn-check-current");
    registerMock("btn-reset-clean");
    registerMock("btn-tut-step1");
    registerMock("btn-tut-step2");
    registerMock("btn-tut-step3");
    registerMock("btn-tut-step4");
    registerMock("kpi-status-badge");
    registerMock("kpi-summary-text");
    registerMock("kpi-solve-time");
    registerMock("conflict-alert");
    registerMock("btn-abort-solve");
    registerMock("chat-messages");
    registerMock("view-cohorts-grid");
    registerMock("view-matrix-wrap");
    registerMock("chk-highlight-diff", { checked: false });
    registerMock("empty-timetable-state", { hidden: true });

    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = {
      getElementById: (id: string) => {
        if (!elements.has(id)) {
          registerMock(id);
        }
        return elements.get(id);
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag: string) => createMockElement(`tag_${tag}`),
      createTextNode: (text: string) => createMockElement("text", { textContent: text }),
    };

    try {
      // Reset to default initial state (generateTimetableState) with null timetable
      handleGenerateSample(false);

      const state = getAppState();
      // 1. Default data is present on first view
      expect(state.professors.length).toBeGreaterThan(0);
      expect(state.rooms.length).toBeGreaterThan(0);
      expect(state.courses.length).toBeGreaterThan(0);

      // 2. Timetable solution is empty (null) on first view
      expect(getCurrentTimetable()).toBeNull();

      // empty-timetable-state welcome banner is hidden because baseline data is loaded
      const emptyEl = elements.get("empty-timetable-state");
      expect(emptyEl.hidden).toBe(true);

      // Solve button text indicates initial scheduling on unscheduled board
      const btnSolveEl = elements.get("btn-solve-washi");
      expect(btnSolveEl.textContent).toMatch(/自動編成|Auto-Schedule|自动编排/);

      // 3. Clicking solve button triggers optimization and generates timetable
      const outcome = await triggerSolve();
      expect(outcome?.status).toBe("Optimal");
      expect(getCurrentTimetable()).not.toBeNull();
      expect(getCurrentTimetable()?.sessions.length).toBeGreaterThan(0);

      // 4. After solve, button text transitions to re-optimization
      expect(btnSolveEl.textContent).toMatch(/再編成|Re-Optimize|重新优化/);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
    }
  }, 30_000);

  it("enforces user-specified weight hierarchy: slot displacement (10) dominates idle gaps (2), and diagnoses diff reasons", async () => {
    const state = generateTimetableState();
    // 1. Verify default weight hierarchy
    expect(state.config.weightAvoidPeriod1).toBe(1);
    expect(state.config.weightAvoidPeriod5).toBe(1);
    expect(state.config.weightRoomFit).toBe(1);
    expect(state.config.weightCohortIdleGaps).toBe(2);
    expect(state.config.weightPerturbationSlot).toBe(10);
    expect(state.config.weightPerturbationRoom).toBe(3);

    // Initial baseline solve
    const baseOutcome = await solveTimetableWithWashi(state);
    expect(baseOutcome.status).toBe("Optimal");
    const baseTt = baseOutcome.timetable!;

    const c07Base = baseTt.byCourse["C07"][0];
    const c21Base = baseTt.byCourse["C21"][0];

    // Pick a single-session course that does not conflict with C07 (Y1), P10, or C21's slot/room
    const unrelatedCourse = state.courses.find((c) => {
      if (c.id === "C07" || c.id === "C21" || c.sessionsPerWeek !== 1) return false;
      if (c.professorId === "P10") return false;
      if (c.cohorts.some((k) => ["Y1", "Y3", "Y4"].includes(k))) return false;
      const sess = baseTt.byCourse[c.id][0];
      return !(sess.day === c21Base.day && sess.period === c21Base.period);
    })!;
    expect(unrelatedCourse).toBeDefined();
    const unrelatedBase = baseTt.byCourse[unrelatedCourse.id][0];

    // C07 and C21 are both taught by adjunct Professor P10
    const c07 = state.courses.find((c) => c.id === "C07")!;
    const c21 = state.courses.find((c) => c.id === "C21")!;
    expect(c07.professorId).toBe("P10");
    expect(c21.professorId).toBe("P10");

    // Pin C07 to the slot currently occupied by C21
    // This creates a hard professor conflict because P10 cannot teach both simultaneously
    const pinRule = {
      id: "rule_pin_c07_to_c21_slot",
      kind: "pin_slot" as const,
      enabled: true,
      isHard: true,
      courseId: "C07",
      days: [c21Base.day],
      periods: [c21Base.period],
      description: `Pin C07 to ${c21Base.day} P${c21Base.period}`,
    };
    const fineTuneState = {
      ...state,
      customRules: [...state.customRules, pinRule],
    };

    const reSolveOutcome = await solveTimetableWithWashi(fineTuneState, {
      referenceTimetable: baseTt,
    });
    expect(reSolveOutcome.status).toBe("Optimal");
    const nextTt = reSolveOutcome.timetable!;
    const diff = reSolveOutcome.diffFromPrevious!;
    expect(diff).toBeDefined();

    // With new weights (slot displacement 10 > idle gap 2), unrelated courses
    // MUST remain rock solid at their previous slot!
    const unrelatedNext = nextTt.byCourse[unrelatedCourse.id][0];
    expect(unrelatedNext.day).toBe(unrelatedBase.day);
    expect(unrelatedNext.period).toBe(unrelatedBase.period);

    // C07 moved to the pinned slot
    const c07Next = nextTt.byCourse["C07"][0];
    expect(c07Next.day).toBe(c21Base.day);
    expect(c07Next.period).toBe(c21Base.period);

    // C21 was forced to move away from its previous slot due to professor conflict with P10
    const c21Next = nextTt.byCourse["C21"][0];
    expect(
      c21Next.day !== c21Base.day || c21Next.period !== c21Base.period
    ).toBe(true);

    // Check diff changes and diagnostic reasons
    const c07Diff = diff.changes.find((ch) => ch.courseId === "C07");
    expect(c07Diff).toBeDefined();
    expect(c07Diff?.reason?.kind).toBe("user_pin");

    const c21Diff = diff.changes.find((ch) => ch.courseId === "C21");
    expect(c21Diff).toBeDefined();
    expect(c21Diff?.reason?.kind).toBe("prof_conflict");
    expect(c21Diff?.reason?.relatedProfessorId).toBe("P10");
    expect(c21Diff?.reason?.relatedCourseId).toBe("C07");

    // Verify formatDiffReasonI18n output in en and ja
    const reasonEn = formatDiffReasonI18n(c21Diff?.reason, fineTuneState, "en");
    expect(reasonEn).toContain("Yuna Kato");
    expect(reasonEn).toContain("Info Ethics");

    const reasonJa = formatDiffReasonI18n(c21Diff?.reason, fineTuneState, "ja");
    expect(reasonJa).toContain("\u52A0\u85E4"); // Kato
    expect(reasonJa).toContain("\u6559\u54E1\u91CD\u8907\u56DE\u907F"); // Faculty conflict avoidance
  }, 30_000);

  it("diagnoses room_only, room_conflict, and cohort_conflict change reasons accurately", () => {
    const mockState = generateTimetableState();
    const prevMock = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" },
        { courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R102" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" }],
        C02: [{ courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R102" }],
      },
    };

    // 1. Room only change
    const nextRoomOnly = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R103" },
        { courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R102" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R103" }],
        C02: [{ courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R102" }],
      },
    };
    const diffRoomOnly = computeTimetableDiff(mockState, prevMock, nextRoomOnly);
    expect(diffRoomOnly?.changes[0].reason?.kind).toBe("room_only");
    expect(diffRoomOnly?.changes[0].reason?.relatedRoomId).toBe("R103");

    // 2. Room conflict
    const prevRoomConflict = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" },
        { courseId: "C03", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R101" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" }],
        C03: [{ courseId: "C03", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R101" }],
      },
    };
    const nextRoomConflict = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R101" },
        { courseId: "C03", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R101" }],
        C03: [{ courseId: "C03", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" }],
      },
    };
    const diffRoomConflict = computeTimetableDiff(mockState, prevRoomConflict, nextRoomConflict);
    const c01Ch = diffRoomConflict?.changes.find((c) => c.courseId === "C01");
    expect(c01Ch?.reason?.kind).toBe("room_conflict");
    expect(c01Ch?.reason?.relatedRoomId).toBe("R101");
    expect(c01Ch?.reason?.relatedCourseId).toBe("C03");

    // 3. Cohort conflict
    const prevCohortConflict = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" },
        { courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R102" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" }],
        C02: [{ courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R102" }],
      },
    };
    const nextCohortConflict = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R101" },
        { courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R102" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R101" }],
        C02: [{ courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R102" }],
      },
    };
    // 3. Cohort conflict (when enforceCohortNoOverlap is enabled)
    const diffCohortConflict = computeTimetableDiff(mockState, prevCohortConflict, nextCohortConflict);
    const c01CohortCh = diffCohortConflict?.changes.find((c) => c.courseId === "C01");
    expect(c01CohortCh?.reason?.kind).toBe("cohort_conflict");
    expect(c01CohortCh?.reason?.relatedCohortId).toBe("Y1");
    expect(c01CohortCh?.reason?.relatedCourseId).toBe("C02");

    // 4. When enforceCohortNoOverlap is disabled, cohort overlap is not a constraint, so reason falls back to rebalance
    const relaxedState = {
      ...mockState,
      config: { ...mockState.config, enforceCohortNoOverlap: false },
    };
    const diffRelaxedCohort = computeTimetableDiff(relaxedState, prevCohortConflict, nextCohortConflict);
    const c01RelaxedCh = diffRelaxedCohort?.changes.find((c) => c.courseId === "C01");
    expect(c01RelaxedCh?.reason?.kind).toBe("rebalance");
  });

  it("diagnoses prof_daily_cap, prof_consec_cap, cohort_daily_cap, and course_rule with localized i18n strings", () => {
    const mockState = generateTimetableState();

    // 1. prof_daily_cap: P04 (max 2/day) already teaches C05 & C30 on Mon in next, so C12 moved off Mon
    const prevProfDaily = {
      sessions: [
        { courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" },
        { courseId: "C30", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R301" },
        { courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 4 as const, roomId: "R302" },
      ],
      byCourse: {
        C05: [{ courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" }],
        C30: [{ courseId: "C30", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R301" }],
        C12: [{ courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 4 as const, roomId: "R302" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const nextProfDaily = {
      sessions: [
        { courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" },
        { courseId: "C30", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R301" },
        { courseId: "C12", sessionIndex: 0, day: "Tue" as const, period: 4 as const, roomId: "R302" },
      ],
      byCourse: {
        C05: [{ courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" }],
        C30: [{ courseId: "C30", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R301" }],
        C12: [{ courseId: "C12", sessionIndex: 0, day: "Tue" as const, period: 4 as const, roomId: "R302" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const diffProfDaily = computeTimetableDiff(mockState, prevProfDaily, nextProfDaily)!;
    const c12DailyCh = diffProfDaily.changes.find((c) => c.courseId === "C12");
    expect(c12DailyCh?.reason?.kind).toBe("prof_daily_cap");
    for (const lang of ["en", "ja", "zh"] as const) {
      expect(formatDiffReasonI18n(c12DailyCh?.reason, mockState, lang).length).toBeGreaterThan(5);
    }

    // 2. prof_consec_cap: maxConsec=2 (P04 has maxSessionsPerDay=5 in this test state), P04 teaches P1 & P2 in next so P3 exceeds 2 consecutive
    const consecState = {
      ...mockState,
      config: { ...mockState.config, maxProfessorSessionsPerDay: 5, maxProfessorConsecutivePeriods: 2 },
      professors: mockState.professors.map((p) => (p.id === "P04" ? { ...p, maxSessionsPerDay: 5 } : p)),
    };
    const prevConsec = {
      sessions: [
        { courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" },
        { courseId: "C30", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R301" },
        { courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R302" },
      ],
      byCourse: {
        C05: [{ courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" }],
        C30: [{ courseId: "C30", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R301" }],
        C12: [{ courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R302" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const nextConsec = {
      sessions: [
        { courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" },
        { courseId: "C30", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R301" },
        { courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 4 as const, roomId: "R302" },
      ],
      byCourse: {
        C05: [{ courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" }],
        C30: [{ courseId: "C30", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R301" }],
        C12: [{ courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 4 as const, roomId: "R302" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const diffConsec = computeTimetableDiff(consecState, prevConsec, nextConsec)!;
    const c12ConsecCh = diffConsec.changes.find((c) => c.courseId === "C12");
    expect(c12ConsecCh?.reason?.kind).toBe("prof_consec_cap");
    for (const lang of ["en", "ja", "zh"] as const) {
      expect(formatDiffReasonI18n(c12ConsecCh?.reason, consecState, lang).length).toBeGreaterThan(5);
    }

    // 3. cohort_daily_cap: Y1 (max 3 compulsory/core per day) already has C01, C02, C03 on Mon in next, so C04 moves from Mon P5 -> Tue P5
    const prevCohortDaily = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" },
        { courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R101" },
        { courseId: "C03", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R102" },
        { courseId: "C04", sessionIndex: 0, day: "Mon" as const, period: 5 as const, roomId: "R102" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" }],
        C02: [{ courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R101" }],
        C03: [{ courseId: "C03", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R102" }],
        C04: [{ courseId: "C04", sessionIndex: 0, day: "Mon" as const, period: 5 as const, roomId: "R102" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const nextCohortDaily = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" },
        { courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R101" },
        { courseId: "C03", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R102" },
        { courseId: "C04", sessionIndex: 0, day: "Tue" as const, period: 5 as const, roomId: "R102" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R101" }],
        C02: [{ courseId: "C02", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R101" }],
        C03: [{ courseId: "C03", sessionIndex: 0, day: "Mon" as const, period: 3 as const, roomId: "R102" }],
        C04: [{ courseId: "C04", sessionIndex: 0, day: "Tue" as const, period: 5 as const, roomId: "R102" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const diffCohortDaily = computeTimetableDiff(mockState, prevCohortDaily, nextCohortDaily)!;
    const c04DailyCh = diffCohortDaily.changes.find((c) => c.courseId === "C04");
    expect(c04DailyCh?.reason?.kind).toBe("cohort_daily_cap");
    for (const lang of ["en", "ja", "zh"] as const) {
      expect(formatDiffReasonI18n(c04DailyCh?.reason, mockState, lang).length).toBeGreaterThan(5);
    }

    // 4. course_rule: C01 <= C05 precedence rule forces C05 off Mon when C01 is on Wed
    const prevRule = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R101" },
        { courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 4 as const, roomId: "R301" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Mon" as const, period: 2 as const, roomId: "R101" }],
        C05: [{ courseId: "C05", sessionIndex: 0, day: "Mon" as const, period: 4 as const, roomId: "R301" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const nextRule = {
      sessions: [
        { courseId: "C01", sessionIndex: 0, day: "Wed" as const, period: 2 as const, roomId: "R101" },
        { courseId: "C05", sessionIndex: 0, day: "Thu" as const, period: 4 as const, roomId: "R301" },
      ],
      byCourse: {
        C01: [{ courseId: "C01", sessionIndex: 0, day: "Wed" as const, period: 2 as const, roomId: "R101" }],
        C05: [{ courseId: "C05", sessionIndex: 0, day: "Thu" as const, period: 4 as const, roomId: "R301" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const diffRule = computeTimetableDiff(mockState, prevRule, nextRule)!;
    const c05RuleCh = diffRule.changes.find((c) => c.courseId === "C05");
    expect(c05RuleCh?.reason?.kind).toBe("course_rule");
    for (const lang of ["en", "ja", "zh"] as const) {
      expect(formatDiffReasonI18n(c05RuleCh?.reason, mockState, lang).length).toBeGreaterThan(5);
    }

    // 5. Same-day override predicate parity: when C12 has an active self course_consecutive or course_same_day rule,
    // forbidSameCourseSameDay is inactive in the MILP model and must NOT produce a self-referencing same-day reason.
    for (const overrideKind of ["course_consecutive", "course_same_day"] as const) {
      const overrideState = {
        ...mockState,
        customRules: [
          ...mockState.customRules,
          {
            id: `override_${overrideKind}_c12`,
            kind: overrideKind,
            enabled: true,
            isHard: true,
            courseId: "C12",
            description: `Allow same-day on C12 (${overrideKind})`,
          },
        ],
      };
      const prevOverride = {
        sessions: [
          { courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" },
          { courseId: "C12", sessionIndex: 1, day: "Mon" as const, period: 4 as const, roomId: "R301" },
        ],
        byCourse: {
          C12: [
            { courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" },
            { courseId: "C12", sessionIndex: 1, day: "Mon" as const, period: 4 as const, roomId: "R301" },
          ],
        },
        bySlot: {},
        bySlotAndRoom: {},
      };
      const nextOverride = {
        sessions: [
          { courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" },
          { courseId: "C12", sessionIndex: 1, day: "Thu" as const, period: 4 as const, roomId: "R301" },
        ],
        byCourse: {
          C12: [
            { courseId: "C12", sessionIndex: 0, day: "Mon" as const, period: 1 as const, roomId: "R301" },
            { courseId: "C12", sessionIndex: 1, day: "Thu" as const, period: 4 as const, roomId: "R301" },
          ],
        },
        bySlot: {},
        bySlotAndRoom: {},
      };
      const diffOverride = computeTimetableDiff(overrideState, prevOverride, nextOverride)!;
      const c12OverrideCh = diffOverride.changes.find((c) => c.courseId === "C12");
      expect(c12OverrideCh?.reason?.kind).toBe("rebalance");
    }

    // 6. Counterfactual check for distinct-course course_consecutive & course_same_day:
    // If another retained pair already satisfies the rule without the moved session, do NOT falsely attribute the rule.
    const prevNonForcedConsec = {
      sessions: [
        { courseId: "C16", sessionIndex: 0, day: "Tue" as const, period: 3 as const, roomId: "R101" },
        { courseId: "C16", sessionIndex: 1, day: "Wed" as const, period: 4 as const, roomId: "R101" },
        { courseId: "C19", sessionIndex: 0, day: "Tue" as const, period: 2 as const, roomId: "R301" },
      ],
      byCourse: {
        C16: [
          { courseId: "C16", sessionIndex: 0, day: "Tue" as const, period: 3 as const, roomId: "R101" },
          { courseId: "C16", sessionIndex: 1, day: "Wed" as const, period: 4 as const, roomId: "R101" },
        ],
        C19: [{ courseId: "C19", sessionIndex: 0, day: "Tue" as const, period: 2 as const, roomId: "R301" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const nextNonForcedConsec = {
      sessions: [
        { courseId: "C16", sessionIndex: 0, day: "Tue" as const, period: 3 as const, roomId: "R101" },
        { courseId: "C16", sessionIndex: 1, day: "Tue" as const, period: 1 as const, roomId: "R101" },
        { courseId: "C19", sessionIndex: 0, day: "Tue" as const, period: 2 as const, roomId: "R301" },
      ],
      byCourse: {
        C16: [
          { courseId: "C16", sessionIndex: 0, day: "Tue" as const, period: 3 as const, roomId: "R101" },
          { courseId: "C16", sessionIndex: 1, day: "Tue" as const, period: 1 as const, roomId: "R101" },
        ],
        C19: [{ courseId: "C19", sessionIndex: 0, day: "Tue" as const, period: 2 as const, roomId: "R301" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const diffNonForcedConsec = computeTimetableDiff(mockState, prevNonForcedConsec, nextNonForcedConsec)!;
    const c16NonForced = diffNonForcedConsec.changes.find((c) => c.courseId === "C16");
    expect(c16NonForced?.reason?.kind).toBe("rebalance");

    // Same non-forced check for distinct-course course_same_day
    const sameDayRuleState = {
      ...mockState,
      customRules: [
        ...mockState.customRules.filter((r) => r.kind !== "course_consecutive"),
        {
          id: "same_day_c16_c19",
          kind: "course_same_day" as const,
          enabled: true,
          isHard: true,
          courseId: "C16",
          secondCourseId: "C19",
          description: "Same day C16 & C19",
        },
      ],
    };
    const diffNonForcedSameDay = computeTimetableDiff(
      sameDayRuleState,
      prevNonForcedConsec,
      nextNonForcedConsec
    )!;
    expect(diffNonForcedSameDay.changes.find((c) => c.courseId === "C16")?.reason?.kind).toBe("rebalance");

    // When no retained pair exists and restoring C19 breaks course_consecutive / course_same_day, blame rule accurately
    const prevForcedRelation = {
      sessions: [
        { courseId: "C16", sessionIndex: 0, day: "Thu" as const, period: 3 as const, roomId: "R101" },
        { courseId: "C16", sessionIndex: 1, day: "Fri" as const, period: 2 as const, roomId: "R101" },
        { courseId: "C19", sessionIndex: 0, day: "Tue" as const, period: 2 as const, roomId: "R301" },
      ],
      byCourse: {
        C16: [
          { courseId: "C16", sessionIndex: 0, day: "Thu" as const, period: 3 as const, roomId: "R101" },
          { courseId: "C16", sessionIndex: 1, day: "Fri" as const, period: 2 as const, roomId: "R101" },
        ],
        C19: [{ courseId: "C19", sessionIndex: 0, day: "Tue" as const, period: 2 as const, roomId: "R301" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const nextForcedRelation = {
      sessions: [
        { courseId: "C16", sessionIndex: 0, day: "Thu" as const, period: 3 as const, roomId: "R101" },
        { courseId: "C16", sessionIndex: 1, day: "Fri" as const, period: 2 as const, roomId: "R101" },
        { courseId: "C19", sessionIndex: 0, day: "Thu" as const, period: 4 as const, roomId: "R301" },
      ],
      byCourse: {
        C16: [
          { courseId: "C16", sessionIndex: 0, day: "Thu" as const, period: 3 as const, roomId: "R101" },
          { courseId: "C16", sessionIndex: 1, day: "Fri" as const, period: 2 as const, roomId: "R101" },
        ],
        C19: [{ courseId: "C19", sessionIndex: 0, day: "Thu" as const, period: 4 as const, roomId: "R301" }],
      },
      bySlot: {},
      bySlotAndRoom: {},
    };
    const diffForcedConsec = computeTimetableDiff(mockState, prevForcedRelation, nextForcedRelation)!;
    expect(diffForcedConsec.changes.find((c) => c.courseId === "C19")?.reason).toEqual({
      kind: "course_rule",
      relatedRuleId: "rule_default_3",
      relatedCourseId: "C16",
      day: "Thu",
    });
    const diffForcedSameDay = computeTimetableDiff(
      sameDayRuleState,
      prevForcedRelation,
      nextForcedRelation
    )!;
    expect(diffForcedSameDay.changes.find((c) => c.courseId === "C19")?.reason).toEqual({
      kind: "course_rule",
      relatedRuleId: "same_day_c16_c19",
      relatedCourseId: "C16",
      day: "Thu",
    });
  });

  it("triggers multi-step domino cascades on contested moves with causal ordering and specific conflict reasons", async () => {
    const state = generateTimetableState();
    const baseOutcome = await solveTimetableWithWashi(state);
    expect(baseOutcome.status).toBe("Optimal");
    const baseTt = baseOutcome.timetable!;

    // (a) Pin a large-hall R101-only course (C01: 135 students) onto a slot occupied in R101 by another cohort's large lecture (>= 125 students)
    const c01Curr = baseTt.byCourse["C01"][0];
    const contestedLargeTarget = baseTt.sessions.find((s) => {
      if (s.courseId === "C01" || s.roomId !== "R101") return false;
      if (s.day === c01Curr.day && s.period === c01Curr.period) return false;
      const c = state.courses.find((x) => x.id === s.courseId)!;
      const p07 = state.professors.find((p) => p.id === "P07")!;
      if (p07.unavailableDays.includes(s.day)) return false;
      if (p07.unavailableSlots.some((u) => u.day === s.day && u.period === s.period)) return false;
      // Avoid forcing C01 -> Fri if C05/C06 can't also move there in this specific test, though (b) tests Fri explicitly
      return !c.cohorts.includes("Y1") && c.enrollment >= 125 && s.day !== "Fri";
    });
    expect(contestedLargeTarget).toBeDefined();

    const contestedState = {
      ...state,
      customRules: [
        ...state.customRules,
        {
          id: "domino_test_r101_pin",
          kind: "pin_slot" as const,
          enabled: true,
          isHard: true,
          courseId: "C01",
          days: [contestedLargeTarget!.day],
          periods: [contestedLargeTarget!.period],
          roomId: "R101",
          description: "Domino test R101 pin",
        },
      ],
    };
    const contestedRes = await solveTimetableWithWashi(contestedState, {
      referenceTimetable: baseTt,
    });
    expect(contestedRes.status).toBe("Optimal");
    const contestedDiff = contestedRes.diffFromPrevious!;
    expect(contestedDiff.changes.length).toBeGreaterThanOrEqual(2);
    expect(contestedDiff.changes[0].reason?.kind).toBe("user_pin");
    expect(contestedDiff.changes[0].cascadeDepth).toBe(0);
    for (let i = 1; i < contestedDiff.changes.length; i++) {
      expect(contestedDiff.changes[i].cascadeDepth).toBeGreaterThanOrEqual(
        contestedDiff.changes[i - 1].cascadeDepth ?? 0
      );
      expect(contestedDiff.changes[i].cascadeDepth).toBeGreaterThanOrEqual(1);
    }
    expect(
      contestedDiff.changes.slice(1).some((ch) => ch.reason?.kind !== "rebalance")
    ).toBe(true);

    // (b) Pin C01 to Fri P4 so curriculum precedence (C01 <= C05 <= C06) domino-pulls C05 and C06 onto Friday
    const chainState = {
      ...state,
      customRules: [
        ...state.customRules,
        {
          id: "domino_test_c01_fri_p4",
          kind: "pin_slot" as const,
          enabled: true,
          isHard: true,
          courseId: "C01",
          days: ["Fri" as const],
          periods: [4 as const],
          roomId: "R101",
          description: "Pin C01 to Fri P4",
        },
      ],
    };
    const chainRes = await solveTimetableWithWashi(chainState, {
      referenceTimetable: baseTt,
    });
    expect(chainRes.status).toBe("Optimal");
    expect(chainRes.timetable!.byCourse["C05"][0].day).toBe("Fri");
    expect(chainRes.timetable!.byCourse["C06"][0].day).toBe("Fri");
    const chainDiff = chainRes.diffFromPrevious!;
    expect(chainDiff.changes.length).toBeGreaterThanOrEqual(3);
    expect(chainDiff.changes[0].reason?.kind).toBe("user_pin");
    expect(chainDiff.changes[0].cascadeDepth).toBe(0);
    const cascaded = chainDiff.changes.slice(1);
    expect(cascaded.every((ch) => (ch.cascadeDepth ?? 0) >= 1)).toBe(true);
    expect(cascaded.some((ch) => ch.reason?.kind !== "rebalance")).toBe(true);
  }, 30_000);

  it("hides AI chat pane when Gemini Nano is checking/unavailable and shows it when usable, plus decouples timetable notifications from chat", async () => {
    expect(isGeminiNanoVisibleStatus("unavailable")).toBe(false);
    expect(isGeminiNanoVisibleStatus("checking")).toBe(false);
    expect(isGeminiNanoVisibleStatus("available")).toBe(true);
    expect(isGeminiNanoVisibleStatus("downloadable")).toBe(true);
    expect(isGeminiNanoVisibleStatus("downloading")).toBe(true);

    const {
      getAppState,
      handleGenerateSample,
      triggerSolve,
      applyDropMove,
    } = await import("../examples/web-demo/apps/ai-timetable/main.js");

    const elements = new Map<string, any>();
    const chatAppends: any[] = [];
    const toastAppends: any[] = [];
    const makeEl = (id: string, extra: Record<string, any> = {}): any => {
      const children: any[] = [];
      return {
        id,
        children,
        options: [],
        textContent: "",
        innerHTML: "",
        value: "",
        disabled: false,
        checked: false,
        hidden: false,
        className: "",
        title: "",
        style: {},
        dataset: {} as Record<string, string>,
        attributes: new Map<string, string>(),
        setAttribute: function (k: string, v: string) {
          this.attributes.set(k, v);
        },
        getAttribute: function (k: string) {
          return this.attributes.get(k) ?? null;
        },
        addEventListener: () => {},
        click: () => {},
        appendChild: (node: any) => {
          children.push(node);
          if (id === "chat-messages") chatAppends.push(node);
          if (id === "workspace-toast-region") toastAppends.push(node);
          return node;
        },
        append: (...nodes: any[]) => {
          children.push(...nodes);
        },
        prepend: (node: any) => children.unshift(node),
        remove: () => {},
        replaceChildren: () => {
          children.length = 0;
        },
        classList: { add: () => {}, remove: () => {}, toggle: () => {}, contains: () => false },
        ...extra,
      };
    };

    const register = (id: string, extra: Record<string, any> = {}) => {
      const el = makeEl(id, extra);
      elements.set(id, el);
      return el;
    };

    const workspace = register("ai-timetable-workspace");
    const chatPane = register("chat-pane-aside", { hidden: true });
    const toggleAiBtn = register("btn-toggle-ai-drawer", { hidden: true });
    const askAiConflict = register("btn-ask-nano-conflict", { hidden: true });
    const tutStep4 = register("btn-tut-step4", { hidden: true });
    const heroState = register("unscheduled-hero-state", { hidden: true });
    const emptyState = register("empty-timetable-state", { hidden: true });
    const controlsBar = register("schedule-controls-bar", { hidden: false });
    const crossBar = register("cross-highlight-bar", { hidden: false });
    const guideBar = register("board-interaction-guide", { hidden: true });
    const viewsContainer = register("timetable-views-container", { hidden: false });
    register("workspace-action-banner", { hidden: true });
    register("workspace-action-body");
    register("workspace-toast-region");
    register("chat-messages");
    register("chk-highlight-diff", { checked: false });
    const cohortsGrid = register("view-cohorts-grid");
    register("view-matrix-wrap");
    register("nano-status-badge");
    register("nano-unavailable-banner", { hidden: true });
    register("nano-download-bar-wrap", { hidden: true });
    register("nano-download-bar");
    register("nano-download-label");

    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = {
      getElementById: (id: string) => {
        if (!elements.has(id)) register(id);
        return elements.get(id);
      },
      querySelectorAll: () => [],
      querySelector: () => null,
      createElement: (tag: string) => makeEl(`tag_${tag}`),
      createTextNode: (t: string) => makeEl("text", { textContent: t }),
    };

    try {
      // 1. Checking & Unavailable must hide all AI UI affordances and close mobile drawer
      setAiDrawerOpen(true);
      expect(workspace.dataset.aiDrawerOpen).toBe("true");
      updateNanoStatusUI("checking");
      expect(workspace.dataset.aiAvailable).toBe("false");
      expect(workspace.dataset.aiDrawerOpen).toBe("false");
      expect(chatPane.hidden).toBe(true);
      expect(toggleAiBtn.hidden).toBe(true);
      expect(askAiConflict.hidden).toBe(true);
      expect(tutStep4.hidden).toBe(true);

      updateNanoStatusUI("unavailable");
      expect(workspace.dataset.aiAvailable).toBe("false");
      expect(chatPane.hidden).toBe(true);
      expect(toggleAiBtn.hidden).toBe(true);

      // 2. Downloadable, Downloading, and Available must reveal AI chat & toggle
      for (const usableStatus of ["downloadable", "downloading", "available"] as const) {
        updateNanoStatusUI(usableStatus, 45);
        expect(workspace.dataset.aiAvailable).toBe("true");
        expect(chatPane.hidden).toBe(false);
        expect(toggleAiBtn.hidden).toBe(false);
        expect(askAiConflict.hidden).toBe(false);
        expect(tutStep4.hidden).toBe(false);
      }

      // 3. First view with default data shows compact launch bar AND immediately renders the 4 empty cohort boards
      handleGenerateSample(false);
      expect(heroState.hidden).toBe(false);
      expect(emptyState.hidden).toBe(true);
      expect(controlsBar.hidden).toBe(false);
      expect(crossBar.hidden).toBe(true);
      expect(guideBar.hidden).toBe(true);
      expect(viewsContainer.hidden).toBe(false);
      expect(cohortsGrid.hidden).toBe(false);
      expect(cohortsGrid.children.length).toBe(4);

      // 4. Solving reveals the grid & hides hero, and notifies workspace toast rather than #chat-messages
      chatAppends.length = 0;
      toastAppends.length = 0;
      const solved = await triggerSolve();
      expect(solved?.status).toBe("Optimal");
      expect(heroState.hidden).toBe(true);
      expect(controlsBar.hidden).toBe(false);
      expect(crossBar.hidden).toBe(false);
      expect(viewsContainer.hidden).toBe(false);
      expect(chatAppends.length).toBe(0);
      expect(toastAppends.length).toBeGreaterThan(0);

      // 5. Drag-and-drop move also avoids dumping logs into #chat-messages
      chatAppends.length = 0;
      toastAppends.length = 0;
      const sess = solved!.timetable!.sessions[0];
      const targetCourse = getAppState().courses.find((c) => c.id === sess.courseId)!;
      await applyDropMove(
        { courseId: targetCourse.id, fromDay: sess.day, fromPeriod: sess.period },
        sess.day === "Fri" ? "Thu" : "Fri",
        sess.period
      );
      expect(chatAppends.length).toBe(0);
      expect(toastAppends.length).toBeGreaterThan(0);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
    }
  }, 30_000);

  it("avoids developer jargon in UI strings and Gemini progress labels across ja/en/zh", async () => {
    for (const lang of ["ja", "en", "zh"] as const) {
      const ui = UI_TEXT_I18N[lang];
      expect(ui.promptCatalogIntro).not.toMatch(/構造化|toolCalls|JSON tool calls/);
      expect(ui.heroEyebrow.length).toBeGreaterThan(0);
      expect(ui.heroTitle.length).toBeGreaterThan(0);
      expect(ui.heroDesc.length).toBeGreaterThan(0);
      expect(ui.heroPrimaryBtn.length).toBeGreaterThan(0);
      expect(ui.heroDataBtn.length).toBeGreaterThan(0);
      expect(ui.heroRulesBtn.length).toBeGreaterThan(0);
      expect(ui.btnToggleAiDrawer.length).toBeGreaterThan(0);
      expect(ui.btnCloseAiDrawer.length).toBeGreaterThan(0);
      expect(ui.btnMobileMenu.length).toBeGreaterThan(0);
      expect(ui.btnControlsToggle.length).toBeGreaterThan(0);
      expect(ui.btnLegendToggle.length).toBeGreaterThan(0);
      expect(ui.toastCloseLabel.length).toBeGreaterThan(0);
    }

    // Verify extractPlan emits natural user-facing progress labels without "構造化" / "Structuring"
    const labels: string[] = [];
    const prevLm = (globalThis as any).LanguageModel;
    (globalThis as any).LanguageModel = {
      availability: async () => "available",
      create: async () => ({
        prompt: async () => JSON.stringify({ intentType: "modify_and_solve", toolCalls: [] }),
        destroy: () => {},
      }),
    };
    try {
      const mgr = createTimetableGeminiNanoManager();
      await mgr.initialize();
      const state = generateTimetableState();
      await mgr.extractPlan("Make Monday off for Prof. Sato", state, undefined, (ev) => labels.push(ev.activeLabel), "ja");
      expect(labels.length).toBeGreaterThan(0);
      for (const lbl of labels) {
        expect(lbl).not.toMatch(/構造化|Structuring|结构化|toolCall/);
      }
    } finally {
      if (prevLm === undefined) delete (globalThis as any).LanguageModel;
      else (globalThis as any).LanguageModel = prevLm;
    }
  });

  it("localizes all structural conflict constraints and surfaces revert reasons, cascade adjustments, optimization provenance, and board interaction guide", async () => {
    const state = generateTimetableState();
    const {
      formatConstraintMetaI18n,
    } = await import("../examples/web-demo/apps/ai-timetable/i18n.js");

    // 1. Verify all structural constraint types have localized ja/en/zh output (not English meta.labelJa fallback)
    const sampleMetas = [
      {
        name: "course_diff_day_C12_Thu",
        category: "workload" as const,
        labelJa: "Raw English diff-day fallback",
        relatedCourseIds: ["C12"],
      },
      {
        name: "prof_unavail_slot_P04_Fri_P5",
        category: "prof_avail" as const,
        labelJa: "Raw English slot fallback",
        relatedProfessorIds: ["P04"],
      },
      {
        name: "prof_daily_max_P01_Mon",
        category: "workload" as const,
        labelJa: "Raw English daily max fallback",
        relatedProfessorIds: ["P01"],
      },
      {
        name: "prof_consec_P04_Thu_P1_P3",
        category: "workload" as const,
        labelJa: "Raw English consec fallback",
        relatedProfessorIds: ["P04"],
      },
      {
        name: "cohort_daily_max_Y2_Thu",
        category: "workload" as const,
        labelJa: "Raw English cohort max fallback",
      },
      {
        name: "room_compat_C12",
        category: "capacity_equip" as const,
        labelJa: "Raw English room compat fallback",
        relatedCourseIds: ["C12"],
      },
    ];

    for (const meta of sampleMetas) {
      for (const lang of ["en", "ja", "zh"] as const) {
        const res = formatConstraintMetaI18n(meta, state, lang);
        expect(res.label).not.toBe(meta.labelJa);
        expect(res.label.length).toBeGreaterThan(5);
      }
      expect(formatConstraintMetaI18n(sampleMetas[0], state, "ja").label).not.toBe(
        formatConstraintMetaI18n(sampleMetas[0], state, "en").label
      );
    }

    // 2. Test UI flow: provenance, board interaction guide, cascaded move notice, and revert reason inside toast & banner
    const {
      getAppState,
      handleGenerateSample,
      triggerSolve,
      applyDropMove,
      applyTimetableLang,
    } = await import("../examples/web-demo/apps/ai-timetable/main.js");

    const elements = new Map<string, any>();
    const toastAppends: any[] = [];
    const makeEl = (id: string, extra: Record<string, any> = {}): any => {
      const children: any[] = [];
      return {
        id,
        children,
        options: [],
        dataset: {},
        style: {},
        hidden: false,
        disabled: false,
        value: "",
        textContent: "",
        innerHTML: "",
        checked: true,
        className: "",
        classList: {
          add: (...cls: string[]) => cls,
          remove: (...cls: string[]) => cls,
          toggle: () => false,
          contains: () => false,
        },
        setAttribute: () => {},
        addEventListener: () => {},
        querySelectorAll: () => [],
        querySelector: () => null,
        click: () => {},
        appendChild: (node: any) => {
          children.push(node);
          if (id === "workspace-toast-region") toastAppends.push(node);
          return node;
        },
        append: (...nodes: any[]) => {
          for (const node of nodes) {
            children.push(node);
            if (id === "workspace-toast-region") toastAppends.push(node);
          }
        },
        replaceChildren: (...nodes: any[]) => {
          children.length = 0;
          children.push(...nodes);
        },
        querySelector: () => null,
        querySelectorAll: () => [],
        remove: () => {},
        ...extra,
      };
    };

    const register = (id: string, extra: Record<string, any> = {}) => {
      const el = makeEl(id, extra);
      elements.set(id, el);
      return el;
    };

    register("ai-timetable-workspace", { dataset: {} });
    register("kpi-status-badge");
    const summaryEl = register("kpi-summary-text");
    register("kpi-solve-time");
    register("btn-solve-washi");
    register("btn-hero-solve");
    register("btn-abort-solve", { hidden: true });
    register("btn-check-current");
    register("btn-export-csvs");
    register("btn-clear-blank");
    register("btn-reset-clean");
    register("conflict-alert", { hidden: true });
    register("conflict-list");
    register("lp-stats-badge");
    register("washi-code-preview");
    register("washi-lp-preview");
    register("unscheduled-hero-state", { hidden: false });
    register("empty-timetable-state", { hidden: true });
    register("schedule-controls-bar", { hidden: false });
    register("cross-highlight-bar", { hidden: false });
    const guideBar = register("board-interaction-guide", { hidden: true });
    register("timetable-views-container", { hidden: false });
    register("view-cohorts-grid", { hidden: false });
    register("view-matrix-wrap", { hidden: true });
    register("custom-rules-list");
    register("custom-rules-count");
    register("tbl-profs-body");
    register("tbl-rooms-body");
    register("tbl-courses-body");
    register("tab-btn-timetable");
    register("trajectory-json-preview");
    register("badge-trajectory-count", { hidden: true });
    const banner = register("workspace-action-banner", { hidden: true });
    const bannerBody = register("workspace-action-body");
    const toastRegion = register("workspace-toast-region", {
      showPopover: () => {},
      hidePopover: () => {},
    });
    register("sel-rule-course-1");
    register("sel-rule-course-2");
    register("sel-rule-room");
    register("dialog-select-course");
    register("dialog-select-room");

    const collectTextNodes = (node: any): string[] => {
      const out: string[] = [];
      if (!node) return out;
      if (typeof node.textContent === "string" && node.textContent.trim()) {
        out.push(node.textContent.trim());
      }
      if (Array.isArray(node.children)) {
        for (const ch of node.children) {
          out.push(...collectTextNodes(ch));
        }
      }
      return out;
    };

    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = {
      getElementById: (id: string) => elements.get(id) ?? register(id),
      createElement: (_tag: string) => makeEl(`anon_${Math.random()}`),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: () => {},
      documentElement: { lang: "en" },
    };

    try {
      applyTimetableLang("en");
      handleGenerateSample(false);
      // Before solving, board interaction guide must remain hidden
      expect(guideBar.hidden).toBe(true);

      const solved = await triggerSolve();
      expect(solved?.status).toBe("Optimal");
      // After solving: guide bar visible & summary shows variable count proving live optimization
      expect(guideBar.hidden).toBe(false);
      expect(summaryEl.textContent).toContain(String(solved!.numVariables));

      // Attempt infeasible move: C18 (Adjunct Prof Kobayashi, Tue/Thu only) -> Mon P3
      toastAppends.length = 0;
      banner.hidden = true;
      bannerBody.children.length = 0;
      const c18Sess = solved!.timetable!.sessions.find((s) => s.courseId === "C18")!;
      await applyDropMove(
        {
          courseId: "C18",
          sessionIndex: c18Sess.sessionIndex,
          fromDay: c18Sess.day,
          fromPeriod: c18Sess.period,
          fromRoomId: c18Sess.roomId,
          fromProfId: "P09",
          sourceView: "cohorts_4",
        },
        "Mon",
        3
      );

      // Verify revert banner AND toast both contain opposing conflict reason (Kobayashi / Monday), NOT empty!
      expect(banner.hidden).toBe(false);
      const bannerTexts = collectTextNodes(bannerBody).join(" | ");
      expect(bannerTexts).toMatch(/Kobayashi|Monday|Mon|Unavailable/i);

      expect(toastAppends.length).toBeGreaterThan(0);
      const latestToast = toastAppends[toastAppends.length - 1];
      const detailEl = (latestToast.children?.[0]?.children ?? []).find(
        (c: any) => typeof c.className === "string" && c.className.includes("workspace-toast-detail")
      );
      expect(detailEl).toBeDefined();
      expect(detailEl.textContent).toMatch(/Kobayashi|Monday|Mon|Unavailable/i);
      expect(toastRegion.children.length).toBeGreaterThan(0);

      // Verify cascaded auto-rebalance notice: move a 1-session Y1 course onto another Y1 course's occupied slot
      const stNow = getAppState();
      const y1Sessions = solved!.timetable!.sessions.filter((s) => {
        const c = stNow.courses.find((x) => x.id === s.courseId);
        return (
          c &&
          c.cohorts.includes("Y1") &&
          c.sessionsPerWeek === 1 &&
          c.professorId !== "P09" &&
          c.professorId !== "P10" &&
          !["C01", "C05", "C06"].includes(c.id)
        );
      });
      let srcY1: typeof y1Sessions[number] | undefined;
      let occupiedY1: typeof y1Sessions[number] | undefined;
      for (const candSrc of y1Sessions) {
        const srcCourse = stNow.courses.find((c) => c.id === candSrc.courseId)!;
        const srcProf = stNow.professors.find((p) => p.id === srcCourse.professorId)!;
        const candTarget = y1Sessions.find((candDst) => {
          if (candDst.courseId === candSrc.courseId) return false;
          if (candDst.day === candSrc.day && candDst.period === candSrc.period) return false;
          if (srcProf.unavailableDays.includes(candDst.day)) return false;
          if (srcProf.unavailableSlots.some((u) => u.day === candDst.day && u.period === candDst.period)) {
            return false;
          }
          // Ensure shared courses don't collide with unavailable cohorts cleanly
          return srcCourse.cohorts.length === 1;
        });
        if (candTarget) {
          srcY1 = candSrc;
          occupiedY1 = candTarget;
          break;
        }
      }
      expect(srcY1).toBeDefined();
      expect(occupiedY1).toBeDefined();
      toastAppends.length = 0;
      banner.hidden = true;
      bannerBody.children.length = 0;
      await applyDropMove(
        {
          courseId: srcY1.courseId,
          sessionIndex: srcY1.sessionIndex,
          fromDay: srcY1.day,
          fromPeriod: srcY1.period,
          fromRoomId: srcY1.roomId,
          fromProfId: getAppState().courses.find((c) => c.id === srcY1.courseId)!.professorId,
          sourceView: "cohorts_4",
        },
        occupiedY1.day,
        occupiedY1.period
      );
      expect(banner.hidden).toBe(false);
      const cascadeBannerText = collectTextNodes(bannerBody).join(" | ");
      expect(cascadeBannerText).toMatch(/Pinned .* Auto-adjusted \d+ other session/i);
      const occupiedTitle = getAppState().courses.find((c) => c.id === occupiedY1.courseId)!.title;
      expect(cascadeBannerText).toContain(occupiedTitle);
      const cascadeToastDetail = (
        toastAppends[toastAppends.length - 1].children?.[0]?.children ?? []
      ).find((c: any) => typeof c.className === "string" && c.className.includes("workspace-toast-detail"));
      expect(cascadeToastDetail?.textContent).toContain(occupiedTitle);

      // Pin one session of C12 at its current slot, then try placing C12's other session on the SAME day -> must revert with forbidSameCourseSameDay reason
      const currentOutcome = await triggerSolve();
      const c12Now = currentOutcome!.timetable!.byCourse["C12"];
      expect(c12Now).toHaveLength(2);
      const pinS1 = c12Now[1];
      const pinS0 = c12Now[0];
      getAppState().customRules.push({
        id: "pin_c12_s1_for_sameday_test",
        kind: "pin_slot",
        enabled: true,
        isHard: true,
        courseId: "C12",
        days: [pinS1.day],
        periods: [pinS1.period],
        description: "Pin C12 session 2",
      });
      toastAppends.length = 0;
      banner.hidden = true;
      bannerBody.children.length = 0;
      const sameDayPeriod = pinS1.period === 3 ? 2 : 3;
      await applyDropMove(
        {
          courseId: "C12",
          sessionIndex: pinS0.sessionIndex,
          fromDay: pinS0.day,
          fromPeriod: pinS0.period,
          fromRoomId: pinS0.roomId,
          fromProfId: "P04",
          sourceView: "cohorts_4",
        },
        pinS1.day,
        sameDayPeriod
      );
      expect(banner.hidden).toBe(false);
      const c12RevertTexts = collectTextNodes(bannerBody).join(" | ");
      expect(c12RevertTexts).toMatch(/Move reverted/i);
      expect(c12RevertTexts).toMatch(/Forbid Same-Day Sessions.*cannot meet multiple times on/i);
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
    }
  }, 30_000);

  it("clears obsolete conflict banners after a passing feasibility check or successful solve", async () => {
    const mainMod: any = await import("../examples/web-demo/apps/ai-timetable/main.js");
    const {
      getAppState,
      handleGenerateSample,
      triggerSolve,
      runFeasibilityCheck,
      applyTimetableLang,
    } = mainMod;
    expect(typeof runFeasibilityCheck).toBe("function");

    const elements = new Map<string, any>();
    const makeEl = (id: string, extra: Record<string, any> = {}): any => {
      const children: any[] = [];
      return {
        id,
        children,
        options: [],
        dataset: {},
        style: {},
        hidden: false,
        disabled: false,
        value: "",
        textContent: "",
        innerHTML: "",
        checked: true,
        className: "",
        classList: {
          add: () => {},
          remove: () => {},
          toggle: () => {},
          contains: () => false,
        },
        setAttribute: () => {},
        addEventListener: () => {},
        querySelectorAll: () => [],
        querySelector: () => null,
        click: () => {},
        focus: () => {},
        replaceChildren: (...nodes: any[]) => {
          children.length = 0;
          children.push(...nodes);
        },
        append: (...nodes: any[]) => {
          children.push(...nodes);
        },
        appendChild: (node: any) => {
          children.push(node);
          return node;
        },
        remove: () => {},
        ...extra,
      };
    };

    const register = (id: string, extra: Record<string, any> = {}) => {
      const el = makeEl(id, extra);
      elements.set(id, el);
      return el;
    };

    const banner = register("workspace-action-banner", { hidden: true });
    const bannerBody = register("workspace-action-body");
    const toastRegion = register("workspace-toast-region");

    const collectText = (node: any): string[] => {
      if (node == null) return [];
      if (typeof node === "string") return [node];
      const out: string[] = [];
      if (typeof node.textContent === "string" && node.textContent) out.push(node.textContent);
      if (Array.isArray(node.children)) {
        for (const ch of node.children) out.push(...collectText(ch));
      }
      return out;
    };

    const prevDoc = (globalThis as any).document;
    (globalThis as any).document = {
      getElementById: (id: string) => elements.get(id) ?? register(id),
      createElement: (_tag: string) => makeEl(`anon_${Math.random()}`),
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener: () => {},
      documentElement: { lang: "en" },
    };

    try {
      applyTimetableLang("en");
      handleGenerateSample(false);

      // Introduce an impossible custom rule: pin C18 (Adjunct Prof Kobayashi, Tue/Thu only) to Mon P3
      const badRuleId = "bad_rule_c18_mon_p3";
      getAppState().customRules.push({
        id: badRuleId,
        kind: "pin_slot",
        enabled: true,
        isHard: true,
        courseId: "C18",
        days: ["Mon"],
        periods: [3],
        description: "Pin C18 to Mon P3 (impossible)",
      });

      await runFeasibilityCheck();
      expect(banner.hidden).toBe(false);
      expect(collectText(bannerBody).join(" | ")).toMatch(/conflict/i);

      // Fix the rule and run feasibility check again -> obsolete Unsat banner must be cleared!
      getAppState().customRules = getAppState().customRules.filter((r: any) => r.id !== badRuleId);
      await runFeasibilityCheck();
      expect(banner.hidden).toBe(true);
      expect(bannerBody.children).toHaveLength(0);
      expect(toastRegion.children.length).toBeGreaterThan(0);

      // Re-introduce impossible rule, show Unsat banner, remove rule, and solve -> successful solve must also clear stale banner!
      getAppState().customRules.push({
        id: badRuleId,
        kind: "pin_slot",
        enabled: true,
        isHard: true,
        courseId: "C18",
        days: ["Mon"],
        periods: [3],
        description: "Pin C18 to Mon P3 (impossible)",
      });
      await runFeasibilityCheck();
      expect(banner.hidden).toBe(false);

      getAppState().customRules = getAppState().customRules.filter((r: any) => r.id !== badRuleId);
      const outcome = await triggerSolve();
      expect(outcome?.status).toBe("Optimal");
      expect(banner.hidden).toBe(true);
      expect(bannerBody.children).toHaveLength(0);

      // Desktop viewports (> 1100px) must keep AI drawer backdrop hidden even if setAiDrawerOpen(true) is triggered
      const prevWindow = (globalThis as any).window;
      const backdrop = register("ai-drawer-backdrop", { hidden: true });
      const workspace = register("ai-timetable-workspace", { dataset: { aiDrawerOpen: "false" } });
      (globalThis as any).window = {
        matchMedia: (query: string) => ({
          matches: !query.includes("max-width: 1100px"),
          media: query,
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
      };
      try {
        mainMod.setAiDrawerOpen(true);
        expect(backdrop.hidden).toBe(true);
        expect(workspace.dataset.aiDrawerOpen).toBe("false");
      } finally {
        if (prevWindow === undefined) delete (globalThis as any).window;
        else (globalThis as any).window = prevWindow;
      }
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
    }
  }, 30_000);

  it("enforces strict nano-client availability, session creation/cloning, error propagation, and rejected state operations", async () => {
    const prevLM = (globalThis as any).LanguageModel;
    try {
      // 1. checkGeminiNanoAvailability does NOT fall back on exception to no-arg availability(), capabilities(), or create()
      let noArgAvailCalled = false;
      let capabilitiesCalled = false;
      (globalThis as any).LanguageModel = {
        async availability(opts?: unknown) {
          if (!opts) {
            noArgAvailCalled = true;
            return "available";
          }
          throw new Error("availability(opts) unsupported");
        },
        async capabilities() {
          capabilitiesCalled = true;
          return { available: "readily" };
        },
        async create() {
          return { destroy() {} };
        },
      };
      expect(await checkGeminiNanoAvailability("en")).toBe("unavailable");
      expect(noArgAvailCalled).toBe(false);
      expect(capabilitiesCalled).toBe(false);

      // Even if only capabilities() and create() exist without availability(), return "unavailable"
      (globalThis as any).LanguageModel = {
        async capabilities() {
          return { available: "readily" };
        },
        async create() {
          return { destroy() {} };
        },
      };
      expect(await checkGeminiNanoAvailability("en")).toBe("unavailable");

      // 2. createLanguageModelSession makes a single create() call without dropping temperature/topK
      let createCalls = 0;
      (globalThis as any).LanguageModel = {
        async availability() {
          return "available";
        },
        async create(opts: { temperature?: number; topK?: number }) {
          createCalls += 1;
          expect(opts.temperature).toBe(0.1);
          expect(opts.topK).toBe(1);
          throw new Error("Model creation rejected with decoding params");
        },
      };
      const mgrCreateFail = createTimetableGeminiNanoManager();
      expect(await mgrCreateFail.initialize(undefined, "en")).toBe("unavailable");
      expect(createCalls).toBe(1);
      mgrCreateFail.destroy();

      // 3. getFreshExtractorSession & getFreshConsultSession propagate clone() errors and refuse self-mutating clone()
      const state = generateTimetableState();
      let baseExtractorPromptCount = 0;
      let baseConsultPromptCount = 0;
      (globalThis as any).LanguageModel = {
        async availability() {
          return "available";
        },
        async create(opts: { initialPrompts?: Array<{ content: string }> }) {
          const isExtractor = opts.initialPrompts?.[0]?.content.includes("planner");
          return {
            async clone() {
              throw new Error("Clone failed");
            },
            async prompt() {
              if (isExtractor) baseExtractorPromptCount += 1;
              return JSON.stringify({ intentType: "consult_only", toolCalls: [] });
            },
            async *promptStreaming() {
              if (!isExtractor) baseConsultPromptCount += 1;
              yield "bad";
            },
            destroy() {},
          };
        },
      };
      const mgrCloneFail = createTimetableGeminiNanoManager();
      await mgrCloneFail.initialize(undefined, "en");
      await expect(
        mgrCloneFail.extractPlan("Test", state, undefined, undefined, "en")
      ).rejects.toThrow(/Clone failed/);
      await expect(
        (async () => {
          for await (const _c of mgrCloneFail.streamConsultationReply(
            "Test",
            [],
            state,
            null,
            undefined,
            "en"
          )) {
            // drain
          }
        })()
      ).rejects.toThrow(/Clone failed/);
      expect(baseExtractorPromptCount).toBe(0);
      expect(baseConsultPromptCount).toBe(0);
      mgrCloneFail.destroy();

      // Self-returning clone() (`return this`) must NOT mutate shared base session
      (globalThis as any).LanguageModel = {
        async availability() {
          return "available";
        },
        async create(opts: { initialPrompts?: Array<{ content: string }> }) {
          const isExtractor = opts.initialPrompts?.[0]?.content.includes("planner");
          return {
            async clone() {
              return this;
            },
            async prompt() {
              if (isExtractor) baseExtractorPromptCount += 1;
              return JSON.stringify({ intentType: "consult_only", toolCalls: [] });
            },
            async *promptStreaming() {
              if (!isExtractor) baseConsultPromptCount += 1;
              yield "bad";
            },
            destroy() {},
          };
        },
      };
      const mgrSelfClone = createTimetableGeminiNanoManager();
      await mgrSelfClone.initialize(undefined, "en");
      await expect(
        mgrSelfClone.extractPlan("Test", state, undefined, undefined, "en")
      ).rejects.toThrow();
      await expect(
        (async () => {
          for await (const _c of mgrSelfClone.streamConsultationReply(
            "Test",
            [],
            state,
            null,
            undefined,
            "en"
          )) {
            // drain
          }
        })()
      ).rejects.toThrow();
      expect(baseExtractorPromptCount).toBe(0);
      expect(baseConsultPromptCount).toBe(0);
      mgrSelfClone.destroy();

      // 4. streamConsultationReply propagates AbortError and LLM errors instead of yielding raw summaryLines
      const abortCtrl = new AbortController();
      (globalThis as any).LanguageModel = {
        async availability() {
          return "available";
        },
        async create() {
          return {
            async clone() {
              return {
                async *promptStreaming(_prompt: string, opts?: { signal?: AbortSignal }) {
                  if (opts?.signal?.aborted) {
                    const abortErr = new Error("Aborted");
                    abortErr.name = "AbortError";
                    throw abortErr;
                  }
                  throw new Error("QuotaExceededError: input too large");
                },
                destroy() {},
              };
            },
            destroy() {},
          };
        },
      };
      const mgrStreamErr = createTimetableGeminiNanoManager();
      await mgrStreamErr.initialize(undefined, "en");
      await expect(
        (async () => {
          for await (const _c of mgrStreamErr.streamConsultationReply(
            "Optimize",
            ["Pinned C15"],
            state,
            null,
            undefined,
            "en"
          )) {
            // drain
          }
        })()
      ).rejects.toThrow(/QuotaExceededError/);

      abortCtrl.abort();
      await expect(
        (async () => {
          for await (const _c of mgrStreamErr.streamConsultationReply(
            "Optimize",
            ["Pinned C15"],
            state,
            null,
            abortCtrl.signal,
            "en"
          )) {
            // drain
          }
        })()
      ).rejects.toMatchObject({ name: "AbortError" });
      mgrStreamErr.destroy();

      // 5. applyTimetableChatOperationsToState records operations with unknown entity IDs as rejected
      const opRes = applyTimetableChatOperationsToState(state, [
        { op: "pin_course_slot", courseId: "C_NOPE", days: ["Mon"], periods: [1], isHard: true },
        { op: "pin_course_slot", courseId: "C01", days: ["Mon"], periods: [1], roomId: "R_NOPE", isHard: true },
        { op: "forbid_course_slot", courseId: "C_NOPE", days: ["Mon"], periods: [1], isHard: true },
        { op: "set_professor_unavailability", professorId: "P_NOPE", days: ["Mon"], periods: [1], isHard: true },
        { op: "set_professor_preference", professorId: "P_NOPE", avoidPeriod1: true },
        { op: "set_course_room_rule", courseId: "C01", roomId: "R_NOPE", mode: "require", isHard: true },
        { op: "add_course_relation_rule", kind: "course_no_overlap", courseId: "C01", secondCourseId: "C_NOPE", isHard: true },
        { op: "add_room_closure", roomId: "R_NOPE", days: ["Mon"], periods: [1] },
      ]) as ReturnType<typeof applyTimetableChatOperationsToState> & {
        rejectedOperations?: Array<{ op: unknown; reason: string }>;
      };
      expect(opRes.appliedLogs).toHaveLength(0);
      expect(opRes.updatedState.customRules).toEqual(state.customRules);
      expect(opRes.rejectedOperations).toHaveLength(8);
    } finally {
      if (prevLM === undefined) delete (globalThis as any).LanguageModel;
      else (globalThis as any).LanguageModel = prevLM;
    }
  });

  it("rejects invalid custom rule references and empty require_room in solver.ts instead of silent relaxation or no-ops", async () => {
    const base = generateTimetableState();
    const baseRules = base.customRules;

    // 1. pin_slot with unknown roomId must throw instead of relaxing to any room
    expect(() =>
      buildTimetableWashiModel({
        ...base,
        customRules: [
          ...baseRules,
          {
            id: "bad_pin_room",
            kind: "pin_slot",
            enabled: true,
            isHard: true,
            courseId: "C01",
            days: ["Mon"],
            periods: [1],
            roomId: "R_NONEXISTENT",
            description: "Pin C01 to nonexistent room",
          },
        ],
      })
    ).toThrow(/R_NONEXISTENT/);

    // 2. Other invalid custom rule references / empty require_room must throw explicit Errors
    const invalidRules = [
      {
        id: "bad_pin_course",
        kind: "pin_slot" as const,
        enabled: true,
        isHard: true,
        courseId: "C_NOPE",
        days: ["Mon" as const],
        periods: [1 as const],
        description: "Unknown course",
      },
      {
        id: "bad_forbid_course",
        kind: "forbid_slot" as const,
        enabled: true,
        isHard: true,
        courseId: "C_NOPE",
        days: ["Mon" as const],
        periods: [1 as const],
        description: "Unknown forbid course",
      },
      {
        id: "bad_forbid_prof",
        kind: "forbid_slot" as const,
        enabled: true,
        isHard: true,
        professorId: "P_NOPE",
        days: ["Mon" as const],
        periods: [1 as const],
        description: "Unknown forbid prof",
      },
      {
        id: "empty_req_room",
        kind: "require_room" as const,
        enabled: true,
        isHard: true,
        courseId: "C01",
        description: "Empty require_room",
      },
      {
        id: "bad_req_room_id",
        kind: "require_room" as const,
        enabled: true,
        isHard: true,
        courseId: "C01",
        roomId: "R_NOPE",
        description: "Unknown room in require_room",
      },
      {
        id: "bad_forbid_room_id",
        kind: "forbid_room" as const,
        enabled: true,
        isHard: true,
        courseId: "C01",
        roomId: "R_NOPE",
        description: "Unknown room in forbid_room",
      },
      {
        id: "bad_no_overlap_second",
        kind: "course_no_overlap" as const,
        enabled: true,
        isHard: true,
        courseId: "C01",
        secondCourseId: "C_NOPE",
        description: "Unknown secondCourseId",
      },
      {
        id: "bad_no_overlap_same",
        kind: "course_no_overlap" as const,
        enabled: true,
        isHard: true,
        courseId: "C01",
        secondCourseId: "C01",
        description: "Self overlap",
      },
      {
        id: "bad_prec_second",
        kind: "course_precedence" as const,
        enabled: true,
        isHard: true,
        courseId: "C01",
        secondCourseId: "C_NOPE",
        description: "Unknown precedence secondCourseId",
      },
      {
        id: "bad_closure_room",
        kind: "room_closure" as const,
        enabled: true,
        isHard: true,
        roomId: "R_NOPE",
        days: ["Mon" as const],
        periods: [1 as const],
        description: "Unknown closure room",
      },
    ];

    for (const badRule of invalidRules) {
      expect(() =>
        buildTimetableWashiModel({ ...base, customRules: [...baseRules, badRule] })
      ).toThrow();
      await expect(
        solveTimetableWithWashi({ ...base, customRules: [...baseRules, badRule] })
      ).rejects.toThrow();
    }
  });

  it("validates UI config inputs, clear confirmation, self-overlap rule, file read errors, coalesced solves, and honest quota errors in main.ts", async () => {
    const elements = new Map<string, any>();
    const toastAppends: any[] = [];
    const makeEl = (id: string, extra: Record<string, any> = {}): any => {
      const children: any[] = [];
      const listeners: Record<string, ((e?: any) => void | Promise<void>)[]> = {};
      return {
        id,
        children,
        options: [],
        files: [],
        listeners,
        dataset: {},
        style: {},
        hidden: false,
        disabled: false,
        value: "",
        textContent: "",
        innerHTML: "",
        checked: false,
        className: "",
        classList: {
          add: () => {},
          remove: () => {},
          toggle: () => {},
          contains: () => false,
        },
        setAttribute: () => {},
        getAttribute: () => null,
        addEventListener(evt: string, fn: (e?: any) => void | Promise<void>) {
          listeners[evt] = listeners[evt] || [];
          listeners[evt].push(fn);
        },
        click() {
          listeners["click"]?.forEach((fn) => fn({ preventDefault() {} }));
        },
        dispatchChange() {
          return Promise.all(
            (listeners["change"] ?? []).map((fn) => fn({ target: this }))
          );
        },
        querySelectorAll: () => [],
        querySelector: () => null,
        replaceChildren: (...nodes: any[]) => {
          children.length = 0;
          children.push(...nodes);
        },
        append: (...nodes: any[]) => {
          for (const node of nodes) {
            children.push(node);
            if (id === "workspace-toast-region") toastAppends.push(node);
          }
        },
        appendChild: (node: any) => {
          children.push(node);
          if (id === "workspace-toast-region") toastAppends.push(node);
          return node;
        },
        prepend: (node: any) => children.unshift(node),
        remove: () => {},
        focus: () => {},
        scrollIntoView: () => {
          scrolledNodes.push(node);
        },
        ...extra,
      };
    };

    const register = (id: string, extra: Record<string, any> = {}) => {
      const el = makeEl(id, extra);
      elements.set(id, el);
      return el;
    };

    const prevDoc = (globalThis as any).document;
    const prevConfirm = (globalThis as any).confirm;
    const prevLM = (globalThis as any).LanguageModel;
    const prevWindow = (globalThis as any).window;

    try {
      register("workspace-toast-region");
      register("chat-messages");
      register("cfg-enforceRoomCapacity", { checked: true });
      register("cfg-enforceRoomEquipment", { checked: true });
      register("cfg-enforceCohortNoOverlap", { checked: true });
      register("cfg-forbidSameCourseSameDay", { checked: true });
      register("cfg-enforceAdjunctDayRestrictions", { checked: true });
      register("cfg-enforceProfessorAvailability", { checked: true });
      register("cfg-enforceMaxConsecutivePeriods", { checked: true });
      const inMaxConsec = register("cfg-maxProfessorConsecutivePeriods", { value: "2" });
      const inMaxDaily = register("cfg-maxProfessorSessionsPerDay", { value: "2" });
      const inMaxCohort = register("cfg-maxCohortCompulsoryPerDay", { value: "3" });
      const inWeightGap = register("cfg-weightCohortIdleGaps", { value: "2" });

      (globalThis as any).document = {
        getElementById: (id: string) => elements.get(id) ?? register(id),
        createElement: (tag: string) => makeEl(`anon_${tag}`),
        createTextNode: (t: string) => makeEl("text", { textContent: t }),
        querySelectorAll: () => [],
        querySelector: () => null,
        addEventListener: () => {},
        documentElement: {
          lang: "en",
          setAttribute: () => {},
          getAttribute: () => null,
        },
      };
      (globalThis as any).window = {
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({
          matches: false,
          addEventListener: () => {},
          removeEventListener: () => {},
        }),
        localStorage: {
          getItem: () => null,
          setItem: () => {},
        },
        location: { search: "?lang=en" },
      };

      vi.resetModules();
      const mainFresh = await import("../examples/web-demo/apps/ai-timetable/main.js");
      mainFresh.applyTimetableLang("en");

      // 1. readConfigFromForm validates numeric inputs instead of writing NaN / 0
      inMaxConsec.value = "";
      expect(mainFresh.readConfigFromForm()).toBe(false);
      expect(mainFresh.getAppState().config.maxProfessorConsecutivePeriods).toBe(2);
      inMaxDaily.value = "abc";
      expect(mainFresh.readConfigFromForm()).toBe(false);
      expect(mainFresh.getAppState().config.maxProfessorSessionsPerDay).toBe(2);
      inMaxCohort.value = "9";
      expect(mainFresh.readConfigFromForm()).toBe(false);
      expect(mainFresh.getAppState().config.maxCohortCompulsoryPerDay).toBe(3);
      inWeightGap.value = "-1";
      expect(mainFresh.readConfigFromForm()).toBe(false);
      expect(mainFresh.getAppState().config.weightCohortIdleGaps).toBe(2);
      expect(toastAppends.length).toBeGreaterThanOrEqual(4);

      // Chat-supported cohort cap (1..5) must also be accepted by readConfigFromForm
      inMaxCohort.value = "1";
      expect(mainFresh.readConfigFromForm()).toBe(true);
      expect(mainFresh.getAppState().config.maxCohortCompulsoryPerDay).toBe(1);
      inMaxCohort.value = "4";
      expect(mainFresh.readConfigFromForm()).toBe(true);

      // 2. handleClearToBlank returns false and preserves data when confirm() is unavailable
      delete (globalThis as any).confirm;
      const beforeCoursesCount = mainFresh.getAppState().courses.length;
      expect(beforeCoursesCount).toBeGreaterThan(0);
      expect(mainFresh.handleClearToBlank()).toBe(false);
      expect(mainFresh.getAppState().courses).toHaveLength(beforeCoursesCount);

      // 3. course_no_overlap rejects c2Id === c1Id with visible validation notice
      toastAppends.length = 0;
      const ruleCountBefore = mainFresh.getAppState().customRules.length;
      const ruleKindSel = document.getElementById("select-new-rule-kind") as any;
      const ruleC1Sel = document.getElementById("select-new-rule-course1") as any;
      const ruleC2Sel = document.getElementById("select-new-rule-course2") as any;
      ruleKindSel.value = "course_no_overlap";
      ruleC1Sel.value = "C01";
      ruleC2Sel.value = "C01";
      elements.get("btn-add-custom-rule").click();
      expect(mainFresh.getAppState().customRules).toHaveLength(ruleCountBefore);
      expect(toastAppends.length).toBeGreaterThan(0);

      // 4. file.text() rejections on CSV file inputs are caught and shown in status element
      for (const [inputId, statusId] of [
        ["file-input-profs", "file-status-profs"],
        ["file-input-rooms", "file-status-rooms"],
        ["file-input-courses", "file-status-courses"],
      ] as const) {
        const inputEl = elements.get(inputId);
        inputEl.files = [
          {
            text: () => Promise.reject(new Error("Disk read failure")),
          },
        ];
        await inputEl.dispatchChange();
        // Wait microtasks for promise rejection handler
        await new Promise((r) => setTimeout(r, 10));
        expect(elements.get(statusId).className).toContain("is-error");
        expect(elements.get(statusId).textContent).toContain("Disk read failure");
      }

      // 5. Coalesced triggerSolve propagates rejection when the queued solve throws
      const p1 = mainFresh.triggerSolve();
      // While p1 is solving, inject an invalid custom rule so the queued second solve rejects in buildTimetableWashiModel
      mainFresh.getAppState().customRules.push({
        id: "queued_bad_pin",
        kind: "pin_slot",
        enabled: true,
        isHard: true,
        courseId: "C01",
        days: ["Mon"],
        periods: [1],
        roomId: "R_BAD_QUEUED",
        description: "Invalid queued pin",
      });
      const p2 = mainFresh.triggerSolve();
      await p1;
      await expect(p2).rejects.toThrow(/R_BAD_QUEUED/);
      mainFresh.getAppState().customRules = mainFresh
        .getAppState()
        .customRules.filter((r: any) => r.id !== "queued_bad_pin");

      // 6. Chat handler reports generic "quota" errors honestly instead of rewriting to hardcoded "4096 token limit"
      (globalThis as any).LanguageModel = {
        availability: async () => "available",
        create: async () => ({
          async clone() {
            return {
              async prompt() {
                throw new Error("QuotaExceededError: input context quota exceeded");
              },
              destroy() {},
            };
          },
          destroy() {},
        }),
      };
      mainFresh.applyTimetableLang("ja");
      const chatMsgsEl = elements.get("chat-messages");
      const msgCountBefore = chatMsgsEl.children.length;
      elements.get("chat-input").value = "Optimize schedule";
      elements.get("chat-form").listeners["submit"]?.[0]({ preventDefault() {} });
      await new Promise((r) => setTimeout(r, 30));
      const newChatText = chatMsgsEl.children
        .slice(msgCountBefore)
        .map((n: any) => JSON.stringify(n))
        .join(" ");
      expect(newChatText).toContain("QuotaExceededError");
      expect(newChatText).not.toContain("4096");
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevConfirm === undefined) delete (globalThis as any).confirm;
      else (globalThis as any).confirm = prevConfirm;
      if (prevLM === undefined) delete (globalThis as any).LanguageModel;
      else (globalThis as any).LanguageModel = prevLM;
      if (prevWindow === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWindow;
    }
  }, 30_000);

  it("honors dragged session intent when moving a 2/2 session earlier than 1/2 (diff-day and same-day)", async () => {
    const baseState = generateTimetableState();
    const initialRes = await solveTimetableWithWashi(baseState);
    expect(initialRes.status).toBe("Optimal");
    let refTimetable = initialRes.timetable!;
    let workingState = { ...baseState, customRules: [...baseState.customRules] };

    const DAY_ORDER = ["Mon", "Tue", "Wed", "Thu", "Fri"] as const;
    const slotRank = (d: typeof DAY_ORDER[number], p: number) => DAY_ORDER.indexOf(d) * 5 + p;
    const prof01 = workingState.professors.find((p) => p.id === "P01")!;
    const isProf01Available = (d: typeof DAY_ORDER[number], p: 1 | 2 | 3 | 4 | 5) =>
      !prof01.unavailableDays.includes(d) &&
      !prof01.unavailableSlots.some((u) => u.day === d && u.period === p);

    // Ensure C03's earlier session is not on Mon so an earlier non-colliding day exists cleanly
    let c03Sorted = [...refTimetable.byCourse["C03"]].sort(
      (a, b) => slotRank(a.day, a.period) - slotRank(b.day, b.period)
    );
    expect(c03Sorted).toHaveLength(2);
    if (c03Sorted[0].day === "Mon") {
      const shiftDay = c03Sorted[1].day === "Thu" ? "Wed" : "Thu";
      workingState.customRules.push({
        id: "test_shift_c03_s1",
        kind: "pin_slot",
        enabled: true,
        isHard: true,
        courseId: "C03",
        days: [shiftDay],
        periods: [3],
        description: "Shift earlier C03 session off Mon",
      });
      const shifted = await solveTimetableWithWashi(workingState, {
        referenceTimetable: refTimetable,
      });
      expect(shifted.status).toBe("Optimal");
      refTimetable = shifted.timetable!;
      workingState.customRules = workingState.customRules.filter((r) => r.id !== "test_shift_c03_s1");
      c03Sorted = [...refTimetable.byCourse["C03"]].sort(
        (a, b) => slotRank(a.day, a.period) - slotRank(b.day, b.period)
      );
    }

    const session1 = c03Sorted[0]; // "1/2"
    const session2 = c03Sorted[1]; // "2/2"

    // Find an earlier valid slot on a day different from both session1 and session2
    let earlierTarget: { day: typeof DAY_ORDER[number]; period: 1 | 2 | 3 | 4 | 5 } | null = null;
    for (const d of DAY_ORDER) {
      if (d === session1.day || d === session2.day) continue;
      for (const p of [2, 3, 4, 5] as const) {
        if (!isProf01Available(d, p)) continue;
        if (slotRank(d, p) < slotRank(session1.day, session1.period)) {
          earlierTarget = { day: d, period: p };
          break;
        }
      }
      if (earlierTarget) break;
    }
    expect(earlierTarget).not.toBeNull();

    // Case A: Move 2/2 onto an earlier day than 1/2 -> 2/2 vacates its original slot and 1/2 stays put
    const stateA = {
      ...workingState,
      customRules: [
        ...workingState.customRules,
        {
          id: "pin_c03_earlier_diff_day",
          kind: "pin_slot" as const,
          enabled: true,
          isHard: true,
          courseId: "C03",
          days: [earlierTarget!.day],
          periods: [earlierTarget!.period],
          description: "Move C03 2/2 before 1/2",
        },
      ],
    };
    const movedSessionA = {
      courseId: "C03",
      fromDay: session2.day,
      fromPeriod: session2.period,
      fromRoomId: session2.roomId,
      toDay: earlierTarget!.day,
      toPeriod: earlierTarget!.period,
    };
    const resA = await solveTimetableWithWashi(stateA, {
      referenceTimetable: refTimetable,
      movedSession: movedSessionA,
    });
    expect(resA.status).toBe("Optimal");
    const afterA = resA.timetable!.byCourse["C03"];
    expect(afterA.some((s) => s.day === earlierTarget!.day && s.period === earlierTarget!.period)).toBe(true);
    expect(afterA.some((s) => s.day === session2.day && s.period === session2.period)).toBe(false);
    expect(afterA.some((s) => s.day === session1.day && s.period === session1.period)).toBe(true);
    const edgeA = resA.diffFromPrevious?.changes.find((ch) => ch.courseId === "C03");
    expect(edgeA?.prevDay).toBe(session2.day);
    expect(edgeA?.prevPeriod).toBe(session2.period);
    expect(edgeA?.nextDay).toBe(earlierTarget!.day);
    expect(edgeA?.nextPeriod).toBe(earlierTarget!.period);

    // Case B: Move the other session (at session1) onto the same day as earlierTarget (different period)
    // Under forbidSameCourseSameDay, the dragged session must vacate its origin while bumping the sibling
    const sameDayPeriod = ([2, 3, 4] as const).find(
      (p) => p !== earlierTarget!.period && isProf01Available(earlierTarget!.day, p)
    )!;
    expect(sameDayPeriod).toBeDefined();
    const stateB = {
      ...workingState,
      customRules: [
        ...workingState.customRules,
        {
          id: "pin_c03_same_day_move",
          kind: "pin_slot" as const,
          enabled: true,
          isHard: true,
          courseId: "C03",
          days: [earlierTarget!.day],
          periods: [sameDayPeriod],
          description: "Move C03 dragged session onto sibling's day",
        },
      ],
    };
    const movedSessionB = {
      courseId: "C03",
      fromDay: session1.day,
      fromPeriod: session1.period,
      toDay: earlierTarget!.day,
      toPeriod: sameDayPeriod,
    };
    const resB = await solveTimetableWithWashi(stateB, {
      referenceTimetable: resA.timetable!,
      movedSession: movedSessionB,
    });
    expect(resB.status).toBe("Optimal");
    const afterB = resB.timetable!.byCourse["C03"];
    expect(afterB).toHaveLength(2);
    expect(afterB[0].day).not.toBe(afterB[1].day);
    expect(afterB.some((s) => s.day === earlierTarget!.day && s.period === sameDayPeriod)).toBe(true);
    expect(afterB.some((s) => s.day === session1.day && s.period === session1.period)).toBe(false);
  }, 30_000);

  it("renders joint-cohort badges, two-line vacated slots, and multi-layered revert emphasis in the board DOM", async () => {
    const matchesSimple = (el: any, part: string): boolean => {
      let rest = part.trim();
      if (!rest) return false;
      const attrRegex = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
      let m: RegExpExecArray | null;
      while ((m = attrRegex.exec(rest)) !== null) {
        const attrName = m[1];
        const attrVal = m[2];
        const actualVal = attrName.startsWith("data-")
          ? el.dataset?.[
              attrName
                .slice(5)
                .replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase())
            ]
          : el.getAttribute?.(attrName);
        if (attrVal === undefined) {
          if (actualVal === undefined || actualVal === null) return false;
        } else if (actualVal !== attrVal) {
          return false;
        }
      }
      rest = rest.replace(attrRegex, "");
      const classParts = rest.split(".").filter(Boolean);
      for (const cls of classParts) {
        if (!el.classList?.contains?.(cls)) return false;
      }
      return true;
    };

    const scrolledNodes: any[] = [];

    const collectAll = (node: any, out: any[] = [], seen = new Set<any>()): any[] => {
      if (!node || typeof node !== "object" || seen.has(node)) return out;
      seen.add(node);
      out.push(node);
      if (Array.isArray(node.children)) {
        for (const ch of node.children) collectAll(ch, out, seen);
      }
      return out;
    };

    const queryFromNode = (rootNode: any, selector: string): any[] => {
      const descendants = collectAll(rootNode);
      const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
      return descendants.filter((el) => parts.some((p) => matchesSimple(el, p)));
    };

    const queryAll = (selector: string): any[] => {
      const allNodes: any[] = [];
      const seen = new Set<any>();
      for (const root of roots.values()) collectAll(root, allNodes, seen);
      const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
      return allNodes.filter((el) => parts.some((p) => matchesSimple(el, p)));
    };

    const roots = new Map<string, any>();
    const makeDomNode = (tagName: string, id = "", extra: Record<string, any> = {}): any => {
      const classes = new Set<string>(
        typeof extra.className === "string"
          ? extra.className.split(/\s+/).filter(Boolean)
          : []
      );
      const children: any[] = [];
      const listeners: Record<string, ((e?: any) => void)[]> = {};
      const dataset: Record<string, string> = { ...(extra.dataset ?? {}) };
      const syncClassName = () => {
        node.className = Array.from(classes).join(" ");
      };
      const node: any = {
        tagName: tagName.toUpperCase(),
        id,
        hidden: false,
        disabled: false,
        value: "",
        checked: false,
        textContent: "",
        title: "",
        innerHTML: "",
        offsetWidth: 100,
        style: {} as Record<string, string>,
        children,
        options: [],
        listeners,
        dataset,
        className: "",
        querySelectorAll: (sel: string) => queryFromNode(node, sel),
        querySelector: (sel: string) => queryFromNode(node, sel)[0] ?? null,
        classList: {
          add: (...tokens: string[]) => {
            for (const t of tokens) if (t) classes.add(t);
            syncClassName();
          },
          remove: (...tokens: string[]) => {
            for (const t of tokens) classes.delete(t);
            syncClassName();
          },
          toggle: (token: string, force?: boolean) => {
            const on = force === undefined ? !classes.has(token) : Boolean(force);
            if (on) classes.add(token);
            else classes.delete(token);
            syncClassName();
            return on;
          },
          contains: (token: string) => classes.has(token),
        },
        setAttribute: (name: string, val: string) => {
          if (name === "class") {
            classes.clear();
            for (const t of String(val).split(/\s+/).filter(Boolean)) classes.add(t);
            syncClassName();
          } else {
            node[name] = val;
          }
        },
        getAttribute: (name: string) => (name === "class" ? node.className : node[name] ?? null),
        addEventListener: (evt: string, fn: (e?: any) => void) => {
          listeners[evt] = listeners[evt] || [];
          listeners[evt].push(fn);
        },
        click: () => {
          listeners["click"]?.forEach((fn) => fn());
        },
        replaceChildren: (...items: any[]) => {
          children.length = 0;
          children.push(...items);
        },
        append: (...items: any[]) => {
          children.push(...items);
        },
        appendChild: (item: any) => {
          children.push(item);
          return item;
        },
        prepend: (item: any) => {
          children.unshift(item);
        },
        remove: () => {
          for (const root of roots.values()) {
            const idx = root.children?.indexOf?.(node);
            if (typeof idx === "number" && idx >= 0) root.children.splice(idx, 1);
          }
        },
        focus: () => {},
        scrollIntoView: () => {
          scrolledNodes.push(node);
        },
        ...extra,
      };
      // Re-sync classList if extra.className was supplied directly
      let rawClassName = node.className;
      Object.defineProperty(node, "className", {
        get: () => rawClassName,
        set: (val: string) => {
          rawClassName = String(val ?? "");
          classes.clear();
          for (const t of rawClassName.split(/\s+/).filter(Boolean)) classes.add(t);
        },
        enumerable: true,
        configurable: true,
      });
      if (typeof extra.className === "string") {
        node.className = extra.className;
      }
      return node;
    };

    const register = (id: string, extra: Record<string, any> = {}) => {
      const el = makeDomNode("div", id, extra);
      roots.set(id, el);
      return el;
    };

    const prevDoc = (globalThis as any).document;
    const prevWin = (globalThis as any).window;

    try {
      const viewsContainer = register("timetable-views-container");
      const cohortsGrid = register("view-cohorts-grid");
      const matrixWrap = register("view-matrix-wrap", { hidden: true });
      viewsContainer.append(cohortsGrid, matrixWrap);
      const banner = register("workspace-action-banner", { hidden: true });
      const bannerBody = register("workspace-action-body");
      banner.appendChild(bannerBody);
      const toastRegion = register("workspace-toast-region");
      register("select-view-mode", { value: "cohorts_4" });
      register("chk-highlight-diff", { checked: true });
      register("chk-preserve-timetable", { checked: true });

      (globalThis as any).document = {
        getElementById: (id: string) => roots.get(id) ?? register(id),
        createElement: (tag: string) => makeDomNode(tag),
        createTextNode: (t: string) => makeDomNode("text", "", { textContent: t }),
        querySelectorAll: queryAll,
        querySelector: (selector: string) => queryAll(selector)[0] ?? null,
        addEventListener: () => {},
        documentElement: {
          lang: "en",
          setAttribute: () => {},
          getAttribute: () => null,
        },
      };
      (globalThis as any).window = {
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({ matches: false, addEventListener: () => {}, removeEventListener: () => {} }),
        localStorage: { getItem: () => null, setItem: () => {} },
        location: { search: "?lang=en" },
      };

      vi.resetModules();
      const mainFresh = await import("../examples/web-demo/apps/ai-timetable/main.js");
      mainFresh.applyTimetableLang("en");
      mainFresh.handleGenerateSample(false);
      const solved = await mainFresh.triggerSolve();
      expect(solved?.status).toBe("Optimal");

      // 1. Joint-cohort badge rendered for C14 (Y2 & Y3), not for single-cohort C01
      const c14CardsEn = queryAll('.course-session-card[data-course-id="C14"]');
      expect(c14CardsEn.length).toBeGreaterThanOrEqual(2);
      for (const card of c14CardsEn) {
        const pill = card.children.find((ch: any) => ch.classList?.contains?.("card-joint-pill"));
        expect(pill?.textContent).toBe("Joint Y2/Y3");
      }
      const c01CardsEn = queryAll('.course-session-card[data-course-id="C01"]');
      expect(c01CardsEn.length).toBeGreaterThanOrEqual(1);
      expect(
        c01CardsEn[0].children.some((ch: any) => ch.classList?.contains?.("card-joint-pill"))
      ).toBe(false);

      // Japanese localization uses joint-cohort format without spaces
      mainFresh.applyTimetableLang("ja");
      const c14CardsJa = queryAll('.course-session-card[data-course-id="C14"]');
      expect(
        c14CardsJa[0].children.find((ch: any) => ch.classList?.contains?.("card-joint-pill"))?.textContent
      ).toBe("2\u5E74\u30FB3\u5E74\u5408\u540C");

      // Switch back to English and test cascade step focus, vacated origin slot, drag preview, & revert emphasis
      mainFresh.applyTimetableLang("en");
      const stBeforeMove = mainFresh.getAppState();
      const ttBeforeMove = mainFresh.getCurrentTimetable()!;
      const c01Session = ttBeforeMove.byCourse["C01"][0];
      // Drop C01 onto another occupied Y1 slot (same-cohort collision) so cascade steps appear
      const occupiedY1Target = ttBeforeMove.sessions.find((s) => {
        if (s.courseId === "C01") return false;
        const c = stBeforeMove.courses.find((x) => x.id === s.courseId);
        return (
          c &&
          c.cohorts.includes("Y1") &&
          s.day !== c01Session.day &&
          !(s.day === "Wed" && s.period === 5)
        );
      })!;
      expect(occupiedY1Target).toBeDefined();

      await mainFresh.applyDropMove(
        {
          courseId: "C01",
          sessionIndex: c01Session.sessionIndex,
          fromDay: c01Session.day,
          fromPeriod: c01Session.period,
          fromRoomId: c01Session.roomId,
          fromProfId: "P07",
          sourceView: "cohorts_4",
        },
        occupiedY1Target.day,
        occupiedY1Target.period
      );
      const vacatedSlots = queryAll(".mini-slot-vacated");
      expect(vacatedSlots.length).toBeGreaterThan(0);
      const vacatedC01 = vacatedSlots.find((el) => el.dataset?.vacatedCourseId === "C01");
      expect(vacatedC01).toBeDefined();
      expect(
        vacatedC01.children.find((ch: any) => ch.classList?.contains?.("vacated-course-name"))?.textContent
      ).toBe("Intro CS");
      expect(
        vacatedC01.children.find((ch: any) => ch.classList?.contains?.("vacated-dest-hint"))?.textContent
      ).toMatch(/^Moved → /);

      // Verify cascade step button click focuses board cards & vacated slots (NEVER banner button itself) and scrolls to board card
      const autoStepBtn = queryAll(".cascade-step-btn.is-auto-step")[0] ?? queryAll(".cascade-step-btn")[0];
      expect(autoStepBtn).toBeDefined();
      const focusedCourseId = autoStepBtn.dataset.courseId;
      scrolledNodes.length = 0;
      autoStepBtn.click();
      expect(autoStepBtn.classList.contains("is-cascade-focused")).toBe(false);
      expect(
        queryAll(`.course-session-card[data-course-id="${focusedCourseId}"]`).every((el) =>
          el.classList.contains("is-cascade-focused")
        )
      ).toBe(true);
      expect(
        queryAll(`[data-vacated-course-id="${focusedCourseId}"]`).every((el) =>
          el.classList.contains("is-cascade-focused")
        )
      ).toBe(true);
      expect(scrolledNodes.length).toBe(1);
      expect(scrolledNodes[0].classList.contains("course-session-card")).toBe(true);
      expect(scrolledNodes[0].dataset.courseId).toBe(focusedCourseId);

      // Verify highlightDragPreviewSlots aligns with solver constraints on cohorts, elective overlap, and forbid_slot (isHard: undefined)
      const ttNow = mainFresh.getCurrentTimetable()!;
      const stNow = mainFresh.getAppState();
      const c14Sess = ttNow.byCourse["C14"][0]; // C14 is category: "elective", cohorts: ["Y2", "Y3"], prof P08
      const p08 = stNow.professors.find((p) => p.id === "P08")!;
      // Find a slot occupied by another Y2 course that isn't P08-blocked and has an available R201 room or cohort overlap
      const y2ElectiveCollisionSlot = ttNow.sessions.find((s) => {
        if (s.courseId === "C14") return false;
        const c = stNow.courses.find((x) => x.id === s.courseId);
        if (!c || !c.cohorts.includes("Y2") || c.professorId === "P08") return false;
        if (s.day === c14Sess.day && s.period === c14Sess.period) return false;
        if (p08.unavailableDays.includes(s.day)) return false;
        if (p08.unavailableSlots.some((u) => u.day === s.day && u.period === s.period)) return false;
        const p08LoadOnDay =
          s.day === c14Sess.day
            ? 0
            : ttNow.sessions.filter(
                (x) => x.day === s.day && stNow.courses.find((xc) => xc.id === x.courseId)?.professorId === "P08"
              ).length;
        if (p08LoadOnDay >= Math.min(p08.maxSessionsPerDay, stNow.config.maxProfessorSessionsPerDay)) {
          return false;
        }
        // Pick a slot where R201 is FREE so the collision is purely Y2 cohort no-overlap
        return !ttNow.bySlotAndRoom[`${s.day}_${s.period}_R201`];
      });
      expect(y2ElectiveCollisionSlot).toBeDefined();

      // Add a forbid_slot custom rule for C14 with isHard: undefined (defaults to hard constraint)
      const openForbidDay = (["Mon", "Tue", "Fri"] as const).find(
        (d) =>
          d !== c14Sess.day &&
          !p08.unavailableDays.includes(d) &&
          !p08.unavailableSlots.some((u) => u.day === d && u.period === 3)
      )!;
      expect(openForbidDay).toBeDefined();
      stNow.customRules.push({
        id: "test_c14_default_hard_forbid",
        kind: "forbid_slot",
        enabled: true,
        courseId: "C14",
        days: [openForbidDay],
        periods: [3],
        description: "Test hard-by-default forbid rule on C14",
      });

      const c14Card = queryAll('.course-session-card[data-course-id="C14"]')[0];
      c14Card.listeners["dragstart"]?.forEach((fn: any) => fn({}));

      // Unrelated cohort boards (Y1, Y4) must NOT receive drag hints for C14 (Y2 & Y3)
      expect(queryAll('.mini-slot-td[data-cohort-id="Y1"].is-drag-cascade-target')).toHaveLength(0);
      expect(queryAll('.mini-slot-td[data-cohort-id="Y1"].is-drag-blocked-hint')).toHaveLength(0);
      expect(queryAll('.mini-slot-td[data-cohort-id="Y4"].is-drag-cascade-target')).toHaveLength(0);
      expect(queryAll('.mini-slot-td[data-cohort-id="Y4"].is-drag-blocked-hint')).toHaveLength(0);

      // Elective course C14 marks cohort overlap on Y2 board when enforceCohortNoOverlap is enabled
      const collisionCell = queryAll(
        `.mini-slot-td[data-cohort-id="Y2"][data-day="${y2ElectiveCollisionSlot!.day}"][data-period="${y2ElectiveCollisionSlot!.period}"]`
      )[0];
      expect(collisionCell?.classList.contains("is-drag-cascade-target")).toBe(true);

      // forbid_slot with isHard: undefined marks Y2 and Y3 target cells as blocked
      const blockedForbidCell = queryAll(
        `.mini-slot-td[data-cohort-id="Y2"][data-day="${openForbidDay}"][data-period="3"]`
      )[0];
      expect(blockedForbidCell?.classList.contains("is-drag-blocked-hint")).toBe(true);

      // Disabling enforceCohortNoOverlap clears the cohort-only collision hint on dragstart
      c14Card.listeners["dragend"]?.forEach((fn: any) => fn({}));
      stNow.config.enforceCohortNoOverlap = false;
      c14Card.listeners["dragstart"]?.forEach((fn: any) => fn({}));
      expect(collisionCell?.classList.contains("is-drag-cascade-target")).toBe(false);
      expect(blockedForbidCell?.classList.contains("is-drag-blocked-hint")).toBe(true);
      c14Card.listeners["dragend"]?.forEach((fn: any) => fn({}));
      stNow.config.enforceCohortNoOverlap = true;
      stNow.customRules = stNow.customRules.filter((r) => r.id !== "test_c14_default_hard_forbid");

      // 2. Trigger infeasible drop (C18 Adjunct Prof Kobayashi -> Mon P3) -> verify multi-layered revert emphasis
      const c18Sess = mainFresh.getCurrentTimetable()!.byCourse["C18"][0];
      await mainFresh.applyDropMove(
        {
          courseId: "C18",
          sessionIndex: c18Sess.sessionIndex,
          fromDay: c18Sess.day,
          fromPeriod: c18Sess.period,
          fromRoomId: c18Sess.roomId,
          fromProfId: "P09",
          sourceView: "cohorts_4",
        },
        "Mon",
        3
      );

      expect(banner.hidden).toBe(false);
      expect(banner.dataset.variant).toBe("error");
      expect(banner.dataset.revert).toBe("true");
      expect(banner.classList.contains("is-revert-pulse")).toBe(true);
      expect(viewsContainer.classList.contains("is-revert-flash")).toBe(true);

      const y3Card = queryAll('.cohort-board-card[data-cohort-id="Y3"]')[0];
      expect(y3Card?.classList.contains("is-revert-cohort")).toBe(true);
      const rejectedCell = queryAll('.mini-slot-td[data-cohort-id="Y3"][data-day="Mon"][data-period="3"]')[0];
      expect(rejectedCell?.classList.contains("is-drop-rejected")).toBe(true);
      const snappedBackCard = queryAll(
        `[data-course-id="C18"][data-day="${c18Sess.day}"][data-period="${c18Sess.period}"]`
      )[0];
      expect(snappedBackCard?.classList.contains("is-card-reverted")).toBe(true);

      const latestToast = toastRegion.children[toastRegion.children.length - 1];
      expect(latestToast?.className).toContain("workspace-toast-error");
      expect(latestToast?.className).toContain("workspace-toast-revert");

      mainFresh.clearWorkspaceActionBanner();
    } finally {
      if (prevDoc === undefined) delete (globalThis as any).document;
      else (globalThis as any).document = prevDoc;
      if (prevWin === undefined) delete (globalThis as any).window;
      else (globalThis as any).window = prevWin;
    }
  }, 30_000);
});
