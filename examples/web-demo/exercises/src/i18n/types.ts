import type { Locale, Lp2dWidgetPreset, PartId, ProblemRole, VerdictStatus } from "../types.js";

export interface ExercisesUiStrings {
  brandTitle: string;
  brandSubtitle: string;
  aboutTitle: string;
  aboutBody: string;
  aboutPoints: Array<{ label: string; body: string }>;
  navDocs: string;
  navShowcase: string;
  navPlayground: string;
  backToMap: string;
  startFirstBtn: string;
  resumeBtn: (id: string) => string;
  progressLabel: (solved: number, total: number) => string;
  solvedBadge: string;
  unsolvedBadge: string;
  clearSolvedBtn: string;
  confirmClearSolved: string;
  clearThisSolvedBtn: string;
  clearThisSolvedLabel: string;
  sidebarTocLabel: string;
  overviewLink: string;
  guideLink: string;
  guideTitle: string;
  tutorialGroupTitle: string;
  mobileTocToggle: string;
  provenanceFootnote: string;
  difficultyLabel: (level: number) => string;
  estimatedMinutesLabel: (mins: number) => string;
  comingSoonBadge: string;
  chapterPrefix: (n: number) => string;
  roleLabels: Record<ProblemRole, string>;
  provenance: {
    generatedBy: string;
    reviewedBy: (handles: string[]) => string;
    legendUnreviewed: string;
    legendAction: string;
  };
  workspace: {
    jumpToEditorBtn: string;
    tocDrawerBtn: string;
    tocDrawerClose: string;
    statementTablistLabel: string;
    problemTab: string;
    editorialTab: string;
    reviewAction: string;
    discussionNote: string;
    discussionBtn: string;
  };
  tabs: {
    washi: string;
    pulp: string;
    tablistLabel: string;
    pythonLazyNote: string;
  };
  sections: {
    scenario: string;
    io: string;
    example: string;
    hintsTitle: string;
    hint1: string;
    hint2: string;
    formulation: string;
    editorialNotice: string;
  };
  editor: {
    workbenchTitle: string;
    eitherRuntimeHint: string;
    washiOnlyHint: string;
    label: string;
    runBtn: string;
    runningBtn: string;
    loadingPyodide: string;
    loadingHighspy: string;
    runningPython: string;
    resetBtn: string;
    solutionBtn: string;
    confirmSolution: string;
    shortcutHint: string;
  };
  results: {
    title: string;
    placeholder: string;
    verdicts: Record<VerdictStatus, string>;
    solverStatus: {
      infeasible: string;
      unbounded: string;
      notSolved: string;
      solverError: (status: string) => string;
    };
    caseLabel: (idx: number, name: string) => string;
    objectiveDiff: (yours: number, optimal: number) => string;
    metricsLine: (vars: number, constrs: number, ms: number | null) => string;
    previewLabel: string;
    lpPreviewLabel: string;
    consoleLabel: string;
    nextProblemBtn: (nextId: string) => string;
  };
  theme: {
    toggleLabel: string;
    switchToDark: string;
    switchToLight: string;
  };
  parts: Record<PartId, { kicker: string; title: string; description: string }>;
  learning: {
    goalLabel: string;
    takeawayLabel: string;
    readEditorialBtn: string;
  };
  lp2dWidget: {
    presets: Record<Lp2dWidgetPreset, { title: string; subtitle: string }>;
    axisC: string;
    axisL: string;
    legendFlour: string;
    legendButter: string;
    legendMinTotal: string;
    legendObjective: string;
    goals: Record<"max_profit" | "max_items" | "min_time", string>;
    goalLabels: { groupAria: string };
    varTypes: Record<"continuous" | "integer" | "binary", string>;
    varTypeLabels: { groupAria: string };
    brokenPresets: Record<"ac" | "violation" | "unbounded" | "infeasible", string>;
    brokenPresetAria: string;
    controls: {
      flourToggle: string;
      butterToggle: string;
      minTotalToggle: string;
      flourCap: string;
      butterCap: string;
      minTotal: string;
    };
    statusBadges: {
      AC: string;
      VIOLATION: string;
      UNBOUNDED: string;
      INFEASIBLE: string;
    };
    readout: {
      solutionLabel: string;
      profitLabel: string;
      itemsLabel: string;
      timeLabel: string;
      unboundedCoords: string;
      infeasibleCoords: string;
      unboundedCallout: string;
      infeasibleCallout: string;
      svgTitlePrefix: string;
      violationFlour: (used: string, cap: string) => string;
      violationButter: (used: string, cap: string) => string;
      violationMinTotal: (total: string, min: string) => string;
      reasonAc: string;
      reasonViolation: (details: string) => string;
      reasonUnbounded: string;
      reasonInfeasible: string;
      reasonBinaryAc: string;
      reasonIntegerAc: string;
    };
  };
  localeNames: Record<Locale, string>;
}
