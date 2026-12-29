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
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  ALL_PAIR_RELATIONS,
  MONSTERS,
} from "../examples/web-demo/games/demon-castle-shift/characters.js";
import {
  CALENDAR_ERA_NAME,
  CAMPAIGN_STAGES,
  computeAdaptiveDifficultyTier,
  formatCastleCalendarMonth,
  generateAdaptiveStage,
  generateRandomStage,
  generateRetryCampaignStage,
  getCastleCalendarYearMonth,
} from "../examples/web-demo/games/demon-castle-shift/stages.js";
import {
  computeSlotWinProbability,
  createEmptySchedule,
  diagnoseScheduleWithHighs,
  evaluateSchedule,
  generateVerifiedStageWithHighs,
  rollStageBattles,
  solveOptimalSchedule,
} from "../examples/web-demo/games/demon-castle-shift/solver.js";
import {
  ALL_MONSTER_IDS,
  BALANCE_CONFIG,
  type StagePlayRecord,
} from "../examples/web-demo/games/demon-castle-shift/types.js";
import {
  formatCastleCalendarMonthLocalized,
  getDayLabel,
  getLilithProfileLocalized,
  getMonsterLocalized,
  getOpeningMovieCutsLocalized,
  getPrologueSlidesLocalized,
  getRelationLocalized,
  getRequestedOffReasonLocalized,
  getRequirementLocalized,
  getStageLocalized,
  getTutorialStepLocalized,
} from "../examples/web-demo/games/demon-castle-shift/i18n-data.js";
import {
  getActiveStageStateForTest,
  getNextCycleShift,
  hasSavedProgress,
  isEndlessModeUnlocked,
  loadCampaignStage,
  loadEndlessStage,
  openMobileMenuDialog,
  openSynergyDialog,
  recordStageBreachFailure,
  recordStageVictory,
  resetSaveDataForTest,
  switchCastleLanguage,
  syncAudioButtonUi,
  type SaveData,
} from "../examples/web-demo/games/demon-castle-shift/main.js";

// Cascade resolution engine: computes the winning CSS rule at representative viewport widths
function resolveEffectiveStyle(cssText: string, selector: string, property: string, viewportWidth: number): string | null {
  const mqRegex = /@media\s*\((max-width:\s*(\d+)px)\)\s*\{([\s\S]*?\n\})\s*(?=@media|\s*$)/g;
  const mediaBlocks: Array<{ maxWidth: number; startIndex: number; endIndex: number }> = [];
  let m: RegExpExecArray | null;
  while ((m = mqRegex.exec(cssText)) !== null) {
    mediaBlocks.push({
      maxWidth: parseInt(m[2], 10),
      startIndex: m.index,
      endIndex: m.index + m[0].length,
    });
  }

  const escapedSel = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const selRegex = new RegExp(escapedSel + "\\s*\\{([^}]+)\\}", "g");
  const activeDeclarations: Array<{ index: number; value: string }> = [];

  while ((m = selRegex.exec(cssText)) !== null) {
    const declIndex = m.index;
    const block = m[1];
    const propRegex = new RegExp("(?:^|[;\\n])\\s*" + property.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*:\\s*([^;]+);", "gi");
    let propMatch: RegExpExecArray | null;
    let lastPropValue: string | null = null;
    while ((propMatch = propRegex.exec(block)) !== null) {
      lastPropValue = propMatch[1].trim();
    }
    if (!lastPropValue) continue;

    const value = lastPropValue;
    const parentMq = mediaBlocks.find((mb) => declIndex >= mb.startIndex && declIndex <= mb.endIndex);
    if (!parentMq) {
      activeDeclarations.push({ index: declIndex, value });
    } else if (viewportWidth <= parentMq.maxWidth) {
      activeDeclarations.push({ index: declIndex, value });
    }
  }

  if (activeDeclarations.length === 0) return null;
  return activeDeclarations[activeDeclarations.length - 1].value;
}

describe("Demon Castle 24-Hour Guard Shift Game Solver & Stages (HiGHS only)", () => {
  for (const stage of CAMPAIGN_STAGES) {
    it(`solves campaign stage ${stage.id} (${stage.title}) to Optimal and matches independent evaluator`, async () => {
      const res = await solveOptimalSchedule(stage);
      expect(res.status).toBe("Optimal");
      expect(res.verified).toBe(true);
      expect(res.maxViolation).toBeLessThanOrEqual(1e-6);
      expect(res.lpString).toContain("Maximize");

      const evalResult = evaluateSchedule(stage, res.optimalSchedule);
      expect(evalResult.isValid).toBe(true);
      expect(evalResult.violations).toEqual([]);
      expect(evalResult.totalScore).toBe(res.optimalScore);
    });
  }

  it("generates guaranteed-feasible random weekly stages across multiple seeds", async () => {
    for (let seed = 1; seed <= 8; seed++) {
      const stage = generateRandomStage(seed * 1337);
      const res = await solveOptimalSchedule(stage);
      expect(res.status).toBe("Optimal");
      expect(res.verified).toBe(true);

      const evalResult = evaluateSchedule(stage, res.optimalSchedule);
      expect(evalResult.isValid).toBe(true);
      expect(evalResult.totalScore).toBe(res.optimalScore);
    }
  });

  it("diagnoses conflicting and dead-end shift assignments using HiGHS", async () => {
    const stage = CAMPAIGN_STAGES[0]; // Stage 1 (includes Drago who cannot work 2 consecutive days)
    const badSchedule = createEmptySchedule(stage.availableMonsters, stage.numDays);
    badSchedule.drago[0] = "day";
    badSchedule.drago[1] = "day"; // Violates Drago's maxConsecutiveDays = 1

    const evalRes = evaluateSchedule(stage, badSchedule);
    expect(evalRes.isValid).toBe(false);
    expect(evalRes.violations.some((v) => v.category === "consecutive" && v.monsterId === "drago")).toBe(true);

    const diag = await diagnoseScheduleWithHighs(stage, badSchedule);
    expect(diag.status).toBe("Infeasible");
    expect(diag.conflicts.some((c) => c.includes("drago"))).toBe(true);
    expect(diag.messages.length).toBeGreaterThan(0);
  });

  it("completes STAGE 1 valid schedule by following interactive tutorialSteps in order and uses Star-Moon Calendar (1073 years ago)", () => {
    const refDate = new Date(2026, 9, 20); // October 2026 -> 2026 - 1073 = Oct 953
    expect(getCastleCalendarYearMonth(1, refDate)).toEqual({
      eraName: CALENDAR_ERA_NAME,
      year: 953,
      month: 10,
    });
    expect(formatCastleCalendarMonth(3, true, refDate)).toBe(`${CALENDAR_ERA_NAME} Dec 953`);
    expect(formatCastleCalendarMonth(4, true, refDate)).toBe(`${CALENDAR_ERA_NAME} Jan 954`);
    expect(formatCastleCalendarMonth(4, false, refDate)).toBe("Jan");

    const stage1 = CAMPAIGN_STAGES[0];
    expect(stage1.numDays).toBe(3);
    expect(stage1.subtitle).toContain(CALENDAR_ERA_NAME);
    expect(stage1.title).not.toContain("STAGE");
    expect(stage1.lilithIntro).toContain("together");
    expect(stage1.tutorialSteps).toBeDefined();
    expect(stage1.tutorialSteps!.length).toBeGreaterThan(0);

    const schedule = createEmptySchedule(stage1.availableMonsters, stage1.numDays);
    for (const step of stage1.tutorialSteps!) {
      expect(step.shortCallout).toBeTruthy();
      schedule[step.monsterId][step.day] = step.targetShift;
    }

    const evalRes = evaluateSchedule(stage1, schedule);
    expect(evalRes.isValid).toBe(true);
    expect(evalRes.violations).toEqual([]);
  });

  it("adjusts adaptive endless difficulty tier based on player history and solves all tiers to Optimal", async () => {
    const strugglingHistory: StagePlayRecord[] = [
      { weekNumber: 3, rank: "B", scoreRatio: 0.78, hintsUsed: 4, failedAttempts: 3 },
      { weekNumber: 4, rank: "B", scoreRatio: 0.8, hintsUsed: 3, failedAttempts: 2 },
      { weekNumber: 5, rank: "B", scoreRatio: 0.79, hintsUsed: 3, failedAttempts: 2 },
    ];
    const gentleTier = computeAdaptiveDifficultyTier(strugglingHistory, 6);
    expect(gentleTier).toBeLessThanOrEqual(2);

    const masterHistory: StagePlayRecord[] = [
      { weekNumber: 5, rank: "S", scoreRatio: 1.0, hintsUsed: 0, failedAttempts: 0 },
      { weekNumber: 6, rank: "S", scoreRatio: 1.0, hintsUsed: 0, failedAttempts: 0 },
      { weekNumber: 7, rank: "S", scoreRatio: 0.98, hintsUsed: 0, failedAttempts: 0 },
    ];
    const highTier = computeAdaptiveDifficultyTier(masterHistory, 12);
    expect(highTier).toBeGreaterThanOrEqual(4);

    const historiesByTarget: StagePlayRecord[][] = [
      strugglingHistory,
      [{ weekNumber: 5, rank: "B", scoreRatio: 0.81, hintsUsed: 2, failedAttempts: 1 }],
      [],
      masterHistory,
      masterHistory,
    ];

    for (let i = 0; i < historiesByTarget.length; i++) {
      const weekNum = 6 + i * 2;
      const stage = generateAdaptiveStage(weekNum, historiesByTarget[i], (i + 1) * 997);
      expect(stage.weekNumber).toBe(weekNum);
      expect(stage.difficultyTier).toBeDefined();
      expect(stage.difficultyLabel).toBeTruthy();

      const res = await solveOptimalSchedule(stage);
      expect(res.status).toBe("Optimal");
      expect(res.verified).toBe(true);

      const evalRes = evaluateSchedule(stage, res.optimalSchedule);
      expect(evalRes.isValid).toBe(true);
      expect(evalRes.totalScore).toBe(res.optimalScore);
    }
  });

  it("keeps all stage titles, intros, briefings, and lore free of technical solver jargon and exclamation marks", () => {
    const allStages = [...CAMPAIGN_STAGES, generateRandomStage(42)];
    const forbiddenJargon = /\b(WaSHI|HiGHS|Z3|MIP|SMT|unsatCore|Feasible)\b/i;
    const forbiddenExclamation = /[！!♪]/;

    for (const stage of allStages) {
      expect(stage.title).not.toMatch(forbiddenJargon);
      expect(stage.subtitle).not.toMatch(forbiddenJargon);
      expect(stage.lilithIntro).not.toMatch(forbiddenJargon);
      expect(stage.lilithHint).not.toMatch(forbiddenJargon);
      expect(stage.newRuleTitle ?? "").not.toMatch(forbiddenJargon);
      expect(stage.newRuleSummary ?? "").not.toMatch(forbiddenJargon);

      expect(stage.title).not.toMatch(forbiddenExclamation);
      expect(stage.subtitle).not.toMatch(forbiddenExclamation);
      expect(stage.lilithIntro).not.toMatch(forbiddenExclamation);
      expect(stage.lilithHint).not.toMatch(forbiddenExclamation);
      expect(stage.newRuleTitle ?? "").not.toMatch(forbiddenExclamation);
      expect(stage.newRuleSummary ?? "").not.toMatch(forbiddenExclamation);
      expect(stage.lilithIntro).not.toContain("迎撃");
      expect(stage.lilithHint).not.toContain("迎撃");
      for (const req of stage.requirements) {
        expect(req.enemyQuote ?? "").not.toMatch(forbiddenExclamation);
      }
    }
  });

  it("computes log-normal win probabilities without a +2σ upper cap (nothing is 100% certain)", async () => {
    const stage1 = CAMPAIGN_STAGES[0];
    const req400 = stage1.requirements[1]; // expectedPower = 320, target = 400
    expect(computeSlotWinProbability(0, req400)).toBe(0);
    expect(computeSlotWinProbability(200, req400)).toBe(0);
    expect(computeSlotWinProbability(320, req400)).toBe(50);
    expect(computeSlotWinProbability(360, req400)).toBeGreaterThan(80);
    expect(computeSlotWinProbability(400, req400)).toBeGreaterThanOrEqual(95);
    expect(computeSlotWinProbability(400, req400)).toBeLessThan(100);
    expect(computeSlotWinProbability(500, req400)).toBe(99);

    const opt = await solveOptimalSchedule(stage1);
    const evalRes = evaluateSchedule(stage1, opt.optimalSchedule);
    expect(evalRes.canDispatch).toBe(true);

    // Median roll (u2 = 0.25 => cos(2π * 0.25) = 0 => Z = 0) produces exact expectedPower and wins all slots
    const medianOutcomes = rollStageBattles(stage1, evalRes, () => 0.25);
    expect(medianOutcomes.length).toBe(stage1.requirements.length);
    for (const o of medianOutcomes) {
      expect(o.actualEnemyPower).toBe(o.expectedEnemyPower);
      expect(o.isWin).toBe(true);
    }

    // Verify Hero raids do not occur 2x every day on a well-defended schedule, and castleMaxHp is 1 (all raids must be won)
    expect(BALANCE_CONFIG.castleMaxHp).toBe(1);
    const activeRaids = medianOutcomes.filter((o) => o.hasRaid);
    expect(activeRaids.length).toBeGreaterThanOrEqual(2);
    expect(activeRaids.length).toBeLessThan(medianOutcomes.length);

    // Extreme upper-tail roll (u1 = 1e-4, u2 = 1.0 => Z ≈ +4.29) can exceed the old +2σ target (400)
    let callIdx = 0;
    const surgeRng = () => (callIdx++ % 2 === 0 ? 1e-4 : 1.0);
    const surgeOutcomes = rollStageBattles(stage1, evalRes, surgeRng);
    expect(surgeOutcomes[1].actualEnemyPower).toBeGreaterThan(400);
  });

  it("defines 20 unique defensive castle monsters with usualPost and both positive (+100) and negative (-150) pair relations", () => {
    expect(ALL_MONSTER_IDS.length).toBe(20);
    for (const mId of ALL_MONSTER_IDS) {
      const m = MONSTERS[mId];
      expect(m).toBeDefined();
      expect((m.usualPost ?? "").length).toBeGreaterThan(0);
      expect(m.portrait).toMatch(/^\.\/char-[a-z]+\.jpg$/);
    }

    const posRels = ALL_PAIR_RELATIONS.filter((r) => r.moraleDelta > 0);
    const negRels = ALL_PAIR_RELATIONS.filter((r) => r.moraleDelta < 0);
    expect(posRels.length).toBeGreaterThanOrEqual(15);
    expect(negRels.length).toBeGreaterThanOrEqual(8);

    // STAGE 5 expands to 6 members and includes incompatible (-150) pairs
    const stage5 = CAMPAIGN_STAGES[4];
    expect(stage5.availableMonsters.length).toBe(6);
    expect(stage5.activeRelations.some((r) => r.moraleDelta < 0)).toBe(true);

    // Verify placing an incompatible pair (Carmilla + Dullahan) in the same slot deducts 150 defense power
    const testSched = createEmptySchedule(stage5.availableMonsters, stage5.numDays);
    testSched.carmilla[0] = "night";
    testSched.dullahan[0] = "night";
    const evalConflict = evaluateSchedule(stage5, testSched);
    const night0 = evalConflict.slotStatuses.find((s) => s.day === 0 && s.shift === "night")!;
    // Carmilla night (400) + Dullahan night (400) - 150 conflict = 650
    expect(night0.currentPower).toBe(650);

    const outcomes = rollStageBattles(stage5, evalConflict, () => 0.5);
    const outcomeNight0 = outcomes.find((o) => o.day === 0 && o.shift === "night")!;
    expect(outcomeNight0.hasConflict).toBe(true);
    expect(outcomeNight0.conflictTitle).toContain("Incompatible");
    expect(outcomeNight0.isFullMoon).toBe(false);

    // Full-moon slot in STAGE 5 (day 2 Wednesday night) carries isFullMoon = true into SlotBattleOutcome
    const outcomeFullMoon = outcomes.find((o) => o.day === 2 && o.shift === "night")!;
    expect(outcomeFullMoon.isFullMoon).toBe(true);

    // CSS background url() paths must use public-root /games/demon-castle-shift/ so Vite rewrites them for assets/ bundles
    const cssText = readFileSync(
      resolve(import.meta.dirname, "../examples/web-demo/games/demon-castle-shift/style.css"),
      "utf8"
    );
    expect(cssText).not.toMatch(/url\(["']?\.\/[^)"']+\.jpg["']?\)/);
    expect(cssText).toContain('url("/games/demon-castle-shift/bg-castle-hall.jpg")');
  });

  it("regenerates freshly randomized, solvable campaign stage variants on retry after defense failure", async () => {
    for (let idx = 0; idx < CAMPAIGN_STAGES.length; idx++) {
      const base = CAMPAIGN_STAGES[idx];
      const retry1 = generateRetryCampaignStage(idx, 1);
      const retry2 = generateRetryCampaignStage(idx, 2);

      expect(retry1.id).toBe(base.id);
      expect(retry1.weekNumber).toBe(base.weekNumber);
      expect(retry1.numDays).toBe(base.numDays);
      expect(retry1.availableMonsters.length).toBe(base.availableMonsters.length);

      const res1 = await solveOptimalSchedule(retry1);
      expect(res1.status).toBe("Optimal");
      expect(res1.verified).toBe(true);

      const res2 = await solveOptimalSchedule(retry2);
      expect(res2.status).toBe("Optimal");
      expect(res2.verified).toBe(true);

      // Verify retry1 and retry2 are not identical (different roster or different requirement powers)
      const sig1 = `${retry1.availableMonsters.join(",")}:${retry1.requirements.map((r) => r.requiredPower).join(",")}`;
      const sig2 = `${retry2.availableMonsters.join(",")}:${retry2.requirements.map((r) => r.requiredPower).join(",")}`;
      expect(sig1).not.toBe(sig2);
    }

    // Verify generateVerifiedStageWithHighs automatically skips an infeasible candidate and finds an Optimal one
    let attemptsCalled = 0;
    const { stage: verifiedStage, optimalResult } = await generateVerifiedStageWithHighs((attempt) => {
      attemptsCalled++;
      const cand = generateRetryCampaignStage(0, attempt + 1);
      if (attempt === 0) {
        // Deliberately make attempt 0 infeasible (impossible requiredPower = 9999)
        return {
          ...cand,
          requirements: cand.requirements.map((r, i) => (i === 0 ? { ...r, requiredPower: 9999 } : r)),
        };
      }
      return cand;
    });
    expect(attemptsCalled).toBe(2);
    expect(optimalResult.status).toBe("Optimal");
    expect(optimalResult.verified).toBe(true);
    expect(evaluateSchedule(verifiedStage, optimalResult.optimalSchedule).isValid).toBe(true);
  });

  it("preserves failed-attempt history across stage reloads so adaptive difficulty applies retry penalties", async () => {
    resetSaveDataForTest();
    await loadCampaignStage(0, false);
    expect(getActiveStageStateForTest().failedAttemptsThisStage).toBe(0);

    // Breach 1 -> return to title and reload stage 1
    recordStageBreachFailure();
    expect(getActiveStageStateForTest().saveData.stageRetryCounts["week-1"]).toBe(1);
    await loadCampaignStage(0, false);
    expect(getActiveStageStateForTest().failedAttemptsThisStage).toBe(1);

    // Breach 2 -> return to title and reload stage 1
    recordStageBreachFailure();
    expect(getActiveStageStateForTest().saveData.stageRetryCounts["week-1"]).toBe(2);
    await loadCampaignStage(0, false);
    expect(getActiveStageStateForTest().failedAttemptsThisStage).toBe(2);

    // Clear stage 1 on the third attempt -> StagePlayRecord must retain failedAttempts: 2
    recordStageVictory(1, 1);
    const { saveData } = getActiveStageStateForTest();
    expect(saveData.playHistory.length).toBe(1);
    expect(saveData.playHistory[0].weekNumber).toBe(1);
    expect(saveData.playHistory[0].failedAttempts).toBe(2);
    expect(saveData.stageFailedAttempts["week-1"]).toBe(0);

    // Subsequent replay of cleared stage 1 starts with 0 pending failures while keeping retry seed count
    await loadCampaignStage(0, false);
    expect(getActiveStageStateForTest().failedAttemptsThisStage).toBe(0);
    expect(getActiveStageStateForTest().saveData.stageRetryCounts["week-1"]).toBe(2);
    expect(isEndlessModeUnlocked()).toBe(false);

    // Clearing stage 5 (index 4) unlocks week 6 endless mode
    await loadCampaignStage(4, false);
    recordStageVictory(1, 1);
    expect(getActiveStageStateForTest().saveData.highestUnlockedWeek).toBe(6);
    expect(isEndlessModeUnlocked()).toBe(true);
  });

  it("discards stale asynchronous stage loads when another stage is selected before verification finishes", async () => {
    resetSaveDataForTest();
    await loadCampaignStage(0, false);
    // Mark week-1 as having a retry so loadCampaignStage(0) awaits generateVerifiedStageWithHighs
    recordStageBreachFailure();

    // Start an async retry load for week-1 (or endless week-6) and immediately select week-2 before it completes
    const staleEndlessLoad = loadEndlessStage(6, false);
    const newerCampaignLoad = loadCampaignStage(1, false);
    await Promise.all([staleEndlessLoad, newerCampaignLoad]);

    const state = getActiveStageStateForTest();
    expect(state.currentStageIndex).toBe(1);
    expect(state.currentStage.id).toBe("week-2");
  });

  it("verifies mobile layout resilience: 100dvh, safe-area-insets, sticky table column, and accessible touch targets (Issue #123)", () => {
    const cssPath = resolve(__dirname, "../examples/web-demo/games/demon-castle-shift/style.css");
    const css = readFileSync(cssPath, "utf-8");

    // 1. Dynamic viewport units (100dvh) for mobile browser address bars
    expect(css).toContain("min-height: 100dvh;");
    expect(css).toContain("height: 100dvh;");

    // 2. Safe area inset handling for bottom toolbars and gestures
    expect(css).toContain("env(safe-area-inset-bottom)");
    expect(css).toMatch(/\.rpg-dialogue-dock\s*\{[^}]*bottom:\s*max\([^;]*env\(safe-area-inset-bottom\)/s);

    // 3. Shift matrix horizontal scroll & sticky first column
    expect(css).toContain("border-collapse: separate;");
    expect(css).toMatch(/\.shift-matrix thead th\.col-monster\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0;/s);
    expect(css).toMatch(/\.raid-row th\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0;/s);
    expect(css).toMatch(/\.monster-row-th\s*\{[^}]*position:\s*sticky;[^}]*left:\s*0;/s);

    // 4. Mobile media query (@media (max-width: 768px)) with touch target size >= 44x44px and bottom clearance
    const mobile768BlockMatch = css.match(/@media\s*\(max-width:\s*768px\)\s*\{([\s\S]*?)\n\}\n\n@media/);
    expect(mobile768BlockMatch).toBeTruthy();
    const mobile768Block = mobile768BlockMatch![1];
    expect(mobile768Block).toMatch(/\.shift-btn\s*\{[^}]*min-height:\s*44px;/);
    expect(mobile768Block).toMatch(/\.shift-btn\s*\{[^}]*min-width:\s*44px;/);
    expect(mobile768Block).toMatch(/\.board-container\s*\{[^}]*padding-bottom:\s*5rem;/);
    expect(mobile768Block).toMatch(/\.shift-matrix thead th\.col-monster\s*\{[^}]*width:\s*168px;/);
  });

  it("verifies mobile smartphone adaptations across title, navigation, modals, and battle scenes", () => {
    const cssPath = resolve(__dirname, "../examples/web-demo/games/demon-castle-shift/style.css");
    const css = readFileSync(cssPath, "utf-8");
    const htmlPath = resolve(__dirname, "../examples/web-demo/games/demon-castle-shift/index.html");
    const html = readFileSync(htmlPath, "utf-8");

    // 1. General dialog viewport containment & scrollability
    expect(css).toMatch(/\.game-dialog\s*\{[^}]*max-height:\s*90dvh;/);
    expect(css).toMatch(/\.game-dialog\s*\{[^}]*overflow-y:\s*auto;/);

    // 2. Audio button HTML template contains short & extra spans for responsive display
    expect(html).toContain('class="btn-audio-short"');
    expect(html).toContain('class="btn-audio-extra"');

    // 3. Behavioral UI test for syncAudioButtonUi() DOM transformation & aria-pressed synchronization
    const originalDocument = globalThis.document;
    try {
      type MockBtn = {
        attributes: Record<string, string>;
        innerHTML: string;
        setAttribute: (k: string, v: string) => void;
        getAttribute: (k: string) => string | undefined;
      };
      const mockButtons: MockBtn[] = [
        {
          attributes: { "data-bgm-toggle": "", "aria-pressed": "false" },
          innerHTML: "",
          setAttribute(k, v) { this.attributes[k] = String(v); },
          getAttribute(k) { return this.attributes[k]; },
        },
      ];
      // Synthetic DOM node matching [data-bgm-toggle] (justified test mock per AGENTS.md Section 4.B & 4.C)
      globalThis.document = {
        querySelectorAll: (sel: string) => (sel === "[data-bgm-toggle]" ? mockButtons : []),
      } as unknown as Document;

      syncAudioButtonUi();
      expect(mockButtons[0].getAttribute("aria-pressed")).toBe("false");
      expect(mockButtons[0].innerHTML).toContain('class="btn-audio-short"');
      expect(mockButtons[0].innerHTML).toContain('class="btn-audio-extra"');
      expect(mockButtons[0].innerHTML).toContain("🔇 BGM: OFF");
      expect(mockButtons[0].innerHTML).toContain("(Click for Music)");
    } finally {
      globalThis.document = originalDocument;
    }

    // 4. Mobile override precedence over base declarations in CSS cascade
    // Desktop layout (1200px) preserves multi-column, wide modal and full button widths
    expect(resolveEffectiveStyle(css, ".grimoire-pages-grid", "grid-template-columns", 1200)).toBe("repeat(2, minmax(0, 1fr))");
    expect(resolveEffectiveStyle(css, ".battle-cutin-versus", "grid-template-columns", 1200)).toBe("1fr auto 1fr");
    expect(resolveEffectiveStyle(css, ".op-climax-btn", "min-width", 1200)).toBe("280px");
    expect(resolveEffectiveStyle(css, ".op-climax-btn", "pointer-events", 1200)).toBe("auto");
    expect(resolveEffectiveStyle(css, ".op-climax-overlay", "z-index", 1200)).toBe("20");
    expect(resolveEffectiveStyle(css, ".op-climax-overlay", "pointer-events", 1200)).toBe("none");
    expect(resolveEffectiveStyle(css, ".op-floating-controls", "z-index", 1200)).toBe("30");
    expect(resolveEffectiveStyle(css, ".op-letterbox-bottom", "pointer-events", 1200)).toBe("none");
    expect(resolveEffectiveStyle(css, ".op-letterbox-bottom button", "pointer-events", 1200)).toBe("auto");
    expect(resolveEffectiveStyle(css, ".battle-live-stage", "min-height", 1200)).toBe("clamp(390px, 60vh, 560px)");
    expect(resolveEffectiveStyle(css, ".shift-matrix thead th.col-monster", "width", 1200)).toBe("240px");

    // Tablet / Smartphone layout (768px): overrides base styles cleanly
    expect(resolveEffectiveStyle(css, ".grimoire-pages-grid", "grid-template-columns", 768)).toBe("1fr");
    expect(resolveEffectiveStyle(css, ".battle-cutin-versus", "grid-template-columns", 768)).toBe("1fr");
    expect(resolveEffectiveStyle(css, ".op-climax-btn", "min-width", 768)).toBe("0");
    expect(resolveEffectiveStyle(css, ".op-climax-btn", "width", 768)).toBe("100%");
    expect(resolveEffectiveStyle(css, ".battle-live-stage", "min-height", 768)).toBe("clamp(320px, 48vh, 460px)");
    expect(resolveEffectiveStyle(css, ".btn-title-primary", "width", 768)).toBe("100%");
    expect(resolveEffectiveStyle(css, ".btn-title-primary", "min-width", 768)).toBe("0");
    expect(resolveEffectiveStyle(css, ".stage-progress-nav", "overflow-x", 768)).toBe("auto");
    expect(resolveEffectiveStyle(css, ".btn-audio .btn-audio-extra", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".shift-matrix thead th.col-monster", "width", 768)).toBe("168px");
    expect(resolveEffectiveStyle(css, ".shift-btn", "min-width", 768)).toBe("44px");

    // Fullscreen scenes (opening movie, prologue VN & live battle) preserve full viewport coverage on mobile
    expect(resolveEffectiveStyle(css, ".op-movie-dialog", "max-height", 768)).toBe("100dvh");
    expect(resolveEffectiveStyle(css, ".op-movie-dialog", "max-width", 768)).toBe("100vw");
    expect(resolveEffectiveStyle(css, ".prologue-vn-dialog", "max-height", 768)).toBe("100dvh");
    expect(resolveEffectiveStyle(css, ".prologue-vn-dialog", "max-width", 768)).toBe("100vw");
    expect(resolveEffectiveStyle(css, ".result-dialog.is-fullscreen-battle", "max-height", 768)).toBe("100dvh");
    expect(resolveEffectiveStyle(css, ".result-dialog.is-fullscreen-battle", "max-width", 768)).toBe("100vw");

    // Ordinary modal dialogs are bounded to 96vw and 90dvh
    expect(resolveEffectiveStyle(css, ".game-dialog:not(.op-movie-dialog):not(.prologue-vn-dialog):not(.is-fullscreen-battle)", "max-height", 768)).toBe("90dvh");
    expect(resolveEffectiveStyle(css, ".game-dialog:not(.op-movie-dialog):not(.prologue-vn-dialog):not(.is-fullscreen-battle)", "width", 768)).toBe("min(96vw, 760px)");

    // Ultra-narrow mobile viewport (420px): further tightens matrix columns and touch target minimums
    expect(resolveEffectiveStyle(css, ".shift-matrix thead th.col-monster", "width", 420)).toBe("90px");
    expect(resolveEffectiveStyle(css, ".shift-btn", "min-width", 420)).toBe("42px");

    // 6. Explicit stylesheet order assertion guaranteeing media query overrides appear strictly after base rules
    const mq768Index = css.lastIndexOf("@media (max-width: 768px)");
    const mq420Index = css.lastIndexOf("@media (max-width: 420px)");
    expect(mq768Index).toBeGreaterThan(0);
    expect(mq420Index).toBeGreaterThan(mq768Index);

    const baseSelectors = [
      ".op-climax-btn",
      ".battle-live-stage",
      ".grimoire-pages-grid",
      ".battle-cutin-versus",
      ".result-hero-actions",
      ".btn-title-primary",
      ".stage-progress-nav",
    ];
    for (const sel of baseSelectors) {
      const baseIndex = css.indexOf(sel);
      expect(baseIndex).toBeGreaterThanOrEqual(0);
      expect(baseIndex).toBeLessThan(mq768Index);
    }
  });

  it("verifies enhanced smartphone responsiveness: fixed dock, opaque battle screen, compact 420px columns, and touch targets", () => {
    const cssPath = resolve(__dirname, "../examples/web-demo/games/demon-castle-shift/style.css");
    const css = readFileSync(cssPath, "utf-8");

    // 1. Fixed dialogue dock on mobile (≤768px) so it stays anchored above safe area
    expect(resolveEffectiveStyle(css, ".rpg-dialogue-dock", "position", 768)).toBe("fixed");
    expect(resolveEffectiveStyle(css, ".rpg-dialogue-dock", "position", 420)).toBe("fixed");

    // 2. Fullscreen battle dialog has opaque background-color fallback to prevent bleed-through
    expect(css).toMatch(/\.result-dialog\.is-fullscreen-battle\s*\{[^}]*background-color:\s*(?:var\(--bg-deep\)|#0d0915);/);

    // 3. Compact matrix first column on ultra-narrow phones (420px) to allow full 5-day week visibility without scroll
    expect(resolveEffectiveStyle(css, ".shift-matrix thead th.col-monster", "width", 420)).toBe("90px");
    expect(resolveEffectiveStyle(css, ".raid-row th", "width", 420)).toBe("90px");
    expect(resolveEffectiveStyle(css, ".monster-row-th", "width", 420)).toBe("90px");

    // 4. Tutorial callout bubble conforms to cell width on mobile without clipping
    expect(resolveEffectiveStyle(css, ".tutorial-callout-bubble", "max-width", 768)).toBe("100%");

    // 5. Touch target minimum heights for navigation, language, and modal close buttons
    expect(resolveEffectiveStyle(css, ".lang-btn", "min-height", 768)).toBe("34px");
    expect(resolveEffectiveStyle(css, ".stage-pill-btn", "min-height", 768)).toBe("34px");
    expect(resolveEffectiveStyle(css, ".grimoire-close-btn", "min-height", 768)).toBe("36px");

    // 6. Stage pill endless difficulty badge is hidden on mobile to avoid 200px+ button blowout
    expect(resolveEffectiveStyle(css, ".stage-pill-diff", "display", 768)).toBe("none");

    // 7. Mobile 1-cell cycle toggle button vs desktop 3-button group
    expect(resolveEffectiveStyle(css, ".shift-cycle-btn", "display", 1024)).toBe("none");
    expect(resolveEffectiveStyle(css, ".shift-btn-group", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".shift-cycle-btn", "display", 768)).toBe("flex");
    expect(resolveEffectiveStyle(css, ".shift-cycle-btn", "min-height", 768)).toBe("44px");

    // 8. Zero-scroll table elasticity: desktop has 620px min-width, mobile resets to 0
    expect(resolveEffectiveStyle(css, ".shift-matrix", "min-width", 1024)).toBe("620px");
    expect(resolveEffectiveStyle(css, ".shift-matrix", "min-width", 768)).toBe("0");

    // 9. Slim first column on narrow phones (420px) to allow full 5-day week visibility without scroll
    expect(resolveEffectiveStyle(css, ".shift-matrix thead th.col-monster", "width", 420)).toBe("90px");
    expect(resolveEffectiveStyle(css, ".raid-row th", "width", 420)).toBe("90px");
    expect(resolveEffectiveStyle(css, ".monster-row-th", "width", 420)).toBe("90px");

    // 10. Raid row minimalism on mobile: hides verbose enemy title and switches to concise numeric pills
    expect(resolveEffectiveStyle(css, ".raid-enemy-title", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".raid-label-mobile", "display", 1024)).toBe("none");
    expect(resolveEffectiveStyle(css, ".raid-label-desktop", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".meter-text-mobile", "display", 1024)).toBe("none");
    expect(resolveEffectiveStyle(css, ".meter-text-desktop", "display", 768)).toBe("none");

    // 11. Vertical stacking of day/night powers on mobile to fit comfortably in 90px first column
    expect(resolveEffectiveStyle(css, ".monster-power-compare", "flex-direction", 768)).toBe("column");
    expect(resolveEffectiveStyle(css, ".monster-power-compare", "flex-direction", 420)).toBe("column");

    // 12. Mobile topbar decluttering: hide lang switch & persistent chrome during game, move synergies to modal
    expect(resolveEffectiveStyle(css, ".game-topbar .lang-switch", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".desktop-only-cluster", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".desktop-only-controls", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".mobile-topbar-cluster", "display", 768)).toBe("flex");
    expect(resolveEffectiveStyle(css, ".mobile-topbar-cluster", "display", 1024)).toBe("none");
    expect(resolveEffectiveStyle(css, ".pair-bonus-strip", "display", 768)).toBe("none");

    // 13. Mobile shift cell top-alignment and compact note badges to prevent vertical button offset
    expect(resolveEffectiveStyle(css, ".shift-cell", "vertical-align", 768)).toBe("top");
    expect(resolveEffectiveStyle(css, ".locked-off-desktop", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".locked-off-mobile", "display", 1024)).toBe("none");
    expect(resolveEffectiveStyle(css, ".cell-note-desktop", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".cell-note-mobile", "display", 1024)).toBe("none");

    // 14. Mobile battle HUD decluttering and compact topbar (Issue with skip guidance popup & button clipping)
    expect(resolveEffectiveStyle(css, ".battle-fs-topbar", "flex-wrap", 768)).toBe("nowrap");
    expect(resolveEffectiveStyle(css, ".salamander-emblem", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".salamander-status-sub", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".hp-label-desktop", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".hp-label-mobile", "display", 1024)).toBe("none");
    expect(resolveEffectiveStyle(css, ".battle-btn-desktop", "display", 768)).toBe("none");
    expect(resolveEffectiveStyle(css, ".battle-btn-mobile", "display", 1024)).toBe("none");

    // 15. Accessible touch target and vertical containment for battle proceed buttons on mobile
    expect(resolveEffectiveStyle(css, ".btn-battle-proceed", "min-height", 768)).toBe("44px");

    // 16. Prominent golden primary CTA for next stage transition on victory screen
    expect(resolveEffectiveStyle(css, ".result-primary-cta", "min-height", 768)).toBe("52px");
    expect(resolveEffectiveStyle(css, ".result-primary-cta", "border-color", 768)).toBe("#fde68a");
  });

  it("cycles shift states on mobile 1-cell toggle button correctly (off -> day -> night -> off)", () => {
    // Normal cycle
    expect(getNextCycleShift("off", false)).toBe("day");
    expect(getNextCycleShift("day", false)).toBe("night");
    expect(getNextCycleShift("night", false)).toBe("off");

    // Full moon forbidden cycle (skips night)
    expect(getNextCycleShift("off", true)).toBe("day");
    expect(getNextCycleShift("day", true)).toBe("off");
    expect(getNextCycleShift("night", true)).toBe("off");
  });

  it("detects saved player progress to skip title and movie when resuming by default", () => {
    const emptySave: SaveData = {
      unlockedStageIndex: 0,
      highestUnlockedWeek: 1,
      clearedRanks: {},
      playHistory: [],
      stageRetryCounts: {},
      stageFailedAttempts: {},
      unlockAllDemo: false,
      openingMovieSeen: false,
    };
    expect(hasSavedProgress(emptySave)).toBe(false);

    const clearedWeek1Save: SaveData = {
      ...emptySave,
      unlockedStageIndex: 1,
      highestUnlockedWeek: 2,
      clearedRanks: { "week-1": "S" },
      playHistory: [
        {
          weekNumber: 1,
          rank: "S",
          scoreRatio: 1.0,
          hintsUsed: 0,
          failedAttempts: 0,
        },
      ],
      openingMovieSeen: true,
    };
    expect(hasSavedProgress(clearedWeek1Save)).toBe(true);

    const movieOnlySave: SaveData = {
      ...emptySave,
      openingMovieSeen: true,
    };
    expect(hasSavedProgress(movieOnlySave)).toBe(true);

    const endlessSave: SaveData = {
      ...emptySave,
      highestUnlockedWeek: 6,
    };
    expect(hasSavedProgress(endlessSave)).toBe(true);
  });

  it("localizes enemy names and quotes across all campaign requirements for Japanese and Chinese locales", () => {
    for (const stage of CAMPAIGN_STAGES) {
      for (const req of stage.requirements) {
        const enReq = getRequirementLocalized(req, "en");
        expect(enReq.enemyName).toBe(req.enemyName);
        expect(enReq.enemyQuote).toBe(req.enemyQuote);

        const jaReq = getRequirementLocalized(req, "ja");
        expect(jaReq.enemyName).not.toBe(req.enemyName);
        expect(jaReq.enemyName.length).toBeGreaterThan(0);
        expect(jaReq.enemyQuote).not.toBe(req.enemyQuote);
        expect((jaReq.enemyQuote ?? "").length).toBeGreaterThan(0);

        const zhReq = getRequirementLocalized(req, "zh");
        expect(zhReq.enemyName).not.toBe(req.enemyName);
        expect(zhReq.enemyName.length).toBeGreaterThan(0);
        expect(zhReq.enemyQuote).not.toBe(req.enemyQuote);
        expect((zhReq.enemyQuote ?? "").length).toBeGreaterThan(0);
      }
    }
  });

  it("localizes monster profiles, pair relations, requested day-off reasons, tutorial steps, and calendar era without mixed-language bleed-through", () => {
    const kanaRegex = /[\u3040-\u309F\u30A1-\u30FA\u30FC-\u30FF]/;

    // 1. Lilith profile
    const lilithEn = getLilithProfileLocalized("en");
    const lilithJa = getLilithProfileLocalized("ja");
    const lilithZh = getLilithProfileLocalized("zh");
    expect(lilithJa.name).not.toBe(lilithEn.name);
    expect(lilithJa.title).not.toBe(lilithEn.title);
    expect(lilithJa.defaultQuote).not.toBe(lilithEn.defaultQuote);
    expect(lilithZh.name).not.toBe(lilithEn.name);
    expect(lilithZh.title).not.toBe(lilithEn.title);

    // 2. All 20 monster profiles
    for (const mId of ALL_MONSTER_IDS) {
      const mEn = getMonsterLocalized(mId, "en");
      const mJa = getMonsterLocalized(mId, "ja");
      const mZh = getMonsterLocalized(mId, "zh");

      expect(mJa.name).not.toBe(mEn.name);
      expect(mJa.title).not.toBe(mEn.title);
      expect(mJa.race).not.toBe(mEn.race);
      expect(mJa.usualPost).not.toBe(mEn.usualPost);
      expect(mJa.traitTitle).not.toBe(mEn.traitTitle);
      expect(mJa.traitSummary).not.toBe(mEn.traitSummary);
      expect(mJa.quotes.intro).not.toBe(mEn.quotes.intro);
      expect(mJa.quotes.dayAssign).not.toBe(mEn.quotes.dayAssign);
      expect(mJa.quotes.nightAssign).not.toBe(mEn.quotes.nightAssign);
      expect(mJa.quotes.offAssign).not.toBe(mEn.quotes.offAssign);
      expect(mJa.quotes.happy).not.toBe(mEn.quotes.happy);
      expect(mJa.quotes.angry).not.toBe(mEn.quotes.angry);
      expect(mJa.traitTitle).not.toContain("Night Specialist");
      expect(mJa.usualPost).not.toContain("Main Gate");

      expect(mZh.name).not.toBe(mEn.name);
      expect(mZh.traitTitle).not.toBe(mEn.traitTitle);
      expect(mZh.traitSummary).not.toBe(mEn.traitSummary);
    }

    // 3. All pair relations (both title and description)
    for (const rel of ALL_PAIR_RELATIONS) {
      const rEn = getRelationLocalized(rel, "en");
      const rJa = getRelationLocalized(rel, "ja");
      const rZh = getRelationLocalized(rel, "zh");

      expect(rEn.title).toBe(rel.title);
      expect(rEn.description).toBe(rel.description);
      expect(rJa.title).not.toBe(rEn.title);
      expect(rJa.description).not.toBe(rEn.description);
      expect(rZh.title).not.toBe(rEn.title);
      expect(rZh.description).not.toBe(rEn.description);
    }

    // 4. Requested day-off reasons (both 2-arg and 3-arg signatures, static & dynamic endless post reasons)
    for (const stage of CAMPAIGN_STAGES) {
      for (const reqOff of stage.requestedDaysOff) {
        const jaReason2 = getRequestedOffReasonLocalized(reqOff.reason, "ja");
        const jaReason3 = getRequestedOffReasonLocalized(reqOff.reason, reqOff.monsterId, "ja");
        const zhReason3 = getRequestedOffReasonLocalized(reqOff.reason, reqOff.monsterId, "zh");
        const enReason3 = getRequestedOffReasonLocalized(reqOff.reason, reqOff.monsterId, "en");

        expect(enReason3).toBe(reqOff.reason);
        expect(jaReason2).not.toBe(reqOff.reason);
        expect(jaReason3).toBe(jaReason2);
        expect(zhReason3).not.toBe(reqOff.reason);
      }
    }
    const dynEn = getRequestedOffReasonLocalized("Main Gate Duty / Rest", "drago", "en");
    const dynJa3 = getRequestedOffReasonLocalized("Main Gate Duty / Rest", "drago", "ja");
    const dynJa2 = getRequestedOffReasonLocalized("Main Gate Duty / Rest", "ja");
    const dynZh3 = getRequestedOffReasonLocalized("Main Gate Duty / Rest", "drago", "zh");
    expect(dynEn).toBe("Main Gate Duty / Rest");
    expect(dynJa3).not.toContain("Main Gate");
    expect(dynJa2).toBe(dynJa3);
    expect(dynZh3).not.toContain("Main Gate");

    // 5. Tutorial steps (both 2-arg and 3-arg signatures; no Japanese Kana in EN or ZH)
    const week1Steps = CAMPAIGN_STAGES[0].tutorialSteps ?? [];
    expect(week1Steps.length).toBeGreaterThan(0);
    week1Steps.forEach((step, idx) => {
      const tEn2 = getTutorialStepLocalized(step, "en");
      const tEn3 = getTutorialStepLocalized(step, idx, "en");
      const tJa2 = getTutorialStepLocalized(step, "ja");
      const tJa3 = getTutorialStepLocalized(step, idx, "ja");
      const tZh2 = getTutorialStepLocalized(step, "zh");
      const tZh3 = getTutorialStepLocalized(step, idx, "zh");

      expect(tEn2).toEqual(tEn3);
      expect(tJa2).toEqual(tJa3);
      expect(tZh2).toEqual(tZh3);

      expect(kanaRegex.test(tEn3.shortCallout)).toBe(false);
      expect(kanaRegex.test(tEn3.instruction)).toBe(false);
      expect(kanaRegex.test(tZh3.shortCallout)).toBe(false);
      expect(kanaRegex.test(tZh3.instruction)).toBe(false);
      expect(tJa3.shortCallout).not.toBe(tEn3.shortCallout);
      expect(tJa3.instruction).not.toBe(tEn3.instruction);
      expect(tZh3.shortCallout).not.toBe(tEn3.shortCallout);
      expect(tZh3.instruction).not.toBe(tEn3.instruction);
    });

    // 6. Calendar era formatting and stage localization (including clearQuotes and retry stages)
    const refDate = new Date(2026, 10, 1);
    const calEn = formatCastleCalendarMonthLocalized(1, true, "en", refDate);
    const calJa = formatCastleCalendarMonthLocalized(1, true, "ja", refDate);
    const calZh = formatCastleCalendarMonthLocalized(1, true, "zh", refDate);
    expect(calEn).toContain("Star-Moon Era");
    expect(calJa).not.toContain("Star-Moon Era");
    expect(calZh).not.toContain("Star-Moon Era");

    for (const stage of CAMPAIGN_STAGES) {
      const sEn = getStageLocalized(stage, "en");
      const sJa = getStageLocalized(stage, "ja");
      const sZh = getStageLocalized(stage, "zh");
      expect(sJa.title).not.toBe(sEn.title);
      expect(sZh.title).not.toBe(sEn.title);
      for (const mId of Object.keys(stage.clearQuotes ?? {})) {
        const key = mId as (typeof ALL_MONSTER_IDS)[number];
        expect(sJa.clearQuotes?.[key]).toBeTruthy();
        expect(sJa.clearQuotes?.[key]).not.toBe(sEn.clearQuotes?.[key]);
        expect(sZh.clearQuotes?.[key]).toBeTruthy();
        expect(sZh.clearQuotes?.[key]).not.toBe(sEn.clearQuotes?.[key]);
      }
    }

    const retryStage = generateRetryCampaignStage(0, 1);
    const retryJa = getStageLocalized(retryStage, "ja");
    expect(retryJa.subtitle).not.toContain("New Lineup");

    expect(getOpeningMovieCutsLocalized("en").length).toBeGreaterThanOrEqual(4);
    expect(getOpeningMovieCutsLocalized("zh").length).toBeGreaterThanOrEqual(4);
    expect(getPrologueSlidesLocalized("en")).toHaveLength(3);
    expect(getPrologueSlidesLocalized("zh")).toHaveLength(3);
    expect(getDayLabel(0, "zh")).toBe("周一");
  });

  it("switches static UI buttons, tooltips, aria-labels, wax seals, and #stage-heading to en and zh", async () => {
    interface MockElement {
      id: string;
      textContent: string;
      innerHTML: string;
      title: string;
      hidden: boolean;
      open: boolean;
      dataset: Record<string, string>;
      classList: {
        toggle: () => void;
        add: () => void;
        remove: () => void;
      };
      setAttribute: (attr: string, val: string) => void;
      getAttribute: (attr: string) => string | null;
      appendChild: () => void;
    }

    const castleHtml = readFileSync(
      resolve(__dirname, "../examples/web-demo/games/demon-castle-shift/index.html"),
      "utf8"
    );
    const byId = new Map<string, MockElement>();
    const allElements: MockElement[] = [];
    const langBtns: MockElement[] = [];
    const waxSeals: MockElement[] = [];
    const closeBtns: MockElement[] = [];
    const bgmBtns: MockElement[] = [];
    const conditionRows: MockElement[] = [];
    const dialogueDocks: MockElement[] = [];
    const logoImgs: MockElement[] = [];

    for (const match of castleHtml.matchAll(/<([a-zA-Z0-9-]+)\b([^>]*)>/g)) {
      const attrs = new Map<string, string>();
      for (const attrMatch of match[2].matchAll(/([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g)) {
        attrs.set(attrMatch[1], attrMatch[2] ?? "");
      }
      const id = attrs.get("id") ?? "";
      const clsList = (attrs.get("class") ?? "").split(/\s+/);
      const hasWaxSeal = clsList.includes("grimoire-wax-seal");
      const hasConditionRow = clsList.includes("condition-summary-row");
      const hasDialogueDock = clsList.includes("rpg-dialogue-dock");
      const hasLogoImg =
        clsList.includes("title-logo-img") || clsList.includes("op-climax-logo-img");
      const hasCloseDialog = attrs.has("data-close-dialog");
      const hasLangBtn = attrs.has("data-lang-btn");
      const hasBgmToggle = attrs.has("data-bgm-toggle");
      if (
        !id &&
        !hasWaxSeal &&
        !hasConditionRow &&
        !hasDialogueDock &&
        !hasLogoImg &&
        !hasCloseDialog &&
        !hasLangBtn &&
        !hasBgmToggle &&
        !attrs.has("aria-label") &&
        !attrs.has("title") &&
        !attrs.has("alt")
      ) {
        continue;
      }
      const el: MockElement = {
        id,
        textContent: "__JA_INITIAL__",
        innerHTML: "__JA_INITIAL__",
        title: attrs.get("title") ?? "",
        hidden: attrs.has("hidden"),
        open: false,
        dataset: hasLangBtn ? { langBtn: attrs.get("data-lang-btn") ?? "" } : {},
        classList: { toggle: () => {}, add: () => {}, remove: () => {} },
        setAttribute: (attr: string, val: string) => {
          attrs.set(attr, val);
        },
        getAttribute: (attr: string) => attrs.get(attr) ?? null,
        appendChild: () => {},
      };
      allElements.push(el);
      if (id) byId.set(id, el);
      if (hasWaxSeal) waxSeals.push(el);
      if (hasConditionRow) conditionRows.push(el);
      if (hasDialogueDock) dialogueDocks.push(el);
      if (hasLogoImg) logoImgs.push(el);
      if (hasCloseDialog) closeBtns.push(el);
      if (hasLangBtn) langBtns.push(el);
      if (hasBgmToggle) bgmBtns.push(el);
    }

    const castleDoc = {
      documentElement: { lang: "ja" },
      title: "",
      createElement: () => ({
        type: "",
        className: "",
        disabled: false,
        textContent: "",
        value: "",
        selected: false,
        dataset: {},
        classList: { toggle: () => {}, add: () => {}, remove: () => {} },
        addEventListener: () => {},
        appendChild: () => {},
      }),
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelectorAll: (selector: string) => {
        if (selector === "[data-lang-btn]") return langBtns;
        if (selector === ".grimoire-wax-seal") return waxSeals;
        if (selector === "[data-close-dialog]") return closeBtns;
        if (selector === "[data-bgm-toggle]") return bgmBtns;
        if (selector === ".condition-summary-row") return conditionRows;
        if (selector === ".rpg-dialogue-dock") return dialogueDocks;
        if (selector === ".title-logo-img, .op-climax-logo-img") return logoImgs;
        return [];
      },
    };

    const prevDocument = (globalThis as { document?: unknown }).document;
    try {
      (globalThis as { document?: unknown }).document = castleDoc;
      resetSaveDataForTest();
      await loadCampaignStage(0, false);

      switchCastleLanguage("en");
      expect(castleDoc.documentElement.lang).toBe("en");
      expect(castleDoc.title).toContain("Demon Castle 24h Guard Shift");
      expect(logoImgs.length).toBeGreaterThanOrEqual(1);
      for (const logo of logoImgs) {
        expect(logo.getAttribute("src")).toBe("./title-logo-en.png");
      }
      expect(byId.get("btn-title-start")?.textContent).toBe("Start New Game");
      expect(byId.get("btn-dispatch")?.textContent).toBe("⚔️ Guard with This Shift");
      expect(waxSeals.length).toBeGreaterThanOrEqual(1);
      for (const seal of waxSeals) {
        expect(seal.textContent).toBe("Seal");
      }
      expect(closeBtns.length).toBeGreaterThanOrEqual(3);
      for (const closeBtn of closeBtns) {
        expect(closeBtn.getAttribute("aria-label")).toBe("Close");
      }
      expect(conditionRows[0]?.getAttribute("aria-label")).toBe("Shift Goal Status");
      expect(dialogueDocks[0]?.getAttribute("aria-label")).toBe(
        "Dialogue Window and Dispatch Command"
      );
      expect(byId.get("stage-heading")?.textContent).toBe(
        getStageLocalized(CAMPAIGN_STAGES[0], "en").title
      );
      for (const el of allElements) {
        expect(el.getAttribute("aria-label") ?? "").not.toMatch(/[\u3040-\u309F\u30A0-\u30FF]/);
        expect(el.getAttribute("alt") ?? "").not.toMatch(/[\u3040-\u309F\u30A0-\u30FF]/);
        expect(el.title).not.toMatch(/[\u3040-\u309F\u30A0-\u30FF]/);
      }

      switchCastleLanguage("zh");
      expect(castleDoc.documentElement.lang).toBe("zh");
      expect(castleDoc.title).toContain("魔王城的24小时警备排班");
      for (const logo of logoImgs) {
        expect(logo.getAttribute("src")).toBe("./title-logo-zh.png");
      }
      expect(byId.get("btn-title-start")?.textContent).toBe("从头开始游玩");
      expect(byId.get("btn-dispatch")?.textContent).toBe("⚔️ 按此班表出击警备");
      for (const seal of waxSeals) {
        expect(seal.textContent).toBe("印");
      }
      for (const closeBtn of closeBtns) {
        expect(closeBtn.getAttribute("aria-label")).toBe("关闭");
      }
      expect(conditionRows[0]?.getAttribute("aria-label")).toBe("排班达成状况");
      expect(dialogueDocks[0]?.getAttribute("aria-label")).toBe("对话窗口与出击指令");
      expect(byId.get("stage-heading")?.textContent).toBe(
        getStageLocalized(CAMPAIGN_STAGES[0], "zh").title
      );
      for (const el of allElements) {
        expect(el.getAttribute("aria-label") ?? "").not.toMatch(/[\u3040-\u309F\u30A0-\u30FF]/);
        expect(el.getAttribute("alt") ?? "").not.toMatch(/[\u3040-\u309F\u30A0-\u30FF]/);
        expect(el.title).not.toMatch(/[\u3040-\u309F\u30A0-\u30FF]/);
      }

      await loadEndlessStage(6, false);
      switchCastleLanguage("en");
      expect(byId.get("stage-heading")?.textContent ?? "").toContain("(Difficulty: Standard (5 Guards))");
      switchCastleLanguage("zh");
      expect(byId.get("stage-heading")?.textContent ?? "").toContain("（难度：标准（5人值班））");
    } finally {
      switchCastleLanguage("ja");
      if (prevDocument === undefined) {
        delete (globalThis as { document?: unknown }).document;
      } else {
        (globalThis as { document?: unknown }).document = prevDocument;
      }
    }
  });

  it("refreshes open synergy and mobile menu dialogs on switchCastleLanguage and preserves stage selection handlers", async () => {
    interface MockButton {
      getAttribute: (attr: string) => string | null;
      addEventListener: (type: string, fn: () => void) => void;
      click: () => void;
    }

    interface MockEl {
      id: string;
      textContent: string;
      innerHTML: string;
      title: string;
      hidden: boolean;
      open: boolean;
      dataset: Record<string, string>;
      classList: {
        toggle: () => void;
        add: () => void;
        remove: () => void;
      };
      setAttribute: (attr: string, val: string) => void;
      removeAttribute: (attr: string) => void;
      getAttribute: (attr: string) => string | null;
      showModal: () => void;
      close: () => void;
      querySelectorAll: (selector: string) => MockButton[];
      querySelector: (selector: string) => MockButton | null;
    }

    const createChildButtonsFromHtml = (html: string): {
      stageButtons: MockButton[];
      randomButton: MockButton | null;
    } => {
      const stageButtons: MockButton[] = [];
      let randomButton: MockButton | null = null;
      const btnRegex = /<button\b([^>]*)>/gi;
      let match: RegExpExecArray | null;
      while ((match = btnRegex.exec(html)) !== null) {
        const attrRaw = match[1];
        const attrs = new Map<string, string>();
        const attrRegex = /([a-zA-Z0-9_-]+)(?:="([^"]*)")?/g;
        let am: RegExpExecArray | null;
        while ((am = attrRegex.exec(attrRaw)) !== null) {
          attrs.set(am[1], am[2] ?? "");
        }
        const clickHandlers: Array<() => void> = [];
        const btn: MockButton = {
          getAttribute: (name: string) => attrs.get(name) ?? null,
          addEventListener: (type: string, fn: () => void) => {
            if (type === "click") clickHandlers.push(fn);
          },
          click: () => {
            for (const fn of clickHandlers) fn();
          },
        };
        if (attrs.has("data-stage-index")) {
          stageButtons.push(btn);
        }
        if (attrs.has("data-stage-random")) {
          randomButton = btn;
        }
      }
      return { stageButtons, randomButton };
    };

    const htmlPath = resolve(__dirname, "../examples/web-demo/games/demon-castle-shift/index.html");
    const castleHtml = readFileSync(htmlPath, "utf-8");
    const byId = new Map<string, MockEl>();

    const makeMockEl = (id: string, initialAttrs = new Map<string, string>()): MockEl => {
      let currentHtml = "";
      let parsedChildren = { stageButtons: [] as MockButton[], randomButton: null as MockButton | null };
      const el: MockEl = {
        id,
        textContent: "",
        get innerHTML() {
          return currentHtml;
        },
        set innerHTML(val: string) {
          currentHtml = val;
          parsedChildren = createChildButtonsFromHtml(val);
        },
        title: initialAttrs.get("title") ?? "",
        hidden: initialAttrs.has("hidden"),
        open: false,
        dataset: {},
        classList: {
          toggle: () => {},
          add: () => {},
          remove: () => {},
        },
        setAttribute: (attr: string, val: string) => {
          initialAttrs.set(attr, val);
        },
        removeAttribute: (attr: string) => {
          initialAttrs.delete(attr);
        },
        getAttribute: (attr: string) => initialAttrs.get(attr) ?? null,
        showModal: () => {
          el.open = true;
        },
        close: () => {
          el.open = false;
        },
        querySelectorAll: (selector: string) => {
          if (selector === "[data-stage-index]") return parsedChildren.stageButtons;
          return [];
        },
        querySelector: (selector: string) => {
          if (selector === "[data-stage-random]") return parsedChildren.randomButton;
          return null;
        },
      };
      return el;
    };

    const tagRegex = /<([a-zA-Z0-9-]+)\b([^>]*?)>/g;
    let tm: RegExpExecArray | null;
    while ((tm = tagRegex.exec(castleHtml)) !== null) {
      const attrChunk = tm[2];
      const idMatch = /\bid="([^"]+)"/.exec(attrChunk);
      if (idMatch) {
        const id = idMatch[1];
        byId.set(id, makeMockEl(id));
      }
    }

    const mockDoc = {
      documentElement: { lang: "en" },
      title: "",
      getElementById: (id: string) => byId.get(id) ?? null,
      querySelectorAll: () => [],
    };

    const prevDocument = (globalThis as { document?: unknown }).document;
    const prevWindow = (globalThis as { window?: unknown }).window;
    try {
      (globalThis as { document?: unknown }).document = mockDoc;
      (globalThis as { window?: unknown }).window = {
        setInterval: () => 1,
        clearInterval: () => {},
      };

      resetSaveDataForTest();
      await loadCampaignStage(1, false); // week-2 (has synergy, clash, and requested day off)

      switchCastleLanguage("en");
      openSynergyDialog();
      const synergyDlg = byId.get("synergy-dialog")!;
      const synergyList = byId.get("synergy-dialog-list")!;
      const shiftTable = byId.get("shift-grid-table")!;
      expect(synergyDlg.open).toBe(true);

      const relSample = CAMPAIGN_STAGES[1].activeRelations[0];
      const relEn = getRelationLocalized(relSample, "en");
      const relJa = getRelationLocalized(relSample, "ja");
      const relZh = getRelationLocalized(relSample, "zh");
      const fenrirEn = getMonsterLocalized("fenrir", "en").name;
      const fenrirJa = getMonsterLocalized("fenrir", "ja").name;
      const fenrirZh = getMonsterLocalized("fenrir", "zh").name;

      expect(synergyList.innerHTML).toContain(fenrirEn);
      expect(synergyList.innerHTML).toContain(relEn.description);
      expect(shiftTable.innerHTML).toContain("Rest Day");

      // Switch to Japanese while synergy-dialog is open -> dialog & shift matrix update immediately
      switchCastleLanguage("ja");
      expect(synergyList.innerHTML).toContain(fenrirJa);
      expect(synergyList.innerHTML).toContain(relJa.description);
      expect(synergyList.innerHTML).not.toContain(relEn.description);
      expect(shiftTable.innerHTML).toContain(getRequestedOffReasonLocalized("Rest Day", "carmilla", "ja"));
      expect(shiftTable.innerHTML).not.toContain("Rest Day");

      // Switch to Chinese while synergy-dialog is open -> dialog & shift matrix update immediately
      switchCastleLanguage("zh");
      expect(synergyList.innerHTML).toContain(fenrirZh);
      expect(synergyList.innerHTML).toContain(relZh.description);
      expect(synergyList.innerHTML).not.toContain(relJa.description);
      expect(shiftTable.innerHTML).toContain(getRequestedOffReasonLocalized("Rest Day", "carmilla", "zh"));
      synergyDlg.close();

      // Open mobile-menu-dialog in English, then switch to Japanese and verify re-rendered stage nav & click handler
      switchCastleLanguage("en");
      openMobileMenuDialog();
      const mobileMenuDlg = byId.get("mobile-menu-dialog")!;
      const mobileStageNav = byId.get("mobile-stage-nav")!;
      expect(mobileMenuDlg.open).toBe(true);
      expect(mobileStageNav.innerHTML).toContain(formatCastleCalendarMonthLocalized(1, true, "en"));

      switchCastleLanguage("ja");
      expect(mobileStageNav.innerHTML).toContain(formatCastleCalendarMonthLocalized(1, true, "ja"));
      expect(mobileStageNav.innerHTML).not.toContain("Star-Moon Era");

      // Verify stage selection buttons in re-rendered mobile stage nav remain interactive
      const stageBtns = mobileStageNav.querySelectorAll("[data-stage-index]");
      expect(stageBtns.length).toBe(CAMPAIGN_STAGES.length);
      expect(getActiveStageStateForTest().currentStage.id).toBe("week-2");

      stageBtns[0].click();
      expect(mobileMenuDlg.open).toBe(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(getActiveStageStateForTest().currentStage.id).toBe("week-1");
      // Stage 1 tutorial callout in shift table is also rendered in Japanese (not English)
      expect(shiftTable.innerHTML).toContain(
        getTutorialStepLocalized(CAMPAIGN_STAGES[0].tutorialSteps![0], 0, "ja").shortCallout
      );
    } finally {
      (globalThis as { document?: unknown }).document = prevDocument;
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });

  it("throws when generateVerifiedStageWithHighs exhausts retries and returns null optimalScore when infeasible", async () => {
    const infeasibleStage = {
      ...CAMPAIGN_STAGES[0],
      requirements: CAMPAIGN_STAGES[0].requirements.map((r, i) =>
        i === 0 ? { ...r, requiredPower: 9999 } : r
      ),
    };

    const infeasibleResult = await solveOptimalSchedule(infeasibleStage);
    expect(infeasibleResult.status).toBe("Infeasible");
    expect(infeasibleResult.optimalScore).toBeNull();
    expect(infeasibleResult.verified).toBe(false);

    await expect(
      generateVerifiedStageWithHighs(() => infeasibleStage, 3)
    ).rejects.toThrow();
  });
});
