import {
  ALL_STAFF_ATTRIBUTE_DEF,
  applyContractPresetToNurse,
  applyShiftTransitionToConfig,
  clearNurseContractFromState,
  CONTRACT_PRESETS,
  createDefaultShiftAliases,
  doesNurseMatchAttribute,
  doesNurseSatisfySkill,
  getEffectiveIncludedAliases,
  getJapaneseHolidayName,
  getShiftMeta,
  getShiftTransitionMatrix,
  getSkillMeta,
  reconcileCellRulesForPin,
  removeCustomShiftFromState,
  resolveDaysBySelector,
  SHIFT_META,
  type ActiveShiftCode,
  type AiShiftTrajectoryExport,
  type BuiltInShiftCode,
  type ConstraintMeta,
  type ContractPresetId,
  type CustomConstraintRule,
  type CustomShiftDef,
  type HolidayFilterMode,
  type MonthlyScheduleMap,
  type NurseProfile,
  type NurseScheduleConfig,
  type NurseSchedulingState,
  type PairRelation,
  type ScheduleEvaluationReport,
  type ShiftAliasDef,
  type ShiftCode,
  type ShiftPreference,
  type ShiftTransitionPolicy,
  type SkillDefinition,
  type TrajectoryTurnRecord,
  type WashiSolveOutcome,
} from "./types.js";
import { isBrowserWebWorkerAvailable } from "../../../../src/modeler/solvers/browser-worker.js";
import {
  getLocalizedNurseName,
  getLocalizedShiftMeta,
  getShiftCatalog,
  persistLocale,
  resolveCurrentLocale,
  WEEKDAY_SHORT_I18N,
  type Locale,
} from "./i18n.js";
import {
  createBlankNurseSchedulingState,
  createDefaultConfig,
  createDefaultSkillDefs,
  createDefaultStaffingRules,
  generateNurseSchedulingState,
  getDayOfWeek,
  injectConflictScenario,
  MAX_STAFF_COUNT,
  MIN_STAFF_COUNT,
  WEEKDAY_NAMES_JA,
} from "./generator.js";
import {
  exportNursesCsv,
  exportRelationsCsv,
  exportRequestsCsv,
  getSampleNursesCsv,
  getSampleRelationsCsv,
  getSampleRequestsCsv,
  parseNursesCsv,
  parseRelationsCsv,
  parseRequestsCsv,
  parseStrictInt,
  validateNurseDataset,
} from "./csv-handler.js";
import {
  diagnoseNurseScheduleWithHiGHS,
  evaluateNurseSchedule,
  generateWashiCodePreview,
  getPrevMonthTailWorkStreak,
  solveNurseScheduleWithWashi,
} from "./solver.js";
import {
  applyChatOperationsToState,
  checkGeminiNanoAvailability,
  createGeminiNanoManager,
  type GeminiNanoStatus,
} from "./nano-client.js";

let currentLocale: Locale = resolveCurrentLocale();

function updateLanguageButtonsUI(locale: Locale): void {
  document.querySelectorAll<HTMLButtonElement>("[data-lang-btn]").forEach((btn) => {
    const isTarget = btn.dataset.langBtn === locale;
    btn.classList.toggle("is-active", isTarget);
    btn.setAttribute("aria-pressed", isTarget ? "true" : "false");
  });
}

function applyLocale(locale: Locale): void {
  currentLocale = locale;
  persistLocale(locale);
  updateLanguageButtonsUI(locale);
  const cat = getShiftCatalog(locale);
  if (cat.ui) {
    document.title = cat.ui.title;
    const headerEl = document.querySelector(".demo-header-title");
    if (headerEl) headerEl.textContent = cat.ui.headerTitle;
    const tutBtn = document.getElementById("btn-toggle-tutorial");
    if (tutBtn) tutBtn.textContent = cat.ui.btnTutorial;
  }
  renderAllViews();
}

// Application State - Start with default 30 nurses and empty schedule until user clicks solve
let currentSeed = 202611;
let appState: NurseSchedulingState = generateNurseSchedulingState();
appState.customRules = createDefaultStaffingRules(30);
let currentSchedule: MonthlyScheduleMap | null = null;
let currentEvaluation: ScheduleEvaluationReport | null = null;
let lastSolveOutcome: WashiSolveOutcome | null = null;

// Pending CSV staging objects
let pendingCsvNurses: NurseProfile[] | null = null;
let pendingCsvRequests: ShiftPreference[] | null = null;
let pendingCsvRelations: PairRelation[] | null = null;
let pendingCsvNursesErrors: string[] = [];
let pendingCsvNursesWarnings: string[] = [];
let pendingCsvRequestsErrors: string[] = [];
let pendingCsvRequestsWarnings: string[] = [];
let pendingCsvRelationsErrors: string[] = [];
let pendingCsvRelationsWarnings: string[] = [];
let lastNanoInitError: string | null = null;

// Single-flight solver concurrency & cancellation state
let isSolving = false;
let pendingSolveRequested = false;
let activeSolveAbortController: AbortController | null = null;
let activeSolvePromise: Promise<WashiSolveOutcome | null> | null = null;
let activeChatAbortController: AbortController | null = null;
let selectedCellContext: { nurseId: string; day: number } | null = null;
let editingContractNurseId: string | null = null;

function isAutoSolveEnabled(): boolean {
  const el = document.getElementById("chk-auto-solve-on-chat") as HTMLInputElement | null;
  return Boolean(el?.checked);
}

function triggerAutoOptimizationIfNeeded(): void {
  if (isAutoSolveEnabled() && currentSchedule !== null) {
    void runWashiOptimization();
  }
}

const nanoManager = createGeminiNanoManager();
const trajectoryTurns: TrajectoryTurnRecord[] = [];

function buildTrajectoryExport(): AiShiftTrajectoryExport {
  return {
    exportedAt: new Date().toISOString(),
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "unknown",
    nanoStatus: nanoManager.getStatus(),
    turnCount: trajectoryTurns.length,
    currentStateSummary: {
      config: { ...appState.config },
      customShiftDefs: [...(appState.customShiftDefs ?? [])],
      customRules: [...appState.customRules],
    },
    turns: trajectoryTurns,
  };
}

function syncTrajectoryUI(): void {
  const payload = buildTrajectoryExport();
  if (typeof window !== "undefined") {
    (window as any).__WASHI_AI_SHIFT_TRAJECTORY__ = payload;
  }
  const badgeEl = document.getElementById("badge-trajectory-count");
  if (badgeEl) {
    badgeEl.textContent = String(trajectoryTurns.length);
    badgeEl.hidden = trajectoryTurns.length === 0;
  }
  const previewEl = document.getElementById("trajectory-json-preview");
  if (previewEl) {
    previewEl.textContent = JSON.stringify(payload, null, 2);
  }
}

// Helper to safely query DOM elements
function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing DOM element #${id}`);
  }
  return el as T;
}

function switchTab(tabName: "schedule" | "constraints" | "staff"): void {
  const tabBtns = document.querySelectorAll<HTMLButtonElement>(".results-tab-btn");
  tabBtns.forEach((b) => {
    const active = b.dataset.tab === tabName;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", active ? "true" : "false");
  });
  for (const panelId of ["schedule", "constraints", "staff"]) {
    const panel = $(`tab-panel-${panelId}`);
    panel.hidden = panelId !== tabName;
  }
}

// ==================== SAFE MARKDOWN DOM RENDERER (STRICTLY textContent, NEVER innerHTML) ====================
function appendInlineMarkdown(parent: HTMLElement, text: string): void {
  // Tokenize inline code (`...`), bold+italic (***...***), bold (**...**), and italic (*...*)
  const tokenRegex = /(`[^`\n]+`|\*\*\*[^*\n]+\*\*\*|\*\*[^*\n]+\*\*|\*[^*\n]+\*)/g;
  let lastIdx = 0;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(text)) !== null) {
    if (match.index > lastIdx) {
      parent.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
    }
    const token = match[0];
    if (token.startsWith("`") && token.endsWith("`")) {
      const codeEl = document.createElement("code");
      codeEl.className = "md-inline-code";
      codeEl.textContent = token.slice(1, -1);
      parent.appendChild(codeEl);
    } else if (token.startsWith("***") && token.endsWith("***")) {
      const strongEl = document.createElement("strong");
      const emEl = document.createElement("em");
      emEl.textContent = token.slice(3, -3);
      strongEl.appendChild(emEl);
      parent.appendChild(strongEl);
    } else if (token.startsWith("**") && token.endsWith("**")) {
      const strongEl = document.createElement("strong");
      strongEl.textContent = token.slice(2, -2);
      parent.appendChild(strongEl);
    } else if (token.startsWith("*") && token.endsWith("*")) {
      const emEl = document.createElement("em");
      emEl.textContent = token.slice(1, -1);
      parent.appendChild(emEl);
    } else {
      parent.appendChild(document.createTextNode(token));
    }
    lastIdx = tokenRegex.lastIndex;
  }

  if (lastIdx < text.length) {
    parent.appendChild(document.createTextNode(text.slice(lastIdx)));
  }
}

export function renderSafeMarkdown(container: HTMLElement, markdown: string): void {
  container.replaceChildren();
  const normalized = markdown.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");

  let i = 0;
  while (i < lines.length) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();

    // Skip blank lines between blocks
    if (trimmed === "") {
      i++;
      continue;
    }

    // 1. Fenced code block: ```...```
    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++; // skip closing ```
      const preEl = document.createElement("pre");
      preEl.className = "md-code-block";
      const codeEl = document.createElement("code");
      codeEl.textContent = codeLines.join("\n");
      preEl.appendChild(codeEl);
      container.appendChild(preEl);
      continue;
    }

    // 2. Horizontal rule: --- or ***
    if (/^(-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
      const hrEl = document.createElement("hr");
      hrEl.className = "md-hr";
      container.appendChild(hrEl);
      i++;
      continue;
    }

    // 3. Heading: # .. ####
    const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
    if (headingMatch) {
      const level = Math.min(4, headingMatch[1].length);
      const hEl = document.createElement(`h${level}`);
      hEl.className = "md-heading";
      appendInlineMarkdown(hEl, headingMatch[2]);
      container.appendChild(hEl);
      i++;
      continue;
    }

    // 4. Markdown Pipe Table
    if (
      trimmed.startsWith("|") &&
      trimmed.endsWith("|") &&
      i + 1 < lines.length &&
      /^\|[\s:|-]+\|$/.test((lines[i + 1] ?? "").trim())
    ) {
      const parseCells = (rowStr: string) =>
        rowStr
          .trim()
          .replace(/^\||\|$/g, "")
          .split("|")
          .map((c) => c.trim());

      const headers = parseCells(trimmed);
      i += 2; // skip header + separator

      const tableEl = document.createElement("table");
      tableEl.className = "md-table";
      const theadEl = document.createElement("thead");
      const trHead = document.createElement("tr");
      for (const h of headers) {
        const th = document.createElement("th");
        appendInlineMarkdown(th, h);
        trHead.appendChild(th);
      }
      theadEl.appendChild(trHead);
      tableEl.appendChild(theadEl);

      const tbodyEl = document.createElement("tbody");
      while (i < lines.length) {
        const rowLine = (lines[i] ?? "").trim();
        if (!rowLine.startsWith("|") || !rowLine.endsWith("|")) break;
        const cells = parseCells(rowLine);
        const tr = document.createElement("tr");
        for (const c of cells) {
          const td = document.createElement("td");
          appendInlineMarkdown(td, c);
          tr.appendChild(td);
        }
        tbodyEl.appendChild(tr);
        i++;
      }
      tableEl.appendChild(tbodyEl);
      container.appendChild(tableEl);
      continue;
    }

    // 5. Unordered list: -, *, +, or 
    if (/^(?:[-*+]\s+|\u30FB\s*)(.+)$/.test(trimmed)) {
      const ulEl = document.createElement("ul");
      ulEl.className = "md-list";
      while (i < lines.length) {
        const itemLine = (lines[i] ?? "").trim();
        const m = itemLine.match(/^(?:[-*+]\s+|\u30FB\s*)(.+)$/);
        if (!m) break;
        const liEl = document.createElement("li");
        appendInlineMarkdown(liEl, m[1]);
        ulEl.appendChild(liEl);
        i++;
      }
      container.appendChild(ulEl);
      continue;
    }

    // 6. Ordered list: 1. 2. etc.
    if (/^\d+\.\s+(.+)$/.test(trimmed)) {
      const olEl = document.createElement("ol");
      olEl.className = "md-list";
      while (i < lines.length) {
        const itemLine = (lines[i] ?? "").trim();
        const m = itemLine.match(/^\d+\.\s+(.+)$/);
        if (!m) break;
        const liEl = document.createElement("li");
        appendInlineMarkdown(liEl, m[1]);
        olEl.appendChild(liEl);
        i++;
      }
      container.appendChild(olEl);
      continue;
    }

    // 7. Blockquote: > ...
    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length && (lines[i] ?? "").trim().startsWith(">")) {
        quoteLines.push((lines[i] ?? "").trim().replace(/^>\s?/, ""));
        i++;
      }
      const bqEl = document.createElement("blockquote");
      bqEl.className = "md-quote";
      appendInlineMarkdown(bqEl, quoteLines.join("\n"));
      container.appendChild(bqEl);
      continue;
    }

    // 8. Regular paragraph (accumulate consecutive plain lines)
    const paraLines: string[] = [];
    while (i < lines.length) {
      const l = lines[i] ?? "";
      const t = l.trim();
      if (
        t === "" ||
        t.startsWith("```") ||
        t.startsWith(">") ||
        /^(#{1,4})\s+/.test(t) ||
        /^(?:[-*+]\s+|\u30FB\s*)/.test(t) ||
        /^\d+\.\s+/.test(t) ||
        /^(-{3,}|\*{3,}|_{3,})$/.test(t)
      ) {
        break;
      }
      paraLines.push(l);
      i++;
    }
    const pEl = document.createElement("p");
    pEl.className = "md-p";
    paraLines.forEach((pLine, idx) => {
      if (idx > 0) pEl.appendChild(document.createElement("br"));
      appendInlineMarkdown(pEl, pLine);
    });
    container.appendChild(pEl);
  }
}

// ==================== CHAT LOG HELPERS (STRICTLY textContent FOR LLM OUTPUT) ====================
function appendChatMessage(params: {
  role: "user" | "assistant" | "system";
  senderLabel: string;
  initialText: string;
  appliedSummaries?: string[];
}): { bodyEl: HTMLElement; opsContainerEl: HTMLElement; wrapperEl: HTMLElement } {
  const container = $("chat-messages");
  const msgEl = document.createElement("div");
  msgEl.className = `chat-msg chat-msg-${params.role}`;

  const headerEl = document.createElement("div");
  headerEl.className = "chat-msg-header";
  const senderSpan = document.createElement("span");
  senderSpan.textContent = params.senderLabel;
  const timeSpan = document.createElement("span");
  const now = new Date();
  timeSpan.textContent = `${String(now.getHours()).padStart(2, "0")}:${String(
    now.getMinutes()
  ).padStart(2, "0")}`;
  headerEl.append(senderSpan, timeSpan);

  const bodyEl = document.createElement("div");
  bodyEl.className = "chat-msg-body";
  // NEVER use innerHTML for user or LLM output — renderSafeMarkdown builds DOM nodes with textContent
  renderSafeMarkdown(bodyEl, params.initialText);

  const opsContainerEl = document.createElement("div");
  opsContainerEl.className = "chat-applied-ops";
  if (!params.appliedSummaries || params.appliedSummaries.length === 0) {
    opsContainerEl.hidden = true;
  } else {
    renderAppliedSummariesInto(opsContainerEl, params.appliedSummaries);
  }

  msgEl.append(headerEl, bodyEl, opsContainerEl);
  container.appendChild(msgEl);
  container.scrollTop = container.scrollHeight;

  return { bodyEl, opsContainerEl, wrapperEl: msgEl };
}

function renderAppliedSummariesInto(
  container: HTMLElement,
  summaries: string[],
  activeStepLabel?: string
): void {
  container.replaceChildren();
  if (summaries.length === 0 && !activeStepLabel) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  for (const s of summaries) {
    const item = document.createElement("div");
    item.className = "chat-op-pill";
    const hasIconPrefix =
      s.startsWith("🧭") ||
      s.startsWith("🛠️") ||
      s.startsWith("⚡") ||
      s.startsWith("✅") ||
      s.startsWith("Turn ");
    item.textContent = hasIconPrefix ? s : `✓ ${s}`;
    container.appendChild(item);
  }
  if (activeStepLabel) {
    const activeEl = document.createElement("div");
    activeEl.className = "chat-op-pill chat-op-pill-active";
    activeEl.textContent = activeStepLabel;
    container.appendChild(activeEl);
  }
}

// ==================== GEMINI NANO STATUS UI ====================
function updateNanoStatusUI(status: GeminiNanoStatus | "checking", progressPct?: number): void {
  const badge = $("nano-status-badge");
  const unavailBanner = $("nano-unavailable-banner");
  const dlWrap = $("nano-download-bar-wrap");
  const dlBar = $("nano-download-bar");
  const dlLabel = $("nano-download-label");

  badge.classList.remove("nano-ready", "nano-downloadable", "nano-checking", "nano-unavailable");

  if (status === "available") {
    badge.classList.add("nano-ready");
    badge.textContent = "🟢 Gemini Nano Ready";
    unavailBanner.hidden = true;
    dlWrap.hidden = true;
  } else if (status === "downloadable" || status === "downloading") {
    badge.classList.add("nano-downloadable");
    badge.textContent = status === "downloading" ? "⏬ \u30E2\u30C7\u30EB取得中" : "🟡 初回送信時\u30ED\u30FC\u30C9";
    unavailBanner.hidden = true;
    if (status === "downloading" && typeof progressPct === "number") {
      dlWrap.hidden = false;
      dlBar.style.width = `${progressPct}%`;
      dlLabel.textContent = `${progressPct}%`;
    } else {
      dlWrap.hidden = true;
    }
  } else if (status === "checking") {
    badge.classList.add("nano-checking");
    badge.textContent = "⏳ 確認中";
    dlWrap.hidden = true;
  } else {
    badge.classList.add("nano-unavailable");
    badge.textContent = "⚪ Gemini Nano 未有効";
    unavailBanner.hidden = false;
    dlWrap.hidden = true;
  }
}

async function checkAndInitNano(triggerWarmup = false): Promise<GeminiNanoStatus> {
  updateNanoStatusUI("checking");
  lastNanoInitError = null;
  const status = await checkGeminiNanoAvailability();
  updateNanoStatusUI(status);

  if (triggerWarmup && (status === "available" || status === "downloadable")) {
    try {
      const finalStatus = await nanoManager.initialize((pct) => {
        updateNanoStatusUI("downloading", pct);
      });
      updateNanoStatusUI(finalStatus);
      return finalStatus;
    } catch (err: unknown) {
      lastNanoInitError = err instanceof Error ? err.message : String(err);
      console.error("Failed to initialize Gemini Nano session:", err);
      updateNanoStatusUI("unavailable");
      return "unavailable";
    }
  }
  return status;
}

// ==================== RIGHT PANE: CLEAN STATUS BAR & CONFLICT ALERT ====================
function renderStatusAndConflictBar(): void {
  const statusBadge = $("kpi-status-badge");
  const summaryTextEl = $("kpi-summary-text");
  const solveTimeEl = $("kpi-solve-time");
  const abortSolveBtn = $("btn-abort-solve");
  const solveBtn = $("btn-solve-washi") as HTMLButtonElement;

  $("badge-staff-count").textContent = String(appState.nurses.length);

  const activeCustomCount = appState.customRules.filter((r) => r.enabled).length;
  const customBadge = $("badge-custom-rules");
  customBadge.textContent = String(activeCustomCount);
  customBadge.hidden = activeCustomCount === 0;

  statusBadge.classList.remove("status-optimal", "status-infeasible", "status-solving", "status-idle");

  if (isSolving) {
    statusBadge.classList.add("status-solving");
    statusBadge.textContent = "⏳ 計算中...";
    summaryTextEl.textContent = "WaSHI (HiGHS) \u30671\u30F6月\u306E\u30B7\u30D5\u30C8\u3092計算\u3057\u3066\u3044\u307E\u3059...";
    abortSolveBtn.hidden = false;
    solveBtn.disabled = true;
    return;
  }

  abortSolveBtn.hidden = true;
  solveBtn.disabled = false;

  if (appState.nurses.length === 0) {
    statusBadge.classList.add("status-idle");
    statusBadge.textContent = "白紙\u30E2\u30FC\u30C9";
    summaryTextEl.textContent = "\u30B9\u30BF\u30C3\u30D5\u30C7\u30FC\u30BF\u304C未登録\u3067\u3059。「✨ \u30B5\u30F3\u30D7\u30EB生成」\u307E\u305F\u306F「📂 CSV読込」\u3092行\u3063\u3066\u304F\u3060\u3055\u3044";
    solveTimeEl.textContent = "-- ms";
    return;
  }

  if (!lastSolveOutcome) {
    statusBadge.classList.add("status-idle");
    statusBadge.textContent = "準備完了";
    summaryTextEl.textContent = `${appState.nurses.length}名\u306E\u30C7\u30FC\u30BF\u304C読\u307F込\u307E\u308C\u3066\u3044\u307E\u3059。「⚡ \u30B7\u30D5\u30C8\u3092自動作成」\u3092押\u3057\u3066最適化\u3057\u3066\u304F\u3060\u3055\u3044`;
    solveTimeEl.textContent = "-- ms";
    return;
  }

  solveTimeEl.textContent = `${lastSolveOutcome.solveTimeMs} ms`;

  if (lastSolveOutcome.status === "Optimal" || lastSolveOutcome.status === "Feasible") {
    statusBadge.classList.add("status-optimal");
    statusBadge.textContent = "✅ \u30B7\u30D5\u30C8作成完了";
    const softRate = currentEvaluation?.softRequestSatisfactionRate ?? 100;
    const vCount = currentEvaluation?.violations.length ?? 0;
    const diff = lastSolveOutcome.diffFromPrevious;
    const diffSuffix =
      diff && diff.totalCells > 0
        ? ` ｜ 🔒 前回\u304B\u3089 ${diff.changedCellsCount}/${diff.totalCells}\u30DE\u30B9変更 (維持率 ${diff.retentionRatePct}%)`
        : "";
    summaryTextEl.textContent =
      vCount === 0
        ? `${appState.nurses.length}名×${appState.config.numDays}日間 ｜ \u30EB\u30FC\u30EB違反 0件 ｜ 希望達成率 ${softRate}%${diffSuffix}`
        : `${appState.nurses.length}名×${appState.config.numDays}日間 ｜ ⚠️ 手動固定\u306B\u3088\u308B注意 ${vCount}件${diffSuffix}`;
  } else if (lastSolveOutcome.status === "Sat") {
    statusBadge.classList.add("status-optimal");
    statusBadge.textContent = "✅ 制約整合\u30c1\u30a7\u30c3\u30af完了 (未最適化)";
    summaryTextEl.textContent =
      `${appState.nurses.length}名×${appState.config.numDays}日間 ｜ 制約矛盾 0件（未最適化）`;
  } else if (lastSolveOutcome.status === "Infeasible") {
    statusBadge.classList.add("status-infeasible");
    statusBadge.textContent = "🚨 \u30B7\u30D5\u30C8作成不可 (矛盾\u3042\u308A)";
    summaryTextEl.textContent = `条件\u304C衝突\u3057\u3066\u3044\u308B\u305F\u3081\u30B7\u30D5\u30C8\u3092組\u3081\u307E\u305B\u3093（原因 ${lastSolveOutcome.conflicts.length}件）`;
  } else {
    statusBadge.classList.add("status-idle");
    statusBadge.textContent = "⏹ 中断 / 未完了";
    summaryTextEl.textContent = lastSolveOutcome.errorMessage || "計算\u304C中断\u3055\u308C\u307E\u3057\u305F";
  }

  // Conflict Alert Box
  const conflictBanner = $("conflict-alert");
  const conflictList = $("conflict-list");
  conflictList.replaceChildren();

  if (lastSolveOutcome.status === "Infeasible" && lastSolveOutcome.conflicts.length > 0) {
    conflictBanner.hidden = false;
    for (const c of lastSolveOutcome.conflicts.slice(0, 8)) {
      const li = document.createElement("li");
      li.textContent = c.relaxSuggestion
        ? `${c.labelJa} ➔ 💡 ${c.relaxSuggestion}`
        : c.labelJa;
      conflictList.appendChild(li);
    }
    if (lastSolveOutcome.conflicts.length > 8) {
      const moreLi = document.createElement("li");
      moreLi.textContent = `...他 ${lastSolveOutcome.conflicts.length - 8} 件\u306E関連制約`;
      conflictList.appendChild(moreLi);
    }
  } else {
    conflictBanner.hidden = true;
  }
}

// ==================== TAB 1: CLEAN 1-MONTH SCHEDULE MATRIX RENDERER ====================
function renderScheduleLegend(): void {
  const legendEl = document.getElementById("schedule-legend");
  if (!legendEl) return;
  legendEl.replaceChildren();

  const baseCodes: BuiltInShiftCode[] = ["D", "E", "N", "O"];
  const baseItems: Array<{ code: string; shortLabel: string; label: string; colorClass: string }> =
    baseCodes.map((code) => {
      const meta = getLocalizedShiftMeta(code, currentLocale);
      return {
        code,
        shortLabel: meta.shortLabel,
        label: meta.label,
        colorClass: meta.colorClass,
      };
    });
  for (const cs of appState.customShiftDefs ?? []) {
    baseItems.push({
      code: cs.code,
      shortLabel: cs.shortLabel,
      label: cs.label,
      colorClass: "shift-custom",
    });
  }

  for (const item of baseItems) {
    const wrap = document.createElement("span");
    wrap.className = "legend-item";
    const badge = document.createElement("span");
    badge.className = `shift-badge ${item.colorClass}`;
    badge.textContent = item.shortLabel;
    wrap.append(badge, document.createTextNode(` ${item.label}`));
    legendEl.appendChild(wrap);
  }

  const div = document.createElement("span");
  div.className = "legend-divider";
  div.textContent = "|";
  legendEl.appendChild(div);

  const markerItems: Array<{ dotClass: string; text: string }> = [
    { dotClass: "req-dot req-hard-dot", text: " 確定希望" },
    { dotClass: "req-dot req-soft-dot", text: " 希望" },
    { dotClass: "pin-sample-box", text: " 固定中" },
  ];
  const diff = lastSolveOutcome?.diffFromPrevious;
  if (diff && diff.changedCellsCount > 0) {
    markerItems.push({
      dotClass: "diff-sample-box",
      text: ` 前回\u304B\u3089変更(${diff.changedCellsCount}\u30DE\u30B9)`,
    });
  }
  for (const m of markerItems) {
    const wrap = document.createElement("span");
    wrap.className = "legend-item";
    const dot = document.createElement("span");
    dot.className = m.dotClass;
    wrap.append(dot, document.createTextNode(m.text));
    legendEl.appendChild(wrap);
  }
}

function renderScheduleMatrix(): void {
  renderScheduleLegend();
  const thead = $("schedule-thead");
  const tbody = $("schedule-tbody");
  const tfoot = $("schedule-tfoot");
  thead.replaceChildren();
  tbody.replaceChildren();
  tfoot.replaceChildren();

  const emptyStateEl = document.getElementById("empty-schedule-state");
  if (emptyStateEl) {
    emptyStateEl.hidden = appState.nurses.length > 0;
  }
  if (appState.nurses.length === 0) {
    return;
  }

  const { config, nurses, preferences, customRules, customShiftDefs } = appState;
  const isScheduleEmpty = currentSchedule === null;
  const numDays = config.numDays;
  const totalPrevLen = nurses[0]?.prevMonthShifts.length ?? 7;
  const showAllPrev = ($("chk-show-all-prev") as HTMLInputElement).checked;
  const highlightDiffEl = document.getElementById("chk-highlight-diff") as HTMLInputElement | null;
  const showDiffHighlight = highlightDiffEl ? highlightDiffEl.checked : true;
  const visiblePrevCount = showAllPrev ? totalPrevLen : Math.min(3, totalPrevLen);
  const prevStartOffset = totalPrevLen - visiblePrevCount;

  const diffCellMap = new Map<string, { prevShift: ShiftCode; nextShift: ShiftCode }>();
  if (showDiffHighlight && lastSolveOutcome?.diffFromPrevious) {
    for (const ch of lastSolveOutcome.diffFromPrevious.changes) {
      diffCellMap.set(`${ch.nurseId}_${ch.day}`, {
        prevShift: ch.prevShift,
        nextShift: ch.nextShift,
      });
    }
  }

  // Lookup maps for fast cell rendering
  const prefMap = new Map<string, { shift: ShiftCode; isHard: boolean; reason: string }>();
  for (const p of preferences) {
    prefMap.set(`${p.nurseId}_${p.day}`, {
      shift: p.shift,
      isHard: p.isHard,
      reason: p.reason,
    });
  }

  const pinMap = new Map<string, CustomConstraintRule>();
  for (const r of customRules) {
    if (
      r.enabled &&
      (r.kind === "pin_shift" || r.kind === "forbid_shift") &&
      r.nurseId &&
      r.day
    ) {
      pinMap.set(`${r.nurseId}_${r.day}`, r);
    }
  }

  const violationCellSet = new Set<string>();
  if (currentEvaluation) {
    for (const v of currentEvaluation.violations) {
      if (v.nurseId && v.day) {
        violationCellSet.add(`${v.nurseId}_${v.day}`);
      }
    }
  }

  // ---- THEAD ROW 1: Group Headers ----
  const trGroup = document.createElement("tr");
  const thNurse = document.createElement("th");
  thNurse.className = "sticky-nurse-col";
  thNurse.rowSpan = 2;
  thNurse.textContent = `\u30B9\u30BF\u30C3\u30D5 (${nurses.length}名)`;
  trGroup.appendChild(thNurse);

  const thPrevGroup = document.createElement("th");
  thPrevGroup.colSpan = visiblePrevCount;
  thPrevGroup.className = "prev-month-col prev-month-divider";
  thPrevGroup.textContent = "前月末";
  trGroup.appendChild(thPrevGroup);

  const thCurrGroup = document.createElement("th");
  thCurrGroup.colSpan = numDays;
  thCurrGroup.textContent = `${config.year}年${config.month}月 \u30B7\u30D5\u30C8表（\u30DE\u30B9目\u3092\u30AF\u30EA\u30C3\u30AF\u3067固定\u30FB変更）`;
  trGroup.appendChild(thCurrGroup);

  const thSummaryGroup = document.createElement("th");
  thSummaryGroup.colSpan = 4;
  thSummaryGroup.textContent = "月間集計\u30FB36協定";
  trGroup.appendChild(thSummaryGroup);
  thead.appendChild(trGroup);

  // ---- THEAD ROW 2: Individual Day Headers ----
  const trDays = document.createElement("tr");
  for (let p = prevStartOffset; p < totalPrevLen; p++) {
    const th = document.createElement("th");
    th.className =
      p === totalPrevLen - 1 ? "prev-month-col prev-month-divider" : "prev-month-col";
    th.textContent = p === totalPrevLen - 1 ? "前末" : `前-${totalPrevLen - p}`;
    trDays.appendChild(th);
  }

  const weekdayNames = WEEKDAY_SHORT_I18N[currentLocale];
  for (let d = 1; d <= numDays; d++) {
    const dow = getDayOfWeek(config.year, config.month, d);
    const holidayName = getJapaneseHolidayName(config.year, config.month, d);
    const th = document.createElement("th");
    th.className = `day-col ${dow === 0 || dow === 6 || holidayName ? "day-col-weekend" : ""}`;
    const dowLabel = weekdayNames[dow];
    if (holidayName && currentLocale === "ja") {
      th.title = `${config.month}/${d}(${dowLabel}) — 祝日: ${holidayName}`;
    }
    const dayNumDiv = document.createElement("div");
    dayNumDiv.textContent = String(d);
    const dowDiv = document.createElement("div");
    dowDiv.textContent = holidayName && currentLocale === "ja" ? `${dowLabel}·祝` : dowLabel;
    if (dow === 0 || holidayName) dowDiv.className = "dow-sun";
    else if (dow === 6) dowDiv.className = "dow-sat";
    th.append(dayNumDiv, dowDiv);
    trDays.appendChild(th);
  }

  const statHeaders = currentLocale === "ja"
    ? ["夜勤", "公休", "連勤", "36(年)"]
    : currentLocale === "zh"
      ? ["夜班", "轮休", "连班", "36(年)"]
      : ["Night", "Off", "Streak", "36(Yr)"];
  for (const label of statHeaders) {
    const th = document.createElement("th");
    th.className = "stat-col";
    th.textContent = label;
    trDays.appendChild(th);
  }
  thead.appendChild(trDays);

  // ---- TBODY: Filter & Nurse Rows ----
  const activeSkillDefs = appState.skillDefs ?? createDefaultSkillDefs();
  const roleFilter = ($("filter-role") as HTMLSelectElement).value;
  const filteredNurses = nurses.filter((n) => {
    if (!roleFilter || roleFilter === "all") return true;
    return doesNurseMatchAttribute(n, roleFilter, activeSkillDefs);
  });

  const getNurseDisplayAttributes = (nurse: NurseProfile) => {
    const roleDef = activeSkillDefs.find(
      (sd) => sd.category === "role" && nurse.skills.includes(sd.code)
    );
    const groupDef = activeSkillDefs.find(
      (sd) => sd.category === "group" && nurse.skills.includes(sd.code)
    );
    return {
      roleCode: roleDef?.code ?? "mid",
      roleLabel: roleDef?.label ?? "",
      groupLabel: groupDef?.shortLabel ?? groupDef?.label ?? "",
    };
  };

  for (const nurse of filteredNurses) {
    const tr = document.createElement("tr");

    // Clean Sticky Nurse Cell
    const tdNurse = document.createElement("td");
    tdNurse.className = "sticky-nurse-col";

    const topRow = document.createElement("div");
    topRow.className = "nurse-cell-top";
    const nameSpan = document.createElement("span");
    nameSpan.className = "nurse-name-label";
    const displayName = getLocalizedNurseName(nurse.id, nurse.name, currentLocale);
    nameSpan.textContent = `${displayName}${!nurse.nightOk ? " ☀️" : ""}`;

    const { roleCode, roleLabel, groupLabel } = getNurseDisplayAttributes(nurse);
    const roleSpan = document.createElement("span");
    roleSpan.className = `role-pill role-${roleCode}`;
    roleSpan.textContent = roleLabel;
    topRow.append(nameSpan, roleSpan);

    const tailStreak = getPrevMonthTailWorkStreak(nurse.prevMonthShifts, customShiftDefs);
    tdNurse.title = `${nurse.id} ${displayName} (${groupLabel ? `${groupLabel} / ` : ""}${roleLabel})\n前月末: ${tailStreak}連勤\n直近11\u30F6月残業累計: ${nurse.yearly36Stats.prev11MonthsOvertimeHours}h`;
    tdNurse.appendChild(topRow);
    tr.appendChild(tdNurse);

    // Previous Month Carryover Cells
    for (let p = prevStartOffset; p < totalPrevLen; p++) {
      const tdPrev = document.createElement("td");
      tdPrev.className =
        p === totalPrevLen - 1 ? "prev-month-col prev-month-divider" : "prev-month-col";
      const s = nurse.prevMonthShifts[p] ?? "O";
      const sMeta = getLocalizedShiftMeta(s, currentLocale, customShiftDefs);
      const badge = document.createElement("span");
      badge.className = `shift-badge shift-${sMeta.colorKey} shift-prev-badge`;
      badge.textContent = sMeta.shortLabel;
      badge.title = `${displayName} 前月(${p - totalPrevLen}日目): ${sMeta.label}`;
      tdPrev.appendChild(badge);
      tr.appendChild(tdPrev);
    }

    // Current Month 30 Days Cells
    const rowShifts = currentSchedule?.[nurse.id] ?? [];
    for (let d = 1; d <= numDays; d++) {
      const dow = getDayOfWeek(config.year, config.month, d);
      const holidayName = getJapaneseHolidayName(config.year, config.month, d);
      const td = document.createElement("td");
      td.className = `day-col ${dow === 0 || dow === 6 || holidayName ? "day-col-weekend" : ""}`;

      const btn = document.createElement("button");
      btn.type = "button";

      const key = `${nurse.id}_${d}`;
      const pref = prefMap.get(key);
      const pin = pinMap.get(key);
      const hasViolation = violationCellSet.has(key);

      let tooltipParts: string[];

      if (isScheduleEmpty) {
        btn.className = "shift-cell-btn shift-cell-empty";
        btn.textContent = "-";
        tooltipParts = [
          `${displayName} — ${config.month}/${d}(${weekdayNames[dow]}${
            holidayName && currentLocale === "ja" ? `\u30FB祝日:${holidayName}` : ""
          }): \u30B7\u30D5\u30C8未作成 (\u30AF\u30EA\u30C3\u30AF\u3067固定)`,
        ];
      } else {
        const shift: ShiftCode = rowShifts[d - 1] ?? "O";
        const shiftMeta = getLocalizedShiftMeta(shift, currentLocale, customShiftDefs);
        btn.className = `shift-cell-btn shift-${shiftMeta.colorKey}`;
        btn.textContent = shiftMeta.shortLabel;
        tooltipParts = [
          `${displayName} — ${config.month}/${d}(${weekdayNames[dow]}${
            holidayName && currentLocale === "ja" ? `\u30FB祝日:${holidayName}` : ""
          }): ${shiftMeta.label}`,
        ];

        const diffEntry = diffCellMap.get(key);
        if (diffEntry) {
          btn.classList.add("cell-diff-changed");
          const prevMeta = getLocalizedShiftMeta(diffEntry.prevShift, currentLocale, customShiftDefs);
          tooltipParts.push(
            `🔄 前回\u304B\u3089変更: ${prevMeta.label}(${prevMeta.shortLabel}) ➔ ${shiftMeta.label}(${shiftMeta.shortLabel})`
          );
        }
      }

      if (pref) {
        const prefMeta = getLocalizedShiftMeta(pref.shift, currentLocale, customShiftDefs);
        const dot = document.createElement("span");
        dot.className = `cell-marker-dot ${pref.isHard ? "req-hard-dot" : "req-soft-dot"}`;
        btn.appendChild(dot);
        tooltipParts.push(
          `${pref.isHard ? "【確定希望】" : "【希望】"}${prefMeta.label} (${pref.reason})`
        );
      }

      if (pin) {
        btn.classList.add("cell-pinned-outline");
        tooltipParts.push(`📌 ${pin.description}`);
      }

      if (hasViolation) {
        btn.classList.add("cell-violation-outline");
        tooltipParts.push("⚠️ 制約違反\u3042\u308A");
      }

      btn.title = tooltipParts.join("\n");
      btn.addEventListener("click", () => {
        openShiftCellDialog(nurse, d);
      });

      td.appendChild(btn);
      tr.appendChild(td);
    }

    // 4 summary columns: 夜勤 (E+N), 公休 (O), 連勤, 36協定(年間累計)
    if (isScheduleEmpty) {
      const tdNight = document.createElement("td");
      tdNight.className = "stat-col";
      tdNight.textContent = "--";

      const tdOff = document.createElement("td");
      tdOff.className = "stat-col";
      tdOff.textContent = "--";

      const tdStreak = document.createElement("td");
      tdStreak.className = "stat-col";
      tdStreak.textContent = "--";

      const td36 = document.createElement("td");
      td36.className = "stat-col";
      td36.textContent = "--";

      tr.append(tdNight, tdOff, tdStreak, td36);
    } else {
      const summary = currentEvaluation?.nurseSummaries[nurse.id];
      const counts = summary?.counts ?? { D: 0, E: 0, N: 0, O: 0 };
      const nightTotal = summary?.totalNightShifts ?? ((counts.E ?? 0) + (counts.N ?? 0));
      const offTotal = summary?.totalOffDays ?? (counts.O ?? 0);
      const maxStreak = summary?.maxConsecutiveWork ?? 0;

      const tdNight = document.createElement("td");
      tdNight.className = "stat-col";
      tdNight.textContent = `${nightTotal}回`;
      const effectiveMaxNight = nurse.maxMonthlyNightShifts ?? config.maxMonthlyNightShifts;
      if (nightTotal > effectiveMaxNight) tdNight.classList.add("cov-short");

      const tdOff = document.createElement("td");
      tdOff.className = "stat-col";
      tdOff.textContent = `${offTotal}日`;
      const effectiveMinOff = nurse.minMonthlyDaysOff ?? config.minMonthlyDaysOff;
      if (offTotal < effectiveMinOff) tdOff.classList.add("cov-short");

      const tdStreak = document.createElement("td");
      tdStreak.className = "stat-col";
      tdStreak.textContent = `${maxStreak}連`;
      const effectiveMaxConsec = nurse.maxConsecutiveWorkDays ?? config.maxConsecutiveWorkDays;
      if (maxStreak > effectiveMaxConsec) tdStreak.classList.add("cov-short");

      const td36 = document.createElement("td");
      td36.className = "stat-col";
      const projAnnual =
        summary?.projectedAnnualOvertimeHours ?? nurse.yearly36Stats.prev11MonthsOvertimeHours;
      const monthOt = summary?.estMonthOvertimeHours ?? 0;
      td36.textContent = `${Math.round(projAnnual)}h`;
      td36.title = `直近11\u30F6月累計: ${nurse.yearly36Stats.prev11MonthsOvertimeHours}h + 当月見込: ${monthOt}h = 年間計 ${projAnnual}h (上限 ${config.maxAnnualOvertimeHours}h)`;
      if (
        config.enforce36Agreement &&
        (projAnnual > config.maxAnnualOvertimeHours || monthOt > config.maxMonthlyOvertimeHours)
      ) {
        td36.classList.add("cov-short");
      } else if (summary?.is36Warning) {
        td36.classList.add("stat-36-warn");
      }

      tr.append(tdNight, tdOff, tdStreak, td36);
    }
    tbody.appendChild(tr);
  }

  // ---- TFOOT: Daily Coverage Summary Rows ----
  const dailySummaries = currentEvaluation?.dailySummaries ?? [];
  const footerRows: Array<{
    label: string;
    renderDay: (dIdx: number) => { text: string; ok: boolean; title: string };
  }> = [
    {
      label: "☀️ 日勤計 (必要:平日" + config.weekdayDayStaff + "/土日" + config.weekendDayStaff + ")",
      renderDay: (idx) => {
        const ds = dailySummaries[idx];
        if (isScheduleEmpty || !ds) return { text: "-", ok: true, title: "\u30B7\u30D5\u30C8未作成" };
        return {
          text: String(ds.counts.D),
          ok: ds.counts.D >= ds.required.D,
          title: `日勤配置: ${ds.counts.D}名 / 必要:${ds.required.D}名 (\u30EA\u30FC\u30C0\u30FC:${ds.skillCounts.leader_cap?.D ?? 0}名)`,
        };
      },
    },
    {
      label: `🌆 準夜勤 (必要:${config.eveningStaff}名)`,
      renderDay: (idx) => {
        const ds = dailySummaries[idx];
        if (isScheduleEmpty || !ds) return { text: "-", ok: true, title: "\u30B7\u30D5\u30C8未作成" };
        return {
          text: String(ds.counts.E),
          ok: ds.counts.E >= ds.required.E,
          title: `準夜配置: ${ds.counts.E}名 / 必要: ${ds.required.E}名 (\u30EA\u30FC\u30C0\u30FC:${ds.skillCounts.leader_cap?.E ?? 0}名)`,
        };
      },
    },
    {
      label: `🌙 深夜勤 (必要:${config.nightStaff}名)`,
      renderDay: (idx) => {
        const ds = dailySummaries[idx];
        if (isScheduleEmpty || !ds) return { text: "-", ok: true, title: "\u30B7\u30D5\u30C8未作成" };
        return {
          text: String(ds.counts.N),
          ok: ds.counts.N >= ds.required.N,
          title: `深夜配置: ${ds.counts.N}名 / 必要: ${ds.required.N}名 (\u30EA\u30FC\u30C0\u30FC:${ds.skillCounts.leader_cap?.N ?? 0}名)`,
        };
      },
    },
  ];

  for (const fRow of footerRows) {
    const tr = document.createElement("tr");
    const tdLabel = document.createElement("td");
    tdLabel.className = "sticky-nurse-col";
    tdLabel.textContent = fRow.label;
    tr.appendChild(tdLabel);

    const tdPrevBlank = document.createElement("td");
    tdPrevBlank.colSpan = visiblePrevCount;
    tdPrevBlank.className = "prev-month-col prev-month-divider";
    tdPrevBlank.textContent = "";
    tr.appendChild(tdPrevBlank);

    for (let idx = 0; idx < numDays; idx++) {
      const td = document.createElement("td");
      const res = fRow.renderDay(idx);
      td.textContent = res.text;
      td.title = res.title;
      td.className = res.ok ? "cov-ok" : "cov-short";
      tr.appendChild(td);
    }

    const tdTail = document.createElement("td");
    tdTail.colSpan = 4;
    tdTail.textContent = "";
    tr.appendChild(tdTail);
    tfoot.appendChild(tr);
  }
}

// ==================== TAB 2: CONSTRAINTS & CUSTOM RULES UI ====================
function syncWeightSelect(id: string, key: string): void {
  const sel = document.getElementById(id) as HTMLSelectElement | null;
  if (!sel) return;
  const w = appState.config.softRuleWeights?.[key] ?? 0;
  sel.value = String(w);
}

function syncConfigInputsFromState(): void {
  const c = appState.config;
  const setVal = (id: string, val: string | number) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el) el.value = String(val);
  };
  const setChecked = (id: string, val: boolean) => {
    const el = document.getElementById(id) as HTMLInputElement | null;
    if (el) el.checked = val;
  };

  setVal("cfg-weekdayDayStaff", c.weekdayDayStaff);
  setVal("cfg-weekendDayStaff", c.weekendDayStaff);
  setVal("cfg-eveningStaff", c.eveningStaff);
  setVal("cfg-nightStaff", c.nightStaff);

  setChecked("cfg-enforceSkillCoverage", c.enforceSkillCoverage);
  setChecked("cfg-enforcePreceptorPairs", Boolean(c.enforcePreceptorPairs));
  setChecked("cfg-enforcePrevMonthCarryover", c.enforcePrevMonthCarryover);
  setChecked("cfg-enforce36Agreement", c.enforce36Agreement);
  setChecked("cfg-enforceWeekendOff", c.requireWeekendOff);
  setChecked("cfg-enforceNgPairs", c.enforceNgPairs);
  setChecked("cfg-enforceHardRequests", c.enforceHardRequests);

  setVal("cfg-maxConsecutiveWorkDays", c.maxConsecutiveWorkDays);
  setVal("cfg-minMonthlyDaysOff", c.minMonthlyDaysOff);
  setVal("cfg-minMonthlyWorkDays", c.minMonthlyWorkDays);
  setVal("cfg-maxMonthlyNightShifts", c.maxMonthlyNightShifts);
  setVal("cfg-maxMonthlyOvertimeHours", c.maxMonthlyOvertimeHours);
  setVal("cfg-maxAnnualOvertimeHours", c.maxAnnualOvertimeHours);

  syncWeightSelect("sel-weight-enforce36Agreement", "enforce36Agreement");
  syncWeightSelect("sel-weight-consecutive", "consecutive");
  syncWeightSelect("sel-weight-monthlyDaysOff", "monthlyDaysOff");
  syncWeightSelect("sel-weight-monthlyNightCap", "monthlyNightCap");
  syncWeightSelect("sel-weight-enforcePrevMonthCarryover", "enforcePrevMonthCarryover");
  syncWeightSelect("sel-weight-enforcePreceptorPairs", "enforcePreceptorPairs");
  syncWeightSelect("sel-weight-enforceNgPairs", "enforceNgPairs");
  syncWeightSelect("sel-weight-requireWeekendOff", "requireWeekendOff");
  syncWeightSelect("sel-weight-enforceHardRequests", "enforceHardRequests");

  const preserveEl = document.getElementById("chk-preserve-schedule") as HTMLInputElement | null;
  if (preserveEl) {
    preserveEl.checked = c.preserveCurrentSchedule !== false;
  }

  renderShiftTransitionMatrix();
  renderStaffingRulesList();
  populateBuilderOptions();
  renderCustomRulesList();
  renderSkillDefsList();
  renderShiftAliasesList();
}

function renderShiftTransitionMatrix(): void {
  const wrap = document.getElementById("shift-transition-matrix");
  if (!wrap) return;
  wrap.replaceChildren();

  const matrix = getShiftTransitionMatrix(appState.config);
  const table = document.createElement("table");
  table.className = "transition-matrix-table";

  const thead = document.createElement("thead");
  const trHead = document.createElement("tr");
  const thCorner = document.createElement("th");
  thCorner.textContent = "前日 ＼ 翌日";
  trHead.appendChild(thCorner);

  const cols: Array<{ key: "D" | "E" | "N" | "O"; label: string }> = [
    { key: "D", label: "☀️ 日勤(D)" },
    { key: "E", label: "🌆 準夜(E)" },
    { key: "N", label: "🌙 深夜(N)" },
    { key: "O", label: "🏖️ 公休(O)" },
  ];
  for (const col of cols) {
    const th = document.createElement("th");
    th.textContent = col.label;
    trHead.appendChild(th);
  }
  thead.appendChild(trHead);
  table.appendChild(thead);

  const rows: Array<{ key: "D" | "E" | "N"; label: string }> = [
    { key: "D", label: "前日: ☀️ 日勤(D)" },
    { key: "E", label: "前日: 🌆 準夜(E)" },
    { key: "N", label: "前日: 🌙 深夜(N)" },
  ];

  const tbody = document.createElement("tbody");
  for (const r of rows) {
    const tr = document.createElement("tr");
    const thRow = document.createElement("th");
    thRow.textContent = r.label;
    tr.appendChild(thRow);

    for (const c of cols) {
      const td = document.createElement("td");
      const rule: ShiftTransitionPolicy = matrix[r.key][c.key];
      const transKey = `trans_${r.key}_${c.key}`;
      const curW = appState.config.softRuleWeights?.[transKey] ?? 0;
      const isSoft = curW > 0;

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `trans-cell-btn trans-${rule}${isSoft ? " trans-soft" : ""}`;
      btn.textContent =
        rule === "forbid"
          ? isSoft
            ? "⚖️ 回避"
            : "✕ 禁止"
          : rule === "require"
            ? isSoft
              ? "⚖️ \u306A\u308B\u3079\u304F"
              : "◎ 必須"
            : "○ 許可";

      btn.title = `\u30AF\u30EA\u30C3\u30AF\u3067「${r.key} ➔ ${c.key}」\u306E遷移\u30EB\u30FC\u30EB\u3092切\u308A替\u3048（許可 ➔ 必須/禁止(\u30CF\u30FC\u30C9) ➔ 回避(\u30BD\u30D5\u30C8) ➔ 許可）`;
      btn.addEventListener("click", () => {
        let nextRule: ShiftTransitionPolicy = rule;
        let nextSoftWeight = 0;

        if (c.key === "O") {
          // require cycle: allow -> require (hard) -> require (soft) -> allow
          if (rule === "allow") {
            nextRule = "require";
            nextSoftWeight = 0;
          } else if (rule === "require" && !isSoft) {
            nextRule = "require";
            nextSoftWeight = 30;
          } else {
            nextRule = "allow";
            nextSoftWeight = 0;
          }
        } else {
          // forbid cycle: allow -> forbid (hard) -> forbid (soft) -> allow
          if (rule === "allow") {
            nextRule = "forbid";
            nextSoftWeight = 0;
          } else if (rule === "forbid" && !isSoft) {
            nextRule = "forbid";
            nextSoftWeight = 30;
          } else {
            nextRule = "allow";
            nextSoftWeight = 0;
          }
        }

        const nextWeights = { ...(appState.config.softRuleWeights ?? {}) };
        if (nextSoftWeight > 0) {
          nextWeights[transKey] = nextSoftWeight;
        } else {
          delete nextWeights[transKey];
        }

        const nextConfig = applyShiftTransitionToConfig(appState.config, r.key, c.key, nextRule);
        nextConfig.softRuleWeights = nextWeights;

        appState = {
          ...appState,
          config: nextConfig,
        };
        syncConfigInputsFromState();
        triggerAutoOptimizationIfNeeded();
      });
      td.appendChild(btn);
      tr.appendChild(td);
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  wrap.appendChild(table);
}

function formatCustomShiftBaseAndAliases(cs: CustomShiftDef): string {
  const base = cs.baseShift ?? (cs.countsAsWorkDay ? "D" : "O");
  const baseText =
    base === "E"
      ? "準夜帯扱\u3044(E)"
      : base === "N"
        ? "深夜帯扱\u3044(N)"
        : base === "O"
          ? "休暇扱\u3044(O)"
          : "日勤帯扱\u3044(D)";
  const aliases = getEffectiveIncludedAliases(cs);
  const aliasText = aliases.length > 0 ? `\u30B0\u30EB\u30FC\u30D7包含: [${aliases.join(", ")}]` : "\u30B0\u30EB\u30FC\u30D7非包含(独立)";
  return `${baseText} / ${aliasText}`;
}

function renderStaffingRulesList(): void {
  const listEl = document.getElementById("staffing-rules-list");
  if (!listEl) return;
  listEl.replaceChildren();

  const staffingRules = appState.customRules.filter((r) => r.kind === "staffing_rule");
  if (staffingRules.length === 0) {
    const empty = document.createElement("div");
    empty.className = "constraint-card-desc";
    empty.textContent =
      "現在、人員配置\u30EB\u30FC\u30EB\u306F\u3042\u308A\u307E\u305B\u3093。下\u306E文章型\u30EB\u30FC\u30EB\u30D3\u30EB\u30C0\u30FC\u304B\u3089「＋\u30EB\u30FC\u30EB\u3092追加」\u3057\u3066\u304F\u3060\u3055\u3044。";
    listEl.appendChild(empty);
    return;
  }

  for (const rule of staffingRules) {
    const row = document.createElement("div");
    row.className = "custom-rule-item";

    const label = document.createElement("label");
    label.className = "checkbox-row";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = rule.enabled;
    chk.addEventListener("change", () => {
      rule.enabled = chk.checked;
      triggerAutoOptimizationIfNeeded();
    });
    const text = document.createElement("span");
    text.textContent = `🏥 ${rule.description}`;
    label.append(chk, text);

    const actionsWrap = document.createElement("div");
    actionsWrap.style.display = "flex";
    actionsWrap.style.alignItems = "center";
    actionsWrap.style.gap = "0.35rem";

    const hardSelect = document.createElement("select");
    hardSelect.className = "toolbar-select";
    hardSelect.style.height = "26px";
    hardSelect.style.fontSize = "0.74rem";
    const curHard = rule.isHard !== false;
    const curW = rule.penaltyWeight ?? 30;
    const curVal = curHard ? "hard" : `soft:${curW}`;
    const hOpts = [
      { val: "hard", label: "🔒 必須(\u30CF\u30FC\u30C9)" },
      { val: "soft:15", label: "⚖️ 弱(15)" },
      { val: "soft:30", label: "⚖️ 中(30)" },
      { val: "soft:60", label: "⚖️ 強(60)" },
    ];
    for (const o of hOpts) {
      const opt = document.createElement("option");
      opt.value = o.val;
      opt.textContent = o.label;
      if (o.val === curVal) opt.selected = true;
      hardSelect.appendChild(opt);
    }
    if (!curHard && !hOpts.some((o) => o.val === curVal)) {
      const customOpt = document.createElement("option");
      customOpt.value = curVal;
      customOpt.textContent = `⚖️ 重\u307F:${curW}`;
      customOpt.selected = true;
      hardSelect.appendChild(customOpt);
    }
    hardSelect.addEventListener("change", () => {
      const v = hardSelect.value;
      const isHard = v === "hard";
      const w = isHard ? undefined : Number(v.split(":")[1]) || 30;
      rule.isHard = isHard ? undefined : false;
      rule.penaltyWeight = w;
      triggerAutoOptimizationIfNeeded();
    });
    actionsWrap.appendChild(hardSelect);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-xs-outline";
    delBtn.textContent = "削除";
    delBtn.addEventListener("click", () => {
      appState = {
        ...appState,
        customRules: appState.customRules.filter((r) => r.id !== rule.id),
      };
      renderAllViews();
      triggerAutoOptimizationIfNeeded();
    });
    actionsWrap.appendChild(delBtn);

    row.append(label, actionsWrap);
    listEl.appendChild(row);
  }
}

function populateBuilderOptions(): void {
  const shiftSelect = document.getElementById("builder-shift") as HTMLSelectElement | null;
  const customShiftGroup = document.getElementById(
    "builder-optgroup-custom-shifts"
  ) as HTMLOptGroupElement | null;
  const attrSelect = document.getElementById("builder-attribute") as HTMLSelectElement | null;
  const customAttrsChips = document.getElementById(
    "builder-custom-attrs-chips"
  ) as HTMLDivElement | null;

  const curShiftVal = shiftSelect?.value;

  if (customShiftGroup) {
    customShiftGroup.replaceChildren();
    for (const cs of appState.customShiftDefs ?? []) {
      const o = document.createElement("option");
      o.value = cs.code;
      o.textContent = `${cs.label} (${cs.shortLabel})`;
      if (cs.code === curShiftVal) o.selected = true;
      customShiftGroup.appendChild(o);
    }
    if (shiftSelect && curShiftVal) {
      shiftSelect.value = curShiftVal;
    }
  }

  const baseAttrs = [
    { val: "all", text: "全員" },
    { val: "leader_cap", text: "★ \u30EA\u30FC\u30C0\u30FC" },
    { val: "icu_er", text: "救 救急\u30FBICU" },
    { val: "newcomer", text: "🔰 新人" },
    { val: "team_A", text: "🅰️ A班" },
    { val: "team_B", text: "🅱️ B班" },
  ];

  if (attrSelect) {
    const curVal = attrSelect.value || "all";
    attrSelect.replaceChildren();
    for (const opt of baseAttrs) {
      const o = document.createElement("option");
      o.value = opt.val;
      o.textContent = opt.text;
      if (opt.val === curVal) o.selected = true;
      attrSelect.appendChild(o);
    }
    for (const s of appState.skillDefs ?? []) {
      if (!baseAttrs.some((b) => b.val === s.code)) {
        const o = document.createElement("option");
        o.value = s.code;
        o.textContent = s.label;
        if (s.code === curVal) o.selected = true;
        attrSelect.appendChild(o);
      }
    }
    const customOpt = document.createElement("option");
    customOpt.value = "custom";
    customOpt.textContent = "🏷️ 複数属性\u3092選択 (OR指定)...";
    if (curVal === "custom") customOpt.selected = true;
    attrSelect.appendChild(customOpt);
  }

  if (customAttrsChips) {
    const checkedCodes = new Set(
      Array.from(
        customAttrsChips.querySelectorAll<HTMLInputElement>(".chk-builder-attr:checked")
      ).map((el) => el.value)
    );
    if (checkedCodes.size === 0) {
      checkedCodes.add("leader_cap");
    }
    customAttrsChips.replaceChildren();
    const allAvailableAttrs = [
      ...baseAttrs.filter((b) => b.val !== "all"),
      ...(appState.skillDefs ?? [])
        .filter((s) => !baseAttrs.some((b) => b.val === s.code))
        .map((s) => ({ val: s.code, text: s.label })),
    ];
    for (const attr of allAvailableAttrs) {
      const lbl = document.createElement("label");
      lbl.style.display = "inline-flex";
      lbl.style.alignItems = "center";
      lbl.style.gap = "4px";
      lbl.style.cursor = "pointer";
      lbl.style.fontSize = "0.78rem";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.className = "chk-builder-attr";
      chk.value = attr.val;
      chk.checked = checkedCodes.has(attr.val);
      const span = document.createElement("span");
      span.textContent = attr.text;
      lbl.append(chk, span);
      customAttrsChips.appendChild(lbl);
    }
  }
}

function handleAddSentenceRule(): void {
  const shiftSelect = document.getElementById("builder-shift") as HTMLSelectElement | null;
  const dayTypeSelect = document.getElementById("builder-day-type") as HTMLSelectElement | null;
  const attrSelect = document.getElementById("builder-attribute") as HTMLSelectElement | null;
  const minInput = document.getElementById("builder-min-count") as HTMLInputElement | null;
  const maxInput = document.getElementById("builder-max-count") as HTMLInputElement | null;
  const hardnessSelect = document.getElementById("builder-hardness") as HTMLSelectElement | null;

  if (!shiftSelect || !dayTypeSelect || !attrSelect) return;

  const rawShift = shiftSelect.value;
  const shifts: ShiftCode[] =
    rawShift === "EN"
      ? ["E", "N"]
      : rawShift.includes(",")
        ? (rawShift.split(",") as ShiftCode[])
        : [rawShift as ShiftCode];

  let shiftLabel = "";
  if (rawShift === "D") shiftLabel = "日勤";
  else if (rawShift === "E") shiftLabel = "準夜勤";
  else if (rawShift === "N") shiftLabel = "深夜勤";
  else if (rawShift === "EN") shiftLabel = "夜勤帯 (準夜\u30FB深夜)";
  else if (rawShift === "D,E,N") shiftLabel = "全勤務";
  else if (rawShift === "O") shiftLabel = "公休";
  else {
    const cs = (appState.customShiftDefs ?? []).find((c) => c.code === rawShift);
    shiftLabel = cs ? `${cs.label} (${cs.shortLabel})` : rawShift;
  }

  const rawDayType = dayTypeSelect.value;
  let dayType = rawDayType;
  let allowedDaysOfWeek: number[] | undefined;
  let includeHolidays: boolean | undefined;
  let dayTypeLabel = "";

  if (rawDayType === "custom") {
    const checkedDows = Array.from(
      document.querySelectorAll<HTMLInputElement>(".chk-builder-dow:checked")
    ).map((el) => Number(el.value));
    const isHolChecked = Boolean(
      (document.getElementById("chk-builder-holiday") as HTMLInputElement | null)?.checked
    );

    if (checkedDows.length === 0 && !isHolChecked) {
      alert("対象\u306E曜日\u307E\u305F\u306F祝日\u3092少\u306A\u304F\u3068\u30821\u3064選択\u3057\u3066\u304F\u3060\u3055\u3044。");
      return;
    }

    allowedDaysOfWeek = checkedDows;
    includeHolidays = isHolChecked;
    dayType = "custom";

    const dowNames = checkedDows.map((d) => WEEKDAY_NAMES_JA[d]);
    if (dowNames.length > 0 && isHolChecked) {
      dayTypeLabel = `${dowNames.join("\u30FB")}\u30FB祝日`;
    } else if (dowNames.length > 0) {
      dayTypeLabel = `${dowNames.join("\u30FB")}曜日`;
    } else {
      dayTypeLabel = "祝日\u306E\u307F";
    }
  } else {
    dayTypeLabel =
      rawDayType === "all"
        ? "毎日"
        : rawDayType === "weekday"
          ? "平日"
          : rawDayType === "weekend"
            ? "土日"
            : rawDayType === "holiday"
              ? "祝日"
              : rawDayType === "weekend_holiday"
                ? "土日祝"
                : rawDayType.startsWith("dow:")
                  ? `${WEEKDAY_NAMES_JA[Number(rawDayType.split(":")[1])]}曜日`
                  : rawDayType;
  }

  const rawAttr = attrSelect.value;
  let attribute = rawAttr;
  let attrLabel = "";

  const attrLabelMap: Record<string, string> = {
    all: "全員",
    leader_cap: "\u30EA\u30FC\u30C0\u30FC",
    icu_er: "救急\u30FBICU",
    newcomer: "新人",
    team_A: "A班",
    team_B: "B班",
  };
  for (const s of appState.skillDefs ?? []) {
    attrLabelMap[s.code] = s.label;
  }

  if (rawAttr === "custom") {
    const checkedAttrs = Array.from(
      document.querySelectorAll<HTMLInputElement>(".chk-builder-attr:checked")
    ).map((el) => el.value);

    if (checkedAttrs.length === 0) {
      alert("対象\u306E属性\u3092少\u306A\u304F\u3068\u30821\u3064選択\u3057\u3066\u304F\u3060\u3055\u3044。");
      return;
    }

    attribute = checkedAttrs.join(",");
    attrLabel = checkedAttrs.map((code) => attrLabelMap[code] ?? code).join(" \u307E\u305F\u306F ");
  } else {
    attrLabel = attrLabelMap[rawAttr] ?? rawAttr;
  }

  const rawMinVal = minInput?.value?.trim() ?? "";
  const rawMaxVal = maxInput?.value?.trim() ?? "";
  let minCount: number | undefined;
  let maxCount: number | undefined;
  if (rawMinVal !== "") {
    const parsedMin = parseStrictInt(rawMinVal);
    if (parsedMin === null || parsedMin < 0) {
      alert("最低人数\u306f0以上\u306e整数\u3067指定\u3057\u3066\u304f\u3060\u3055\u3044。");
      return;
    }
    minCount = parsedMin;
  }
  if (rawMaxVal !== "") {
    const parsedMax = parseStrictInt(rawMaxVal);
    if (parsedMax === null || parsedMax < 0) {
      alert("上限人数\u306f0以上\u306e整数\u3067指定\u3057\u3066\u304f\u3060\u3055\u3044。");
      return;
    }
    maxCount = parsedMax;
  }

  if (minCount === undefined && maxCount === undefined) {
    alert("最低人数\u307E\u305F\u306F上限人数\u306E\u3044\u305A\u308C\u304B\u3092指定\u3057\u3066\u304F\u3060\u3055\u3044。");
    return;
  }
  if (minCount !== undefined && maxCount !== undefined && minCount > maxCount) {
    alert("最低人数\u304c上限人数\u3092超\u3048\u3066\u3044\u307e\u3059。");
    return;
  }

  const hardnessVal = hardnessSelect?.value ?? "hard";
  const isHard = hardnessVal === "hard";
  let penaltyWeight: number | undefined;
  if (!isHard) {
    const rawW = hardnessVal.split(":")[1] ?? "";
    const parsedW = parseStrictInt(rawW);
    if (parsedW === null || parsedW <= 0) {
      alert("\u30bd\u30d5\u30c8制約\u306e重\u307f\u304c不正\u3067\u3059。");
      return;
    }
    penaltyWeight = parsedW;
  }

  const boundsText =
    minCount !== undefined && maxCount !== undefined
      ? `${minCount}人以上${maxCount}人以下`
      : minCount !== undefined
        ? `${minCount}人以上`
        : `${maxCount}人以下`;

  const hardnessText = isHard ? "必須" : `\u306A\u308B\u3079\u304F(重\u307F${penaltyWeight})`;

  const newRule: CustomConstraintRule = {
    id: `staffing_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    kind: "staffing_rule",
    enabled: true,
    isHard: isHard ? undefined : false,
    penaltyWeight,
    dayType,
    allowedDaysOfWeek,
    includeHolidays,
    shifts,
    attribute,
    minCount,
    maxCount,
    description: `「${shiftLabel}」\u306F「${dayTypeLabel}」\u306B「${attrLabel}」\u304C「${boundsText}」 (${hardnessText})`,
  };

  appState = {
    ...appState,
    customRules: [...appState.customRules, newRule],
  };
  renderAllViews();
  triggerAutoOptimizationIfNeeded();
}

export function mergeShiftAliasesPreservingCustom(
  customShiftDefs: readonly CustomShiftDef[],
  existingAliases?: readonly ShiftAliasDef[]
): ShiftAliasDef[] {
  const builtIn = createDefaultShiftAliases(customShiftDefs);
  const builtInCodes = new Set(builtIn.map((a) => a.code));
  const custom = (existingAliases ?? []).filter((a) => !builtInCodes.has(a.code));
  return [...builtIn, ...custom];
}

function renderShiftAliasesList(): void {
  const listEl = document.getElementById("shift-aliases-list");
  if (!listEl) return;
  listEl.replaceChildren();

  const aliases = mergeShiftAliasesPreservingCustom(
    appState.customShiftDefs ?? [],
    appState.shiftAliases
  );
  for (const a of aliases) {
    const row = document.createElement("div");
    row.className = "custom-rule-item";
    const info = document.createElement("div");
    info.className = "checkbox-row";
    const badge = document.createElement("span");
    badge.className = `shift-badge shift-${a.code === "W" ? "W" : a.code === "EN" ? "EN" : "D"}`;
    badge.textContent = a.shortLabel;
    const text = document.createElement("span");
    text.textContent = `\u30B7\u30D5\u30C8\u30B0\u30EB\u30FC\u30D7 [${a.code}]: 「${a.label}」 ➔ 展開対象: [${a.shifts.join(", ")}]`;
    info.append(badge, text);
    row.appendChild(info);
    listEl.appendChild(row);
  }

  for (const cs of appState.customShiftDefs ?? []) {
    const row = document.createElement("div");
    row.className = "custom-rule-item";
    const info = document.createElement("div");
    info.className = "checkbox-row";
    info.style.flexWrap = "wrap";
    info.style.gap = "0.45rem";
    const badge = document.createElement("span");
    badge.className = "shift-badge shift-custom";
    badge.textContent = cs.shortLabel;
    const text = document.createElement("span");
    text.textContent = `\u30AB\u30B9\u30BF\u30E0\u30B7\u30D5\u30C8 [${cs.code}]: 「${cs.label}」 (${formatCustomShiftBaseAndAliases(cs)})`;
    info.append(badge, text);

    const controlsWrap = document.createElement("div");
    controlsWrap.style.display = "flex";
    controlsWrap.style.alignItems = "center";
    controlsWrap.style.gap = "0.35rem";
    controlsWrap.style.flexWrap = "wrap";

    const baseSelect = document.createElement("select");
    baseSelect.className = "toolbar-select";
    baseSelect.style.height = "26px";
    baseSelect.style.fontSize = "0.74rem";
    const curBase = cs.baseShift ?? (cs.countsAsWorkDay ? "D" : "O");
    for (const b of [
      { v: "D", l: "区分:日勤帯(D)" },
      { v: "E", l: "区分:準夜帯(E)" },
      { v: "N", l: "区分:深夜帯(N)" },
      { v: "O", l: "区分:休暇(O)" },
    ] as const) {
      const opt = document.createElement("option");
      opt.value = b.v;
      opt.textContent = b.l;
      if (b.v === curBase) opt.selected = true;
      baseSelect.appendChild(opt);
    }
    baseSelect.addEventListener("change", () => {
      const nextBase = baseSelect.value as "D" | "E" | "N" | "O";
      const nextTimeRange =
        nextBase === "E"
          ? "16:30–01:00"
          : nextBase === "N"
            ? "00:30–09:00"
            : nextBase === "O"
              ? "終日 (休暇)"
              : "09:00–17:00";
      const nextCustom = appState.customShiftDefs.map((d) =>
        d.code === cs.code
          ? {
              ...d,
              baseShift: nextBase,
              timeRange: nextTimeRange,
              countsAsWorkDay: nextBase !== "O",
              overtimeHoursPerShift: nextBase === "O" ? 0 : 0.5,
            }
          : d
      );
      appState = {
        ...appState,
        customShiftDefs: nextCustom,
        shiftAliases: createDefaultShiftAliases(nextCustom),
      };
      renderAllViews();
      triggerAutoOptimizationIfNeeded();
    });
    controlsWrap.appendChild(baseSelect);

    const currentIncluded = getEffectiveIncludedAliases(cs);
    for (const aliasCode of ["W", "D", "EN"] as const) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn-xs-outline";
      const isIncluded = currentIncluded.includes(aliasCode);
      btn.textContent = `${isIncluded ? "✓" : "+"}${aliasCode}\u306B含\u3081\u308B`;
      btn.style.fontSize = "0.72rem";
      if (isIncluded) {
        btn.style.background = "rgba(37, 99, 235, 0.12)";
        btn.style.borderColor = "#2563eb";
        btn.style.color = "#2563eb";
        btn.style.fontWeight = "600";
      }
      btn.addEventListener("click", () => {
        const nextIncluded = isIncluded
          ? currentIncluded.filter((a) => a !== aliasCode)
          : [...currentIncluded, aliasCode];
        const nextCustom = appState.customShiftDefs.map((d) =>
          d.code === cs.code ? { ...d, includedInAliases: nextIncluded } : d
        );
        appState = {
          ...appState,
          customShiftDefs: nextCustom,
          shiftAliases: createDefaultShiftAliases(nextCustom),
        };
        renderAllViews();
        triggerAutoOptimizationIfNeeded();
      });
      controlsWrap.appendChild(btn);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-xs-outline";
    delBtn.textContent = "削除";
    delBtn.addEventListener("click", () => {
      appState = removeCustomShiftFromState(appState, cs.code);
      if (currentSchedule) {
        const cleanedSchedule: MonthlyScheduleMap = {};
        for (const [nId, row] of Object.entries(currentSchedule)) {
          cleanedSchedule[nId] = row.map((s) => (s === cs.code ? "O" : s));
        }
        currentSchedule = cleanedSchedule;
      }
      renderAllViews();
      triggerAutoOptimizationIfNeeded();
    });
    controlsWrap.appendChild(delBtn);

    row.append(info, controlsWrap);
    listEl.appendChild(row);
  }
}

export interface ConfigDocumentLike {
  getElementById(id: string): ({ value?: string; checked?: boolean } | HTMLElement) | null;
}

export function parseStrictConfigInputs(
  rawValues: {
    weekdayDayStaff?: string | null;
    weekendDayStaff?: string | null;
    eveningStaff?: string | null;
    nightStaff?: string | null;
    maxConsecutiveWorkDays?: string | null;
    minMonthlyDaysOff?: string | null;
    minMonthlyWorkDays?: string | null;
    maxMonthlyNightShifts?: string | null;
    maxMonthlyOvertimeHours?: string | null;
    maxAnnualOvertimeHours?: string | null;
  },
  baseConfig: NurseScheduleConfig,
  toggles: {
    preserveCurrentSchedule: boolean;
    enforceSkillCoverage: boolean;
    enforcePreceptorPairs: boolean;
    enforcePrevMonthCarryover: boolean;
    enforce36Agreement: boolean;
    requireWeekendOff: boolean;
    enforceNgPairs: boolean;
    enforceHardRequests: boolean;
  },
  softRuleWeights: Record<string, number>
): { ok: true; config: NurseScheduleConfig } | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const parseField = (
    raw: string | null | undefined,
    existingValue: number,
    label: string,
    minVal: number
  ): number => {
    // Control is not rendered in the DOM -> preserve existing configuration value
    if (raw === null || raw === undefined) {
      return existingValue;
    }
    const trimmed = raw.trim();
    const parsed = parseStrictInt(trimmed);
    if (parsed === null || parsed < minVal) {
      errors.push(`${label} "${raw}" \u306f ${minVal} 以上\u306e整数\u3067入力\u3057\u3066\u304f\u3060\u3055\u3044。`);
      return existingValue;
    }
    return parsed;
  };

  const weekdayDayStaff = parseField(
    rawValues.weekdayDayStaff,
    baseConfig.weekdayDayStaff,
    "平日\u30fb日勤必要人数",
    0
  );
  const weekendDayStaff = parseField(
    rawValues.weekendDayStaff,
    baseConfig.weekendDayStaff,
    "土日\u30fb日勤必要人数",
    0
  );
  const eveningStaff = parseField(
    rawValues.eveningStaff,
    baseConfig.eveningStaff,
    "準夜勤必要人数",
    0
  );
  const nightStaff = parseField(
    rawValues.nightStaff,
    baseConfig.nightStaff,
    "深夜勤必要人数",
    0
  );
  const maxConsecutiveWorkDays = parseField(
    rawValues.maxConsecutiveWorkDays,
    baseConfig.maxConsecutiveWorkDays,
    "最大連勤日数",
    1
  );
  const minMonthlyDaysOff = parseField(
    rawValues.minMonthlyDaysOff,
    baseConfig.minMonthlyDaysOff,
    "月間最低公休日数",
    0
  );
  const minMonthlyWorkDays = parseField(
    rawValues.minMonthlyWorkDays,
    baseConfig.minMonthlyWorkDays,
    "月間最低勤務日数",
    0
  );
  const maxMonthlyNightShifts = parseField(
    rawValues.maxMonthlyNightShifts,
    baseConfig.maxMonthlyNightShifts,
    "月間夜勤上限回数",
    0
  );
  const maxMonthlyOvertimeHours = parseField(
    rawValues.maxMonthlyOvertimeHours,
    baseConfig.maxMonthlyOvertimeHours,
    "36協定 月間時間外上限",
    0
  );
  const maxAnnualOvertimeHours = parseField(
    rawValues.maxAnnualOvertimeHours,
    baseConfig.maxAnnualOvertimeHours,
    "36協定 年間時間外上限",
    0
  );

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  return {
    ok: true,
    config: {
      ...baseConfig,
      ...toggles,
      weekdayDayStaff,
      weekendDayStaff,
      eveningStaff,
      nightStaff,
      maxConsecutiveWorkDays,
      minMonthlyDaysOff,
      minMonthlyWorkDays,
      maxMonthlyNightShifts,
      maxMonthlyOvertimeHours,
      maxAnnualOvertimeHours,
      softRuleWeights,
    },
  };
}

export function parseStrictContractInputs(rawFields: {
  minMonthlyWorkDays: string;
  maxMonthlyWorkDays: string;
  minMonthlyDaysOff: string;
  maxMonthlyNightShifts: string;
  maxConsecutiveWorkDays: string;
}):
  | {
      ok: true;
      values: {
        minMonthlyWorkDays?: number;
        maxMonthlyWorkDays?: number;
        minMonthlyDaysOff?: number;
        maxMonthlyNightShifts?: number;
        maxConsecutiveWorkDays?: number;
      };
    }
  | { ok: false; errors: string[] } {
  const errors: string[] = [];
  const parseOptInt = (raw: string, label: string, minVal: number): number | undefined => {
    const trimmed = raw.trim();
    if (trimmed === "") return undefined;
    const n = parseStrictInt(trimmed);
    if (n === null || n < minVal) {
      errors.push(`${label} "${raw}" \u306f ${minVal} 以上\u306e整数\u3067入力\u3057\u3066\u304f\u3060\u3055\u3044。`);
      return undefined;
    }
    return n;
  };

  const minMonthlyWorkDays = parseOptInt(rawFields.minMonthlyWorkDays, "月間最低勤務日数", 0);
  const maxMonthlyWorkDays = parseOptInt(rawFields.maxMonthlyWorkDays, "月間最大勤務日数", 0);
  const minMonthlyDaysOff = parseOptInt(rawFields.minMonthlyDaysOff, "月間最低公休日数", 0);
  const maxMonthlyNightShifts = parseOptInt(rawFields.maxMonthlyNightShifts, "月間夜勤上限", 0);
  const maxConsecutiveWorkDays = parseOptInt(rawFields.maxConsecutiveWorkDays, "最大連勤日数", 1);

  if (errors.length > 0) {
    return { ok: false, errors };
  }
  return {
    ok: true,
    values: {
      minMonthlyWorkDays,
      maxMonthlyWorkDays,
      minMonthlyDaysOff,
      maxMonthlyNightShifts,
      maxConsecutiveWorkDays,
    },
  };
}

function readWeightSelect(
  doc: ConfigDocumentLike,
  id: string,
  key: string,
  targetWeights: Record<string, number>
): void {
  const sel = doc.getElementById(id);
  if (!sel || !("value" in sel) || typeof sel.value !== "string") return;
  const parsed = parseStrictInt(sel.value);
  if (parsed !== null && parsed > 0) targetWeights[key] = parsed;
  else delete targetWeights[key];
}

export function collectConfigFromDocument(
  doc: ConfigDocumentLike,
  baseConfig: NurseScheduleConfig
): { ok: true; config: NurseScheduleConfig } | { ok: false; errors: string[] } {
  const getInputVal = (id: string): string | null => {
    const el = doc.getElementById(id);
    if (!el || !("value" in el) || typeof el.value !== "string") return null;
    return el.value;
  };
  const isChecked = (id: string, fallback: boolean): boolean => {
    const el = doc.getElementById(id);
    if (!el || !("checked" in el) || typeof el.checked !== "boolean") return fallback;
    return el.checked;
  };

  const nextWeights: Record<string, number> = { ...(baseConfig.softRuleWeights ?? {}) };
  readWeightSelect(doc, "sel-weight-enforce36Agreement", "enforce36Agreement", nextWeights);
  readWeightSelect(doc, "sel-weight-consecutive", "consecutive", nextWeights);
  readWeightSelect(doc, "sel-weight-monthlyDaysOff", "monthlyDaysOff", nextWeights);
  readWeightSelect(doc, "sel-weight-monthlyNightCap", "monthlyNightCap", nextWeights);
  readWeightSelect(doc, "sel-weight-enforcePrevMonthCarryover", "enforcePrevMonthCarryover", nextWeights);
  readWeightSelect(doc, "sel-weight-enforcePreceptorPairs", "enforcePreceptorPairs", nextWeights);
  readWeightSelect(doc, "sel-weight-enforceNgPairs", "enforceNgPairs", nextWeights);
  readWeightSelect(doc, "sel-weight-requireWeekendOff", "requireWeekendOff", nextWeights);
  readWeightSelect(doc, "sel-weight-enforceHardRequests", "enforceHardRequests", nextWeights);

  return parseStrictConfigInputs(
    {
      weekdayDayStaff: getInputVal("cfg-weekdayDayStaff"),
      weekendDayStaff: getInputVal("cfg-weekendDayStaff"),
      eveningStaff: getInputVal("cfg-eveningStaff"),
      nightStaff: getInputVal("cfg-nightStaff"),
      maxConsecutiveWorkDays: getInputVal("cfg-maxConsecutiveWorkDays"),
      minMonthlyDaysOff: getInputVal("cfg-minMonthlyDaysOff"),
      minMonthlyWorkDays: getInputVal("cfg-minMonthlyWorkDays"),
      maxMonthlyNightShifts: getInputVal("cfg-maxMonthlyNightShifts"),
      maxMonthlyOvertimeHours: getInputVal("cfg-maxMonthlyOvertimeHours"),
      maxAnnualOvertimeHours: getInputVal("cfg-maxAnnualOvertimeHours"),
    },
    baseConfig,
    {
      preserveCurrentSchedule: isChecked(
        "chk-preserve-schedule",
        baseConfig.preserveCurrentSchedule !== false
      ),
      enforceSkillCoverage: isChecked("cfg-enforceSkillCoverage", baseConfig.enforceSkillCoverage),
      enforcePreceptorPairs: isChecked(
        "cfg-enforcePreceptorPairs",
        Boolean(baseConfig.enforcePreceptorPairs)
      ),
      enforcePrevMonthCarryover: isChecked(
        "cfg-enforcePrevMonthCarryover",
        baseConfig.enforcePrevMonthCarryover
      ),
      enforce36Agreement: isChecked("cfg-enforce36Agreement", baseConfig.enforce36Agreement),
      requireWeekendOff: isChecked("cfg-enforceWeekendOff", baseConfig.requireWeekendOff),
      enforceNgPairs: isChecked("cfg-enforceNgPairs", baseConfig.enforceNgPairs),
      enforceHardRequests: isChecked("cfg-enforceHardRequests", baseConfig.enforceHardRequests),
    },
    nextWeights
  );
}

function readConfigInputsToState(): boolean {
  const parsed = collectConfigFromDocument(document, appState.config);
  if (!parsed.ok) {
    alert(`条件設定\u306e入力\u30a8\u30e9\u30fc:\n${parsed.errors.join("\n")}`);
    return false;
  }
  appState = { ...appState, config: parsed.config };
  return true;
}

function renderSkillDefsList(): void {
  const listEl = document.getElementById("skill-defs-list");
  if (!listEl) return;
  listEl.replaceChildren();

  const skills = appState.skillDefs ?? createDefaultSkillDefs();
  if (skills.length === 0) {
    const empty = document.createElement("div");
    empty.className = "constraint-card-desc";
    empty.textContent = "現在、登録\u3055\u308C\u3066\u3044\u308B\u30B9\u30AD\u30EB\u30FB属性\u306F\u3042\u308A\u307E\u305B\u3093。";
    listEl.appendChild(empty);
    return;
  }

  for (const s of skills) {
    const row = document.createElement("div");
    row.className = "custom-rule-item";

    const info = document.createElement("div");
    info.className = "checkbox-row";
    const badge = document.createElement("span");
    badge.className = "shift-badge shift-custom";
    badge.textContent = s.shortLabel ?? s.label;

    const totalSatisfying = appState.nurses.filter((n) =>
      doesNurseSatisfySkill(n, s.code, skills)
    ).length;

    const catLabel =
      s.category === "role"
        ? "役割"
        : s.category === "group"
          ? "班"
          : "\u30B9\u30AD\u30EB";
    const subTarget = s.substitutesFor ? getSkillMeta(s.substitutesFor, skills) : null;
    const subNote = subTarget ? ` 【${subTarget.label}\u306E代行可】` : "";

    const text = document.createElement("span");
    text.textContent = `${catLabel}「${s.label}」(該当:${totalSatisfying}名)${subNote}`;
    info.append(badge, text);

    const actionsWrap = document.createElement("div");
    actionsWrap.style.display = "flex";
    actionsWrap.style.alignItems = "center";
    actionsWrap.style.flexWrap = "wrap";
    actionsWrap.style.gap = "0.4rem";

    const makeBoundInput = (
      labelPrefix: string,
      val: number | undefined,
      onChange: (nextVal: number | undefined) => void,
      allowEmpty = false
    ) => {
      const lbl = document.createElement("label");
      lbl.style.display = "inline-flex";
      lbl.style.alignItems = "center";
      lbl.style.gap = "0.2rem";
      lbl.style.fontSize = "0.75rem";
      const sp = document.createElement("span");
      sp.textContent = labelPrefix;
      const inp = document.createElement("input");
      inp.type = "number";
      inp.min = "0";
      inp.max = "15";
      inp.style.width = "46px";
      inp.style.padding = "0.15rem 0.25rem";
      inp.style.fontSize = "0.75rem";
      inp.value = val !== undefined ? String(val) : "";
      if (allowEmpty) inp.placeholder = "-";
      inp.addEventListener("change", () => {
        const raw = inp.value.trim();
        if (allowEmpty && raw === "") {
          onChange(undefined);
        } else {
          const n = Math.max(0, Math.round(Number(raw) || 0));
          onChange(n);
        }
      });
      lbl.append(sp, inp);
      return lbl;
    };

    const updateSkillBound = (patch: Partial<SkillDefinition>) => {
      const nextSkills = (appState.skillDefs ?? createDefaultSkillDefs()).map((item) =>
        item.code === s.code ? { ...item, ...patch } : item
      );
      appState = { ...appState, skillDefs: nextSkills };
      renderAllViews();
      triggerAutoOptimizationIfNeeded();
    };

    const hardSelect = document.createElement("select");
    hardSelect.className = "toolbar-select";
    hardSelect.style.height = "26px";
    hardSelect.style.fontSize = "0.75rem";
    hardSelect.style.padding = "0 0.3rem";
    const skillKey = `skill_${s.code}`;
    const curW = appState.config.softRuleWeights?.[skillKey] ?? 0;
    hardSelect.innerHTML = `
      <option value="0" ${curW === 0 ? "selected" : ""}>🔒 必須</option>
      <option value="15" ${curW === 15 ? "selected" : ""}>⚖️ 弱 (15)</option>
      <option value="30" ${curW === 30 ? "selected" : ""}>⚖️ 中 (30)</option>
      <option value="60" ${curW === 60 ? "selected" : ""}>⚖️ 強 (60)</option>
    `;
    hardSelect.title = `「${s.label}」\u306E人数制約\u306E\u30CF\u30FC\u30C9/\u30BD\u30D5\u30C8切\u308A替\u3048`;
    hardSelect.addEventListener("change", () => {
      const w = Number(hardSelect.value) || 0;
      const nextW = { ...(appState.config.softRuleWeights ?? {}) };
      if (w > 0) nextW[skillKey] = w;
      else delete nextW[skillKey];
      appState = {
        ...appState,
        config: { ...appState.config, softRuleWeights: nextW },
      };
      triggerAutoOptimizationIfNeeded();
    });

    actionsWrap.append(
      makeBoundInput("日≥", s.minDay ?? 0, (v) => updateSkillBound({ minDay: v ?? 0 })),
      makeBoundInput("準≥", s.minEvening ?? 0, (v) => updateSkillBound({ minEvening: v ?? 0 })),
      makeBoundInput("深≥", s.minNight ?? 0, (v) => updateSkillBound({ minNight: v ?? 0 })),
      makeBoundInput("準≤", s.maxEvening, (v) => updateSkillBound({ maxEvening: v }), true),
      makeBoundInput("深≤", s.maxNight, (v) => updateSkillBound({ maxNight: v }), true),
      hardSelect
    );

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-xs-outline";
    delBtn.textContent = "削除";
    delBtn.addEventListener("click", () => {
      const { updatedState } = applyChatOperationsToState(appState, [
        { op: "remove_skill_def", skillName: s.label },
      ]);
      appState = updatedState;
      renderAllViews();
      triggerAutoOptimizationIfNeeded();
    });
    actionsWrap.appendChild(delBtn);

    row.append(info, actionsWrap);
    listEl.appendChild(row);
  }
}

function renderCustomRulesList(): void {
  const listEl = $("custom-rules-list");
  listEl.replaceChildren();

  const customShifts = appState.customShiftDefs ?? [];
  const nursesWithContractOverrides = appState.nurses.filter(
    (n) =>
      typeof n.minMonthlyWorkDays === "number" ||
      typeof n.maxMonthlyWorkDays === "number" ||
      typeof n.minMonthlyDaysOff === "number" ||
      typeof n.maxMonthlyNightShifts === "number" ||
      typeof n.maxConsecutiveWorkDays === "number" ||
      Boolean(n.forbiddenShifts && n.forbiddenShifts.length > 0) ||
      Boolean(n.weekdayOnly) ||
      Boolean(n.holidaysOff)
  );

  const individualRules = appState.customRules.filter((r) => r.kind !== "staffing_rule");
  if (
    individualRules.length === 0 &&
    customShifts.length === 0 &&
    nursesWithContractOverrides.length === 0
  ) {
    const empty = document.createElement("div");
    empty.className = "constraint-card-desc";
    empty.textContent =
      "現在、追加\u3055\u308C\u305F個別固定\u30EB\u30FC\u30EB\u306F\u3042\u308A\u307E\u305B\u3093（\u30B7\u30D5\u30C8表\u306E\u30DE\u30B9目\u30AF\u30EA\u30C3\u30AF\u3084画面左下\u306EAI\u30C1\u30E3\u30C3\u30C8\u3067追加\u3067\u304D\u307E\u3059）。";
    listEl.appendChild(empty);
    return;
  }

  for (const nurse of nursesWithContractOverrides) {
    const row = document.createElement("div");
    row.className = "custom-rule-item";

    const info = document.createElement("div");
    info.className = "checkbox-row";
    const parts: string[] = [];
    if (typeof nurse.minMonthlyWorkDays === "number") {
      parts.push(`月間最低勤務=${nurse.minMonthlyWorkDays}日`);
    }
    if (typeof nurse.maxMonthlyWorkDays === "number") {
      parts.push(`月間最大勤務=${nurse.maxMonthlyWorkDays}日`);
    }
    if (typeof nurse.minMonthlyDaysOff === "number") {
      parts.push(`月間最低公休=${nurse.minMonthlyDaysOff}日`);
    }
    if (typeof nurse.maxMonthlyNightShifts === "number") {
      parts.push(`月間夜勤上限=${nurse.maxMonthlyNightShifts}回`);
    }
    if (typeof nurse.maxConsecutiveWorkDays === "number") {
      parts.push(`最大連勤=${nurse.maxConsecutiveWorkDays}連勤`);
    }
    if (nurse.forbiddenShifts && nurse.forbiddenShifts.length > 0) {
      if (nurse.forbiddenShifts.includes("D")) parts.push("夜勤専従(日勤免除)");
      else if (nurse.forbiddenShifts.includes("N")) parts.push("深夜勤免除");
      else if (nurse.forbiddenShifts.includes("E")) parts.push("準夜勤免除");
    }
    if (nurse.weekdayOnly) {
      parts.push("平日\u306E\u307F勤務(土日休)");
    }
    if (nurse.holidaysOff) {
      parts.push("祝日休\u307F(祝休)");
    }
    const text = document.createElement("span");
    text.textContent = `👤 個別勤務契約: ${nurse.name}(${nurse.id}) [${parts.join(" / ")}]`;
    info.appendChild(text);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-xs-outline";
    delBtn.textContent = "解除";
    delBtn.addEventListener("click", () => {
      appState = clearNurseContractFromState(appState, nurse.id);
      renderAllViews();
      triggerAutoOptimizationIfNeeded();
    });

    row.append(info, delBtn);
    listEl.appendChild(row);
  }

  for (const cs of customShifts) {
    const row = document.createElement("div");
    row.className = "custom-rule-item";

    const info = document.createElement("div");
    info.className = "checkbox-row";
    const badge = document.createElement("span");
    badge.className = "shift-badge shift-custom";
    badge.textContent = cs.shortLabel;
    const text = document.createElement("span");
    text.textContent = `\u30AB\u30B9\u30BF\u30E0\u30B7\u30D5\u30C8定義: 「${cs.label}」 (\u30B3\u30FC\u30C9:${cs.code} / ${formatCustomShiftBaseAndAliases(cs)})`;
    info.append(badge, text);

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-xs-outline";
    delBtn.textContent = "削除";
    delBtn.addEventListener("click", () => {
      appState = removeCustomShiftFromState(appState, cs.code);
      if (currentSchedule) {
        const cleanedSchedule: MonthlyScheduleMap = {};
        for (const [nId, row] of Object.entries(currentSchedule)) {
          cleanedSchedule[nId] = row.map((s) => (s === cs.code ? "O" : s));
        }
        currentSchedule = cleanedSchedule;
      }
      renderAllViews();
      triggerAutoOptimizationIfNeeded();
    });

    row.append(info, delBtn);
    listEl.appendChild(row);
  }

  // Group multi-day pin_shift / forbid_shift rules for the same nurse & shift so a 17-day leave renders as 1 row
  interface RuleDisplayGroup {
    rules: CustomConstraintRule[];
    description: string;
  }
  const displayGroups: RuleDisplayGroup[] = [];
  const groupedIndexMap = new Map<string, number>();

  for (const rule of individualRules) {
    if (
      (rule.kind === "pin_shift" && rule.nurseId && typeof rule.day === "number" && rule.shift) ||
      (rule.kind === "forbid_shift" && rule.nurseId && typeof rule.day === "number")
    ) {
      const groupKey =
        rule.kind === "pin_shift"
          ? `pin::${rule.nurseId}::${rule.shift}`
          : `forbid::${rule.nurseId}::${(rule.forbidShifts ?? []).join("/")}`;
      const existingIdx = groupedIndexMap.get(groupKey);
      if (existingIdx !== undefined) {
        displayGroups[existingIdx].rules.push(rule);
      } else {
        groupedIndexMap.set(groupKey, displayGroups.length);
        displayGroups.push({
          rules: [rule],
          description: rule.description,
        });
      }
    } else {
      displayGroups.push({
        rules: [rule],
        description: rule.description,
      });
    }
  }

  for (const grp of displayGroups) {
    if (grp.rules.length > 1) {
      const r0 = grp.rules[0];
      const nurse = appState.nurses.find((n) => n.id === r0.nurseId);
      const nurseLabel = nurse ? `${nurse.name}(${nurse.id})` : r0.nurseId;
      const days = Array.from(new Set(grp.rules.map((r) => r.day!))).sort((a, b) => a - b);
      const isContiguous = days[days.length - 1] - days[0] + 1 === days.length;
      const spanText = isContiguous
        ? `${appState.config.month}/${days[0]}〜${appState.config.month}/${days[days.length - 1]} (計${days.length}日間)`
        : `${days.map((d) => `${appState.config.month}/${d}`).join("\u30FB")} (計${days.length}日間)`;
      if (r0.kind === "pin_shift") {
        const shiftMeta = getShiftMeta(r0.shift ?? "O", appState.customShiftDefs);
        grp.description = `${spanText}: ${nurseLabel} \u3092「${shiftMeta.label}(${shiftMeta.shortLabel})」\u306B固定`;
      } else {
        const shifts = (r0.forbidShifts ?? ["E", "N"]).join("/");
        grp.description = `${spanText}: ${nurseLabel} \u306E [${shifts}] \u30B7\u30D5\u30C8配置\u3092禁止`;
      }
    }

    const row = document.createElement("div");
    row.className = "custom-rule-item";

    const label = document.createElement("label");
    label.className = "checkbox-row";
    const chk = document.createElement("input");
    chk.type = "checkbox";
    chk.checked = grp.rules.every((r) => r.enabled);
    chk.addEventListener("change", () => {
      for (const r of grp.rules) {
        r.enabled = chk.checked;
      }
      triggerAutoOptimizationIfNeeded();
    });
    const text = document.createElement("span");
    text.textContent = `📌 ${grp.description}`;
    label.append(chk, text);

    const actionsWrap = document.createElement("div");
    actionsWrap.style.display = "flex";
    actionsWrap.style.alignItems = "center";
    actionsWrap.style.gap = "0.35rem";

    const firstRule = grp.rules[0];
    if (firstRule && firstRule.kind !== "level_night_shifts") {
      const hardSelect = document.createElement("select");
      hardSelect.className = "toolbar-select";
      hardSelect.style.height = "26px";
      hardSelect.style.fontSize = "0.74rem";
      const curHard = firstRule.isHard !== false;
      const curW = firstRule.penaltyWeight ?? 40;
      const curVal = curHard ? "hard" : `soft:${curW}`;
      const hOpts = [
        { val: "hard", label: "🔒 必須(\u30CF\u30FC\u30C9)" },
        { val: "soft:15", label: "⚖️ \u306A\u308B\u3079\u304F(重\u307F:15)" },
        { val: "soft:40", label: "⚖️ \u306A\u308B\u3079\u304F(重\u307F:40)" },
        { val: "soft:90", label: "⚖️ \u306A\u308B\u3079\u304F(重\u307F:90)" },
      ];
      for (const o of hOpts) {
        const opt = document.createElement("option");
        opt.value = o.val;
        opt.textContent = o.label;
        if (o.val === curVal) opt.selected = true;
        hardSelect.appendChild(opt);
      }
      if (!curHard && !hOpts.some((o) => o.val === curVal)) {
        const customOpt = document.createElement("option");
        customOpt.value = curVal;
        customOpt.textContent = `⚖️ \u306A\u308B\u3079\u304F(重\u307F:${curW})`;
        customOpt.selected = true;
        hardSelect.appendChild(customOpt);
      }
      hardSelect.addEventListener("change", () => {
        const v = hardSelect.value;
        const isHard = v === "hard";
        const w = isHard ? undefined : Number(v.split(":")[1]) || 40;
        for (const r of grp.rules) {
          r.isHard = isHard ? undefined : false;
          r.penaltyWeight = w;
        }
        triggerAutoOptimizationIfNeeded();
      });
      actionsWrap.appendChild(hardSelect);
    }

    const delBtn = document.createElement("button");
    delBtn.type = "button";
    delBtn.className = "btn-xs-outline";
    delBtn.textContent = "削除";
    delBtn.addEventListener("click", () => {
      const idSet = new Set(grp.rules.map((r) => r.id));
      appState = {
        ...appState,
        customRules: appState.customRules.filter((r) => !idSet.has(r.id)),
      };
      renderCustomRulesList();
      triggerAutoOptimizationIfNeeded();
    });
    actionsWrap.appendChild(delBtn);

    row.append(label, actionsWrap);
    listEl.appendChild(row);
  }
}

// ==================== TAB 3: 30 STAFF PROFILES & COMPATIBILITY ====================
function renderStaffProfilesTab(): void {
  const relList = $("relations-list");
  const tbody = $("staff-profile-tbody");
  relList.replaceChildren();
  tbody.replaceChildren();

  const staffBadge = document.getElementById("badge-staff-count");
  if (staffBadge) {
    staffBadge.textContent = String(appState.nurses.length);
  }

  const relCountBadge = document.getElementById("badge-relations-count");

  const catGenBtn = document.getElementById("btn-cat-generate-sample");
  const catClearBtn = document.getElementById("btn-cat-clear-blank");
  const nextBanner = document.getElementById("staff-next-step-banner");
  const nextMsg = document.getElementById("staff-next-step-message");

  if (appState.nurses.length === 0) {
    if (relCountBadge) {
      relCountBadge.textContent = "0組";
    }
    if (catGenBtn) {
      catGenBtn.className = "btn-solve-primary";
      catGenBtn.textContent = "🎲 \u30B5\u30F3\u30D7\u30EB\u30C7\u30FC\u30BF\u3092読\u307F込\u3080";
    }
    if (catClearBtn) catClearBtn.hidden = true;
    if (nextBanner) nextBanner.hidden = true;

    const emptyRel = document.createElement("div");
    emptyRel.style.color = "var(--text-sumi-secondary)";
    emptyRel.style.fontSize = "0.85rem";
    emptyRel.style.padding = "0.5rem 0";
    emptyRel.textContent = "現在、\u30B9\u30BF\u30C3\u30D5\u304A\u3088\u3073\u30DA\u30A2制約\u306F登録\u3055\u308C\u3066\u3044\u307E\u305B\u3093（白紙\u30E2\u30FC\u30C9）。";
    relList.appendChild(emptyRel);

    const emptyTr = document.createElement("tr");
    const emptyTd = document.createElement("td");
    emptyTd.colSpan = 7;
    emptyTd.style.textAlign = "center";
    emptyTd.style.padding = "2.5rem 1rem";
    emptyTd.style.color = "var(--text-sumi-secondary)";
    emptyTd.innerHTML =
      `📄 <strong>\u30B9\u30BF\u30C3\u30D5\u30C7\u30FC\u30BF\u304C未登録\u3067\u3059（白紙\u30E2\u30FC\u30C9）</strong><br>` +
      `<span style="font-size: 0.82rem; margin-top: 0.4rem; display: inline-block;">上\u306E「🎲 \u30B5\u30F3\u30D7\u30EB\u30C7\u30FC\u30BF\u3092読\u307F込\u3080」\u30DC\u30BF\u30F3\u3092押\u3059\u304B、「📂 CSV\u30A4\u30F3\u30DD\u30FC\u30C8」\u3067名簿\u30D5\u30A1\u30A4\u30EB\u3092読\u307F込\u3093\u3067\u304F\u3060\u3055\u3044。</span>`;
    emptyTr.appendChild(emptyTd);
    tbody.appendChild(emptyTr);
    return;
  }

  if (catGenBtn) {
    catGenBtn.className = "btn-toolbar-outline";
    catGenBtn.textContent = "🎲 \u30B5\u30F3\u30D7\u30EB再生成";
  }
  if (catClearBtn) catClearBtn.hidden = false;
  if (nextBanner) {
    nextBanner.hidden = false;
    if (nextMsg) {
      nextMsg.textContent = `✅ 基礎\u30C7\u30FC\u30BF\u306E準備完了（${appState.nurses.length}名）。「⚙️ 条件\u30FB\u30EB\u30FC\u30EB設定」\u3067制約\u3092確認\u30FB調整\u3059\u308B\u304B、「⚡ \u30B7\u30D5\u30C8\u3092自動作成」\u3067\u30B7\u30D5\u30C8\u3092編成\u3057\u3066\u304F\u3060\u3055\u3044。`;
    }
  }

  if (relCountBadge) {
    const ngCount = appState.relations.filter((r) => r.type === "ng_pair").length;
    const precCount = appState.relations.filter((r) => r.type === "preceptor").length;
    relCountBadge.textContent = `${appState.relations.length}組 (NG:${ngCount} / 指導:${precCount})`;
  }

  const nurseById = new Map(appState.nurses.map((n) => [n.id, n]));

  for (const rel of appState.relations) {
    const nA = nurseById.get(rel.nurseA);
    const nB = nurseById.get(rel.nurseB);
    if (!nA || !nB) continue;

    const pill = document.createElement("div");
    pill.className = `relation-pill ${
      rel.type === "ng_pair" ? "relation-ng" : "relation-preceptor"
    }`;
    const span = document.createElement("span");
    span.textContent =
      rel.type === "ng_pair"
        ? `⚡ 相性NG: ${nA.name} × ${nB.name}`
        : `🌱 指導\u30DA\u30A2: ${nA.name} ➔ ${nB.name}`;
    pill.appendChild(span);

    const hardSelect = document.createElement("select");
    hardSelect.className = "toolbar-select";
    hardSelect.style.height = "24px";
    hardSelect.style.fontSize = "0.72rem";
    hardSelect.style.marginLeft = "0.25rem";
    const curHard = rel.isHard !== false;
    const curW = rel.penaltyWeight ?? 40;
    const curVal = curHard ? "hard" : `soft:${curW}`;
    for (const o of [
      { val: "hard", label: "🔒必須" },
      { val: "soft:15", label: "⚖️重\u307F:15" },
      { val: "soft:40", label: "⚖️重\u307F:40" },
      { val: "soft:90", label: "⚖️重\u307F:90" },
    ]) {
      const opt = document.createElement("option");
      opt.value = o.val;
      opt.textContent = o.label;
      if (o.val === curVal) opt.selected = true;
      hardSelect.appendChild(opt);
    }
    hardSelect.addEventListener("change", () => {
      const v = hardSelect.value;
      const isHard = v === "hard";
      const w = isHard ? undefined : Number(v.split(":")[1]) || 40;
      rel.isHard = isHard ? undefined : false;
      rel.penaltyWeight = w;
      triggerAutoOptimizationIfNeeded();
    });
    pill.appendChild(hardSelect);

    if (rel.type === "ng_pair") {
      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn-xs-outline";
      delBtn.textContent = "解除";
      delBtn.addEventListener("click", () => {
        appState = {
          ...appState,
          relations: appState.relations.filter((r) => r.id !== rel.id),
        };
        renderStaffProfilesTab();
        triggerAutoOptimizationIfNeeded();
      });
      pill.appendChild(delBtn);
    }

    relList.appendChild(pill);
  }

  for (const nurse of appState.nurses) {
    const tr = document.createElement("tr");

    const tdId = document.createElement("td");
    tdId.textContent = nurse.id;

    const tdName = document.createElement("td");
    tdName.style.fontWeight = "600";
    tdName.textContent = `${nurse.name} (${nurse.yearsExp}年目)`;

    const allSkillDefs = appState.skillDefs ?? createDefaultSkillDefs();
    const tdAttributes = document.createElement("td");
    const skillsWrap = document.createElement("div");
    skillsWrap.style.display = "flex";
    skillsWrap.style.flexWrap = "wrap";
    skillsWrap.style.gap = "0.25rem";
    skillsWrap.style.alignItems = "center";

    // 1. Group & Role badges (所属区分)
    const groupAndRoleDefs = allSkillDefs.filter(
      (sd) => (sd.category === "group" || sd.category === "role") && nurse.skills.includes(sd.code)
    );
    for (const sd of groupAndRoleDefs) {
      const badge = document.createElement("span");
      badge.className = "role-pill";
      badge.style.fontWeight = "600";
      badge.textContent = sd.badge || sd.shortLabel || sd.label;
      skillsWrap.appendChild(badge);
    }

    // 2. Skill toggles (臨床)
    const activeSkillDefs = allSkillDefs.filter(
      (sd) => (sd.category ?? "skill") === "skill"
    );
    for (const sd of activeSkillDefs) {
      const hasSkill = nurse.skills.includes(sd.code);
      const skillBtn = document.createElement("button");
      skillBtn.type = "button";
      skillBtn.className = "btn-xs-outline";
      skillBtn.style.padding = "0.1rem 0.38rem";
      skillBtn.style.fontSize = "0.72rem";
      if (hasSkill) {
        skillBtn.style.background = "var(--accent-soft, rgba(37, 99, 235, 0.12))";
        skillBtn.style.borderColor = "var(--primary, #2563eb)";
        skillBtn.style.color = "var(--primary, #2563eb)";
        skillBtn.style.fontWeight = "600";
      } else {
        skillBtn.style.opacity = "0.45";
      }
      skillBtn.textContent = `${hasSkill ? "✓" : "+"}${sd.shortLabel}`;
      skillBtn.title = `\u30AF\u30EA\u30C3\u30AF\u3067「${sd.label}」\u30B9\u30AD\u30EB\u3092${hasSkill ? "解除" : "付与"} (${nurse.name})`;
      skillBtn.addEventListener("click", () => {
        appState = {
          ...appState,
          nurses: appState.nurses.map((n) =>
            n.id === nurse.id
              ? {
                  ...n,
                  skills: hasSkill
                    ? n.skills.filter((sk) => sk !== sd.code)
                    : [...n.skills, sd.code],
                }
              : n
          ),
        };
        renderAllViews();
        triggerAutoOptimizationIfNeeded();
      });
      skillsWrap.appendChild(skillBtn);
    }

    const contractBtn = document.createElement("button");
    contractBtn.type = "button";
    contractBtn.className = "btn-xs-outline";
    contractBtn.style.padding = "0.1rem 0.38rem";
    contractBtn.style.fontSize = "0.72rem";
    contractBtn.textContent = nurse.nightOk ? "🌙夜勤可" : "☀️日勤専従";
    contractBtn.title = "\u30AF\u30EA\u30C3\u30AF\u3067「夜勤可 ⇄ 日勤専従(夜勤免除)」\u3092切\u308A替\u3048";
    if (!nurse.nightOk) {
      contractBtn.style.background = "rgba(245, 158, 11, 0.15)";
      contractBtn.style.borderColor = "#d97706";
      contractBtn.style.color = "#b45309";
      contractBtn.style.fontWeight = "600";
    }
    contractBtn.addEventListener("click", () => {
      appState = {
        ...appState,
        nurses: appState.nurses.map((n) =>
          n.id === nurse.id ? { ...n, nightOk: !n.nightOk } : n
        ),
      };
      renderAllViews();
      triggerAutoOptimizationIfNeeded();
    });
    skillsWrap.appendChild(contractBtn);

    if (nurse.maxMonthlyNightShifts !== undefined) {
      const capSpan = document.createElement("span");
      capSpan.className = "role-pill";
      capSpan.textContent = `夜勤上限:${nurse.maxMonthlyNightShifts}回`;
      skillsWrap.appendChild(capSpan);
    }
    if (nurse.minMonthlyDaysOff !== undefined) {
      const offSpan = document.createElement("span");
      offSpan.className = "role-pill";
      offSpan.textContent = `公休:${nurse.minMonthlyDaysOff}日+`;
      skillsWrap.appendChild(offSpan);
    }
    if (nurse.maxMonthlyWorkDays !== undefined) {
      const maxWSpan = document.createElement("span");
      maxWSpan.className = "role-pill";
      maxWSpan.textContent = `勤務上限:${nurse.maxMonthlyWorkDays}日`;
      skillsWrap.appendChild(maxWSpan);
    }
    if (nurse.maxConsecutiveWorkDays !== undefined) {
      const consecSpan = document.createElement("span");
      consecSpan.className = "role-pill";
      consecSpan.textContent = `${nurse.maxConsecutiveWorkDays}連勤\u307E\u3067`;
      skillsWrap.appendChild(consecSpan);
    }
    if (nurse.weekdayOnly) {
      const wkSpan = document.createElement("span");
      wkSpan.className = "role-pill";
      wkSpan.textContent = "平日\u306E\u307F(土日休)";
      skillsWrap.appendChild(wkSpan);
    }
    if (nurse.holidaysOff) {
      const holSpan = document.createElement("span");
      holSpan.className = "role-pill";
      holSpan.textContent = "祝日休\u307F";
      skillsWrap.appendChild(holSpan);
    }
    if (nurse.forbiddenShifts && nurse.forbiddenShifts.length > 0) {
      const fbSpan = document.createElement("span");
      fbSpan.className = "role-pill";
      fbSpan.textContent = nurse.forbiddenShifts.includes("D")
        ? "夜勤専従(D免除)"
        : `免除:${nurse.forbiddenShifts.join("/")}`;
      skillsWrap.appendChild(fbSpan);
    }

    const editContractBtn = document.createElement("button");
    editContractBtn.type = "button";
    editContractBtn.className = "btn-xs-outline";
    editContractBtn.style.padding = "0.1rem 0.42rem";
    editContractBtn.style.fontSize = "0.72rem";
    editContractBtn.textContent = "⚙️ 契約編集";
    editContractBtn.title = `${nurse.name}\u306E契約\u30D7\u30EA\u30BB\u30C3\u30C8\u30FB月間上限\u30FB曜日/祝日条件\u3092編集`;
    editContractBtn.addEventListener("click", () => {
      openNurseContractDialog(nurse);
    });
    skillsWrap.appendChild(editContractBtn);

    tdAttributes.appendChild(skillsWrap);

    const tdPrev = document.createElement("td");
    const streak = getPrevMonthTailWorkStreak(nurse.prevMonthShifts, appState.customShiftDefs);
    tdPrev.textContent = `${nurse.prevMonthShifts
      .map((s) => getShiftMeta(s, appState.customShiftDefs).shortLabel)
      .join("-")} (末${streak}連)`;

    const td36 = document.createElement("td");
    const y36 = nurse.yearly36Stats;
    td36.textContent = `残業 ${y36.prev11MonthsOvertimeHours}h / 勤務 ${y36.prev11MonthsWorkDays}日 / 夜勤 ${y36.prev11MonthsNightShifts}回 / 有休 ${y36.paidLeaveDaysTaken}日`;
    if (y36.prev11MonthsOvertimeHours >= appState.config.maxAnnualOvertimeHours - 48) {
      td36.className = "stat-36-warn";
    }

    const tdPrefs = document.createElement("td");
    const nPrefs = appState.preferences.filter((p) => p.nurseId === nurse.id);
    tdPrefs.textContent =
      nPrefs.length > 0
        ? nPrefs
            .map(
              (p) =>
                `${p.day}日:${getShiftMeta(p.shift, appState.customShiftDefs).shortLabel}${
                  p.isHard ? "[確]" : "[希]"
                }`
            )
            .join(", ")
        : "\u306A\u3057";

    const tdStats = document.createElement("td");
    const summary = currentEvaluation?.nurseSummaries[nurse.id];
    if (summary) {
      const customParts = (appState.customShiftDefs ?? [])
        .map((cs) => `${cs.shortLabel}:${summary.counts[cs.code] ?? 0}`)
        .join(" / ");
      const customSuffix = customParts ? ` / ${customParts}` : "";
      tdStats.textContent = `日:${summary.counts.D} / 準:${summary.counts.E} / 深:${summary.counts.N} / 休:${summary.counts.O}${customSuffix} ｜ 当月+${summary.estMonthOvertimeHours}h ➔ 年計${summary.projectedAnnualOvertimeHours}h (残${summary.remainingAnnual36Hours}h)`;
      if (summary.is36Warning) {
        tdStats.className = "stat-36-warn";
      }
    } else {
      tdStats.textContent = "-";
    }

    tr.append(tdId, tdName, tdAttributes, tdPrev, td36, tdPrefs, tdStats);
    tbody.appendChild(tr);
  }
}

function renderModelInspectorSection(): void {
  const codeEl = $("washi-code-preview");
  const lpEl = $("washi-lp-preview");
  const statsBadge = $("lp-stats-badge");

  codeEl.textContent =
    lastSolveOutcome?.modelCodePreview ?? generateWashiCodePreview(appState);
  lpEl.textContent =
    lastSolveOutcome?.lpPreview ?? "計算後\u306B CPLEX LP 形式\u306E式\u304C表示\u3055\u308C\u307E\u3059。";
  if (lastSolveOutcome) {
    statsBadge.textContent = `${lastSolveOutcome.numVariables} vars / ${lastSolveOutcome.numConstraints} constraints`;
  }
}

function renderAllViews(): void {
  renderStatusAndConflictBar();
  renderScheduleMatrix();
  syncConfigInputsFromState();
  renderStaffProfilesTab();
  renderModelInspectorSection();
}

// ==================== SINGLE-FLIGHT COALESCE SOLVER RUNNER (NEVER FREEZES OR DROPS) ====================
async function runWashiOptimization(): Promise<WashiSolveOutcome | null> {
  if (appState.nurses.length === 0) {
    appendChatMessage({
      role: "assistant",
      senderLabel: "🏥 AI \u30B7\u30D5\u30C8相談",
      initialText:
        "⚠️ **\u30B9\u30BF\u30C3\u30D5\u30C7\u30FC\u30BF\u304C未登録\u3067\u3059（白紙\u30E2\u30FC\u30C9）**\n" +
        "\u307E\u305A\u306F右上\u306E **「✨ \u30B5\u30F3\u30D7\u30EB生成」** \u3092押\u3057\u306630名\u306E\u30B5\u30F3\u30D7\u30EB\u30C7\u30FC\u30BF\u3092読\u307F込\u3080\u304B、**「📂 CSV読込」** \u304B\u3089\u304A手元\u306E名簿CSV\u3092取\u308A込\u3093\u3067\u304F\u3060\u3055\u3044。",
    });
    renderAllViews();
    return null;
  }

  if (activeSolvePromise) {
    // Coalesce: request a fresh solve of the latest state, abort the superseded HiGHS solve,
    // and return the shared in-flight promise so callers await the latest coalesced outcome.
    pendingSolveRequested = true;
    activeSolveAbortController?.abort();
    return activeSolvePromise;
  }

  isSolving = true;
  renderStatusAndConflictBar();

  activeSolvePromise = (async () => {
    try {
      do {
        pendingSolveRequested = false;
        activeSolveAbortController = new AbortController();
        const signal = activeSolveAbortController.signal;

        // Yield to browser paint so status updates smoothly
        await new Promise((r) => setTimeout(r, 16));
        if (pendingSolveRequested) continue;

        const outcome = await solveNurseScheduleWithWashi(appState, {
          signal,
          timeLimit: 2.5,
          useWorker: isBrowserWebWorkerAvailable(),
          referenceSchedule: currentSchedule,
        });

        // If superseded by a newer click while solving, loop immediately with latest appState
        if (pendingSolveRequested) continue;

        lastSolveOutcome = outcome;
        if (outcome.schedule && outcome.evaluation) {
          currentSchedule = outcome.schedule;
          currentEvaluation = outcome.evaluation;
        } else if (outcome.status === "Infeasible") {
          currentEvaluation = null;
        }
      } while (pendingSolveRequested);

      return lastSolveOutcome;
    } finally {
      isSolving = false;
      activeSolveAbortController = null;
      activeSolvePromise = null;
      renderAllViews();
    }
  })();

  return activeSolvePromise;
}

export function buildDiagnosticCheckOutcome(params: {
  state: NurseSchedulingState;
  diag: { status: "Sat" | "Unsat"; conflicts: ConstraintMeta[]; rawNames: string[] };
  diagTimeMs: number;
  lastSolveOutcome: WashiSolveOutcome | null;
  currentSchedule: MonthlyScheduleMap | null;
  currentEvaluation: ScheduleEvaluationReport | null;
}): WashiSolveOutcome {
  const {
    state,
    diag,
    diagTimeMs,
    lastSolveOutcome: prevOutcome,
    currentSchedule: prevSched,
    currentEvaluation: prevEval,
  } = params;
  const isUnsat = diag.status === "Unsat";
  const hasSolvedSchedule =
    !isUnsat &&
    prevSched !== null &&
    (prevOutcome?.status === "Optimal" || prevOutcome?.status === "Feasible");

  return {
    status: isUnsat ? "Infeasible" : hasSolvedSchedule ? prevOutcome!.status : "Sat",
    solverUsed: "HiGHS (WASM)",
    buildTimeMs: prevOutcome?.buildTimeMs ?? 0,
    solveTimeMs: diagTimeMs,
    numVariables: prevOutcome?.numVariables ?? 0,
    numConstraints: prevOutcome?.numConstraints ?? 0,
    objectiveValue: hasSolvedSchedule ? (prevOutcome?.objectiveValue ?? null) : null,
    validatedByWashi: hasSolvedSchedule ? Boolean(prevOutcome?.validatedByWashi) : false,
    maxViolation: hasSolvedSchedule ? (prevOutcome?.maxViolation ?? 0) : 0,
    schedule: hasSolvedSchedule ? prevSched : null,
    evaluation: hasSolvedSchedule ? prevEval : null,
    lpPreview: prevOutcome?.lpPreview ?? "",
    modelCodePreview: prevOutcome?.modelCodePreview ?? generateWashiCodePreview(state),
    conflicts: diag.conflicts,
    rawConflictNames: diag.rawNames,
    diffFromPrevious: hasSolvedSchedule ? (prevOutcome?.diffFromPrevious ?? null) : null,
  };
}

async function runExplicitConflictDiagnosis(): Promise<WashiSolveOutcome | null> {
  if (activeSolvePromise) {
    await activeSolvePromise;
  }
  if (isSolving) return lastSolveOutcome;
  isSolving = true;
  renderStatusAndConflictBar();
  await new Promise((r) => setTimeout(r, 16));

  try {
    const t0 = performance.now();
    const diag = await diagnoseNurseScheduleWithHiGHS(appState, {
      useWorker: isBrowserWebWorkerAvailable(),
    });
    const diagTimeMs = Math.max(1, Math.round(performance.now() - t0));
    const diagOutcome = buildDiagnosticCheckOutcome({
      state: appState,
      diag,
      diagTimeMs,
      lastSolveOutcome,
      currentSchedule,
      currentEvaluation,
    });
    lastSolveOutcome = diagOutcome;

    if (diag.status === "Unsat") {
      appendChatMessage({
        role: "system",
        senderLabel: "🔍 矛盾\u30FB違反\u30C1\u30A7\u30C3\u30AF結果",
        initialText:
          `### 🚨 衝突\u3057\u3066\u3044\u308B\u30EB\u30FC\u30EB\u304C検出\u3055\u308C\u307E\u3057\u305F (${diag.conflicts.length}件)\n` +
          diag.conflicts.slice(0, 6).map((c) => `- ${c.labelJa}`).join("\n"),
      });
    } else if (currentEvaluation && currentEvaluation.violations.length > 0) {
      appendChatMessage({
        role: "system",
        senderLabel: "🔍 矛盾\u30FB違反\u30C1\u30A7\u30C3\u30AF結果",
        initialText:
          `### ⚠️ 現在\u306E\u30B7\u30D5\u30C8表\u306B手動固定等\u306B\u3088\u308B注意箇所\u304C\u3042\u308A\u307E\u3059 (${currentEvaluation.violations.length}件)\n` +
          currentEvaluation.violations
            .slice(0, 5)
            .map((v) => `- ${v.message}`)
            .join("\n"),
      });
    } else if (currentSchedule !== null && diagOutcome.validatedByWashi) {
      appendChatMessage({
        role: "system",
        senderLabel: "🔍 矛盾\u30FB違反\u30C1\u30A7\u30C3\u30AF結果",
        initialText:
          `### ✅ 整合性\u30C1\u30A7\u30C3\u30AF完了（矛盾\u30FB違反 0件）\n` +
          `- **現在\u306e最適化\u30b7\u30d5\u30c8表**: **\u30eb\u30fc\u30eb違反 0件**\n` +
          `- **WaSHI \`verify()\` 数理検証**: **全制約\u30af\u30ea\u30a2 (最大誤差 ${diagOutcome.maxViolation})**`,
      });
    } else {
      appendChatMessage({
        role: "system",
        senderLabel: "🔍 矛盾\u30FB違反\u30C1\u30A7\u30C3\u30AF結果",
        initialText:
          `### ✅ 制約整合\u30c1\u30a7\u30c3\u30af完了（制約矛盾 0件 / 未最適化）\n` +
          `- **制約定義間\u306e矛盾診断**: 明確\u306a競合\u306f検出\u3055\u308c\u307e\u305b\u3093\u3067\u3057\u305f。\n` +
          `- **\u30b7\u30d5\u30c8表生成 & \`verify()\` 検証**: 未実行（「⚡ \u30b7\u30d5\u30c8\u3092自動作成」\u3067全制約\u306e数理検証\u3092実行\u3057\u3066\u304f\u3060\u3055\u3044）`,
      });
    }
    return diagOutcome;
  } finally {
    isSolving = false;
    renderAllViews();
  }
}

// ==================== SHIFT CELL MODAL DIALOG (<dialog closedby="any">) ====================
function getSelectedCellApplyMode(): "pin_hard" | "pref_soft" | "forbid" {
  const checked = document.querySelector<HTMLInputElement>(
    'input[name="cell-apply-mode"]:checked'
  );
  if (checked?.value === "pref_soft" || checked?.value === "forbid") {
    return checked.value;
  }
  return "pin_hard";
}

function renderCellDialogShiftButtons(): void {
  const dialog = $("shift-cell-dialog") as HTMLDialogElement;
  const btnsEl = $("cell-dialog-shift-buttons");
  btnsEl.replaceChildren();

  const mode = getSelectedCellApplyMode();
  const modeSuffix =
    mode === "pref_soft"
      ? " \u3092希望登録"
      : mode === "forbid"
        ? " \u3092禁止\u3057\u3066再計算"
        : " \u306B固定\u3057\u3066再計算";

  const baseCodes: BuiltInShiftCode[] = ["D", "E", "N", "O", "W", "EN"];
  const allShiftChoices: Array<{
    code: ShiftCode;
    shortLabel: string;
    label: string;
    colorClass: string;
  }> = baseCodes.map((code) => {
    const meta = getLocalizedShiftMeta(
      code,
      currentLocale,
      appState.customShiftDefs,
      appState.shiftAliases
    );
    return {
      code,
      shortLabel: meta.shortLabel,
      label: meta.label,
      colorClass: meta.colorClass,
    };
  });
  for (const cs of appState.customShiftDefs ?? []) {
    allShiftChoices.push({
      code: cs.code,
      shortLabel: cs.shortLabel,
      label: cs.label,
      colorClass: "shift-custom",
    });
  }
  for (const alias of appState.shiftAliases ?? []) {
    if (alias.code === "W" || alias.code === "D" || alias.code === "EN") continue;
    allShiftChoices.push({
      code: alias.code,
      shortLabel: alias.shortLabel,
      label: `${alias.label} (${alias.shifts.join("/")})`,
      colorClass: "shift-W",
    });
  }

  for (const choice of allShiftChoices) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "btn-pin-shift";
    const badge = document.createElement("span");
    badge.className = `shift-badge ${choice.colorClass}`;
    badge.textContent = choice.shortLabel;
    const strong = document.createElement("strong");
    strong.textContent = choice.label;
    btn.append(badge, document.createTextNode(" "), strong, document.createTextNode(modeSuffix));
    btn.addEventListener("click", () => {
      if (!selectedCellContext) return;
      const { nurseId, day: targetDay } = selectedCellContext;
      dialog.close();
      applyCellShiftChoice(nurseId, targetDay, choice.code, getSelectedCellApplyMode(), true);
    });
    btnsEl.appendChild(btn);
  }
}

function openShiftCellDialog(nurse: NurseProfile, day: number): void {
  selectedCellContext = { nurseId: nurse.id, day };
  const dialog = $("shift-cell-dialog") as HTMLDialogElement;
  const titleEl = $("cell-dialog-title");
  const bodyEl = $("cell-dialog-body");

  const dow = getDayOfWeek(appState.config.year, appState.config.month, day);
  const holidayName = getJapaneseHolidayName(appState.config.year, appState.config.month, day);
  const currentShift: ShiftCode = currentSchedule?.[nurse.id]?.[day - 1] ?? "O";
  const currentMeta = getLocalizedShiftMeta(currentShift, currentLocale, appState.customShiftDefs);
  const localizedNurseName = getLocalizedNurseName(nurse.id, nurse.name, currentLocale);
  const weekdayNames = WEEKDAY_SHORT_I18N[currentLocale];
  titleEl.textContent = `${localizedNurseName} — ${appState.config.month}/${day} (${weekdayNames[dow]}${
    holidayName && currentLocale === "ja" ? `\u30FB祝日:${holidayName}` : ""
  })`;

  bodyEl.replaceChildren();
  const allSkillDefs = appState.skillDefs ?? createDefaultSkillDefs();
  const heldAttrLabels = allSkillDefs
    .filter((sd) => nurse.skills.includes(sd.code))
    .map((sd) => sd.shortLabel || sd.label)
    .join("\u30FB");
  const infoLines: string[] = [
    `現在\u306E\u30B7\u30D5\u30C8: ${currentMeta.label} (${currentMeta.shortLabel})`,
    `属性\u30FB\u30B9\u30AD\u30EB: ${heldAttrLabels || "\u306A\u3057"} (${
      nurse.nightOk ? "夜勤可" : "日勤専従"
    })`,
    `前月末\u306E\u30B7\u30D5\u30C8: ${nurse.prevMonthShifts
      .map((s) => getLocalizedShiftMeta(s, currentLocale, appState.customShiftDefs).shortLabel)
      .join(" → ")} (前月末${getPrevMonthTailWorkStreak(
      nurse.prevMonthShifts,
      appState.customShiftDefs
    )}連勤)`,
    `36協定 直近11\u30F6月累計: 残業 ${nurse.yearly36Stats.prev11MonthsOvertimeHours}h / 年間上限 ${appState.config.maxAnnualOvertimeHours}h`,
  ];

  const pref = appState.preferences.find(
    (p) => p.nurseId === nurse.id && p.day === day
  );
  if (pref) {
    const prefMeta = getLocalizedShiftMeta(pref.shift, currentLocale, appState.customShiftDefs);
    infoLines.push(
      `本人\u306E希望: ${prefMeta.label} (${
        pref.isHard ? "確定希望" : "希望"
      }\u30FB${pref.reason})`
    );
  }

  for (const line of infoLines) {
    const p = document.createElement("div");
    p.textContent = line;
    bodyEl.appendChild(p);
  }

  // Pre-check clicked day's weekday in pattern checkboxes
  const wkChecks = document.querySelectorAll<HTMLInputElement>(
    '#cell-pattern-weekdays input[type="checkbox"]'
  );
  wkChecks.forEach((chk) => {
    chk.checked = Number(chk.value) === dow;
  });

  // Sync custom shifts into pattern select
  const patternShiftSelect = document.getElementById("cell-pattern-shift") as HTMLSelectElement | null;
  if (patternShiftSelect) {
    patternShiftSelect.replaceChildren();
    const baseOpts: Array<{ value: string; text: string }> = [
      { value: "O", text: "休 (公休)" },
      { value: "W", text: "勤 (出勤\u304A任\u305B: 全勤務)" },
      { value: "D", text: "日 (日勤)" },
      { value: "EN", text: "夜 (夜勤\u304A任\u305B: 準/深)" },
      { value: "E", text: "準 (準夜勤)" },
      { value: "N", text: "深 (深夜勤)" },
    ];
    for (const cs of appState.customShiftDefs ?? []) {
      baseOpts.push({ value: cs.code, text: `${cs.shortLabel} (${cs.label})` });
    }
    for (const opt of baseOpts) {
      const o = document.createElement("option");
      o.value = opt.value;
      o.textContent = opt.text;
      patternShiftSelect.appendChild(o);
    }
  }

  renderCellDialogShiftButtons();
  dialog.showModal();
}

function applyCellShiftChoice(
  nurseId: string,
  day: number,
  shift: ShiftCode,
  mode: "pin_hard" | "pref_soft" | "forbid",
  triggerSolve: boolean
): void {
  const nurse = appState.nurses.find((n) => n.id === nurseId);
  if (!nurse) return;

  if (mode === "pref_soft") {
    const { updatedState } = applyChatOperationsToState(appState, [
      {
        op: "add_request",
        nurseNameOrId: nurseId,
        day,
        shift,
        isHard: false,
      },
    ]);
    appState = updatedState;
  } else if (mode === "forbid") {
    const { updatedState } = applyChatOperationsToState(appState, [
      {
        op: "forbid_shift",
        nurseNameOrId: nurseId,
        day,
        forbidShifts: [shift],
      },
    ]);
    appState = updatedState;
  } else {
    pinNurseCellShift(nurseId, day, shift, false);
  }

  renderAllViews();
  if (triggerSolve) {
    triggerAutoOptimizationIfNeeded();
  }
}

function pinNurseCellShift(nurseId: string, day: number, shift: ShiftCode, triggerSolve: boolean): void {
  const nurse = appState.nurses.find((n) => n.id === nurseId);
  if (!nurse) return;

  if (
    currentSchedule &&
    currentSchedule[nurseId] &&
    shift !== "W" &&
    shift !== "EN"
  ) {
    const nextRow = [...currentSchedule[nurseId]];
    nextRow[day - 1] = shift;
    currentSchedule = { ...currentSchedule, [nurseId]: nextRow };
    currentEvaluation = evaluateNurseSchedule(appState, currentSchedule);
  }

  const reconciled = reconcileCellRulesForPin(appState, nurseId, new Set([day]), shift);
  const shiftMeta = getShiftMeta(shift, appState.customShiftDefs);
  const newRule: CustomConstraintRule = {
    id: `pin_${nurseId}_d${day}_${Date.now()}`,
    description: `${nurse.name}\u306E${appState.config.month}/${day}\u3092「${shiftMeta.label}」\u306B固定`,
    enabled: true,
    kind: "pin_shift",
    nurseId,
    day,
    shift,
  };
  appState = {
    ...appState,
    customRules: [...reconciled.customRules, newRule],
    preferences: reconciled.preferences,
  };

  renderAllViews();
  if (triggerSolve) {
    triggerAutoOptimizationIfNeeded();
  }
}

// ==================== NURSE CONTRACT & CONDITION MODAL DIALOG ====================
function populateContractModalFieldsFromNurse(nurse: NurseProfile): void {
  ($("contract-night-ok") as HTMLInputElement).checked = nurse.nightOk;
  ($("contract-weekday-only") as HTMLInputElement).checked = Boolean(nurse.weekdayOnly);
  ($("contract-holidays-off") as HTMLInputElement).checked = Boolean(nurse.holidaysOff);

  const fb = nurse.forbiddenShifts ?? [];
  ($("contract-forbid-D") as HTMLInputElement).checked = fb.includes("D");
  ($("contract-forbid-E") as HTMLInputElement).checked = fb.includes("E");
  ($("contract-forbid-N") as HTMLInputElement).checked = fb.includes("N");

  ($("contract-min-work") as HTMLInputElement).value =
    nurse.minMonthlyWorkDays !== undefined ? String(nurse.minMonthlyWorkDays) : "";
  ($("contract-max-work") as HTMLInputElement).value =
    nurse.maxMonthlyWorkDays !== undefined ? String(nurse.maxMonthlyWorkDays) : "";
  ($("contract-min-off") as HTMLInputElement).value =
    nurse.minMonthlyDaysOff !== undefined ? String(nurse.minMonthlyDaysOff) : "";
  ($("contract-max-night") as HTMLInputElement).value =
    nurse.maxMonthlyNightShifts !== undefined ? String(nurse.maxMonthlyNightShifts) : "";
  ($("contract-max-streak") as HTMLInputElement).value =
    nurse.maxConsecutiveWorkDays !== undefined ? String(nurse.maxConsecutiveWorkDays) : "";
}

function openNurseContractDialog(nurse: NurseProfile): void {
  editingContractNurseId = nurse.id;
  const dialog = $("nurse-contract-dialog") as HTMLDialogElement;
  const infoEl = $("contract-dialog-nurse-info");
  const allSkillDefs = appState.skillDefs ?? createDefaultSkillDefs();
  const heldAttrLabels = allSkillDefs
    .filter((sd) => (sd.category === "group" || sd.category === "role") && nurse.skills.includes(sd.code))
    .map((sd) => sd.shortLabel || sd.label)
    .join(" / ");
  infoEl.textContent = `${nurse.name} (${nurse.id}${heldAttrLabels ? ` / ${heldAttrLabels}` : ""})`;
  ($("contract-preset-select") as HTMLSelectElement).value = "";
  populateContractModalFieldsFromNurse(nurse);
  dialog.showModal();
}

// ==================== LEFT PANE: GEMINI NANO CHAT HANDLER ====================
async function handleChatSubmit(userText: string): Promise<void> {
  const trimmed = userText.trim();
  if (!trimmed) return;

  appendChatMessage({
    role: "user",
    senderLabel: "\u3042\u306A\u305F",
    initialText: trimmed,
  });

  const sendBtn = $("btn-chat-send") as HTMLButtonElement;
  const abortBtn = $("btn-chat-abort") as HTMLButtonElement;
  sendBtn.disabled = true;

  const status = await checkAndInitNano(true);
  if (status === "unavailable") {
    sendBtn.disabled = false;
    const errSuffix = lastNanoInitError ? `\n\n\u30a8\u30e9\u30fc詳細: \`${lastNanoInitError}\`` : "";
    appendChatMessage({
      role: "system",
      senderLabel: "⚠️ Chrome Built-in AI (Gemini Nano) 未有効",
      initialText:
        "\u304A使\u3044\u306E\u30D6\u30E9\u30A6\u30B6\u3067\u306F Chrome 内蔵 AI (`LanguageModel` API / Gemini Nano) \u304C有効\u306B\u306A\u3063\u3066\u3044\u306A\u3044\u305F\u3081、AI\u30C1\u30E3\u30C3\u30C8応答\u3092生成\u3067\u304D\u307E\u305B\u3093（擬似AI応答\u306F行\u3044\u307E\u305B\u3093）。\n\n右上\u306E「⚙️」\u30DC\u30BF\u30F3\u304B\u3089 Chrome \u30D5\u30E9\u30B0設定手順\u3092\u3054確認\u3044\u305F\u3060\u304F\u304B、右側\u306E画面\u304B\u3089直接\u30B7\u30D5\u30C8固定\u30FB条件変更\u30FB最適化\u3092\u304A試\u3057\u304F\u3060\u3055\u3044。" +
        errSuffix,
    });
    const setupDialog = $("nano-setup-dialog") as HTMLDialogElement;
    if (!setupDialog.open) {
      setupDialog.showModal();
    }
    return;
  }

  abortBtn.hidden = false;
  activeChatAbortController = new AbortController();
  const signal = activeChatAbortController.signal;

  const assistantMsg = appendChatMessage({
    role: "assistant",
    senderLabel: "🤖 Gemini Nano × WaSHI",
    initialText: "相談内容\u3092解析中...",
  });

  const turnRecord: TrajectoryTurnRecord = {
    turnIndex: trajectoryTurns.length + 1,
    timestamp: new Date().toISOString(),
    userMessage: trimmed,
    llmCalls: [],
    extractedPlan: {
      intentType: "consult_only",
      operations: [],
    },
    appliedResult: {
      appliedLogs: [],
      customShiftDefsAfter: [...(appState.customShiftDefs ?? [])],
      customRulesAfter: [...appState.customRules],
      configAfter: { ...appState.config },
    },
    solverOutcome: {
      ran: false,
      mode: "none",
    },
    finalAssistantReply: "",
  };
  trajectoryTurns.push(turnRecord);
  syncTrajectoryUI();

  try {
    renderAppliedSummariesInto(
      assistantMsg.opsContainerEl,
      [],
      "⏳ 指示\u3092解析\u3057\u3066\u3044\u307E\u3059…"
    );
    const enrichedPlan = await nanoManager.extractPlan(
      trimmed,
      appState,
      signal,
      (prog) => {
        if (prog.stage1Response) {
          assistantMsg.bodyEl.textContent = prog.stage1Response;
        }
        renderAppliedSummariesInto(
          assistantMsg.opsContainerEl,
          prog.routerTrace,
          prog.activeLabel
        );
        const container = $("chat-messages");
        container.scrollTop = container.scrollHeight;
      }
    );
    turnRecord.llmCalls = [...(enrichedPlan.llmCalls ?? [])];
    turnRecord.extractedPlan = {
      intentType: enrichedPlan.intentType,
      stage1Thought: enrichedPlan.stage1Thought,
      stage1Response: enrichedPlan.stage1Response,
      routerTrace: enrichedPlan.routerTrace,
      operations: enrichedPlan.operations,
    };

    const { updatedState, appliedLogs, rejectedLogs } = applyChatOperationsToState(
      appState,
      enrichedPlan.operations
    );
    if (enrichedPlan.operations.some((o) => o.op === "reset_default")) {
      currentSchedule = null;
      currentEvaluation = null;
    }
    appState = updatedState;
    turnRecord.appliedResult = {
      appliedLogs,
      customShiftDefsAfter: [...(appState.customShiftDefs ?? [])],
      customRulesAfter: [...appState.customRules],
      configAfter: { ...appState.config },
    };

    const pillSummaries = [
      ...(enrichedPlan.routerTrace ?? []),
      ...appliedLogs,
      ...rejectedLogs.map((r) => `⚠️ 除外: ${r}`),
    ];
    if (pillSummaries.length > 0) {
      renderAppliedSummariesInto(assistantMsg.opsContainerEl, pillSummaries);
    }
    if (appliedLogs.length > 0) {
      syncConfigInputsFromState();
    }

    const autoSolveChecked = ($("chk-auto-solve-on-chat") as HTMLInputElement).checked;
    if (
      (enrichedPlan.intentType === "modify_and_solve" &&
        appliedLogs.length > 0 &&
        autoSolveChecked) ||
      enrichedPlan.intentType === "solve_only"
    ) {
      assistantMsg.bodyEl.textContent = enrichedPlan.stage1Response
        ? `${enrichedPlan.stage1Response}\n（\u30B7\u30D5\u30C8\u3092再計算\u3057\u3066\u3044\u307E\u3059…）`
        : "最適解\u3092求\u3081\u3066\u3044\u307E\u3059…";
      renderAppliedSummariesInto(
        assistantMsg.opsContainerEl,
        pillSummaries,
        "⏳ 最適解\u3092求\u3081\u3066\u3044\u307E\u3059…"
      );
      await runWashiOptimization();
      turnRecord.solverOutcome = {
        ran: true,
        mode: "solve",
        status: lastSolveOutcome?.status,
        buildTimeMs: lastSolveOutcome?.buildTimeMs,
        solveTimeMs: lastSolveOutcome?.solveTimeMs,
        numVariables: lastSolveOutcome?.numVariables,
        numConstraints: lastSolveOutcome?.numConstraints,
        objectiveValue: lastSolveOutcome?.objectiveValue,
        validatedByWashi: lastSolveOutcome?.validatedByWashi,
        maxViolation: lastSolveOutcome?.maxViolation,
        violationCount: lastSolveOutcome?.evaluation?.violations.length ?? 0,
        conflicts: lastSolveOutcome?.conflicts,
        rawConflictNames: lastSolveOutcome?.rawConflictNames,
        errorMessage: lastSolveOutcome?.errorMessage,
      };
      if (lastSolveOutcome) {
        const diff = lastSolveOutcome.diffFromPrevious;
        const diffTag =
          diff && diff.totalCells > 0
            ? ` / 変更 ${diff.changedCellsCount}\u30DE\u30B9 (維持率 ${diff.retentionRatePct}%)`
            : "";
        pillSummaries.push(
          `⚡ WaSHI (HiGHS) 再計算完了: ${lastSolveOutcome.status} (${lastSolveOutcome.solveTimeMs}ms${diffTag})`
        );
        renderAppliedSummariesInto(assistantMsg.opsContainerEl, pillSummaries);
      }
    } else if (enrichedPlan.intentType === "diagnose_conflict") {
      renderAppliedSummariesInto(
        assistantMsg.opsContainerEl,
        pillSummaries,
        "⏳ 矛盾\u306E原因\u3092診断\u3057\u3066\u3044\u307E\u3059…"
      );
      const diagOutcome = await runExplicitConflictDiagnosis();
      turnRecord.solverOutcome = {
        ran: true,
        mode: "diagnose",
        status: diagOutcome?.status,
        solveTimeMs: diagOutcome?.solveTimeMs,
        conflicts: diagOutcome?.conflicts,
        rawConflictNames: diagOutcome?.rawConflictNames,
      };
    } else if (appliedLogs.length > 0) {
      renderAllViews();
    }
    syncTrajectoryUI();

    renderAppliedSummariesInto(
      assistantMsg.opsContainerEl,
      pillSummaries,
      "⏳ 結果\u3092\u307E\u3068\u3081\u3066\u3044\u307E\u3059…"
    );
    const outcomeForTurn = turnRecord.solverOutcome.ran ? lastSolveOutcome : null;
    let fullText = "";
    for await (const chunk of nanoManager.streamConsultationReply(
      trimmed,
      appliedLogs,
      appState,
      outcomeForTurn,
      signal
    )) {
      fullText += chunk;
      // Strictly use renderSafeMarkdown (createElement + textContent, never innerHTML) for LLM output
      renderSafeMarkdown(assistantMsg.bodyEl, fullText);
      const container = $("chat-messages");
      container.scrollTop = container.scrollHeight;
    }
    renderAppliedSummariesInto(assistantMsg.opsContainerEl, pillSummaries);
    turnRecord.finalAssistantReply = fullText;
    const consultTrace = nanoManager.getLastConsultTrace();
    if (consultTrace) {
      turnRecord.llmCalls.push(consultTrace);
    }
    syncTrajectoryUI();
  } catch (err: any) {
    assistantMsg.opsContainerEl.querySelectorAll(".chat-op-pill-active").forEach((el) => el.remove());
    if (assistantMsg.opsContainerEl.children.length === 0) {
      assistantMsg.opsContainerEl.hidden = true;
    }
    turnRecord.error = err?.message ?? String(err);
    syncTrajectoryUI();
    if (err?.name === "AbortError") {
      renderSafeMarkdown(
        assistantMsg.bodyEl,
        `${assistantMsg.bodyEl.textContent ?? ""}\n\n*[停止\u3057\u307E\u3057\u305F]*`
      );
    } else {
      renderSafeMarkdown(
        assistantMsg.bodyEl,
        `\u30A8\u30E9\u30FC\u304C発生\u3057\u307E\u3057\u305F: \`${err?.message ?? String(err)}\``
      );
    }
  } finally {
    sendBtn.disabled = false;
    abortBtn.hidden = true;
    activeChatAbortController = null;
  }
}

// ==================== CSV IMPORT / EXPORT / BLANK SLATE HELPERS ====================
function downloadTextFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function openCsvDialog(): void {
  pendingCsvNurses = null;
  pendingCsvRequests = null;
  pendingCsvRelations = null;
  pendingCsvNursesErrors = [];
  pendingCsvNursesWarnings = [];
  pendingCsvRequestsErrors = [];
  pendingCsvRequestsWarnings = [];
  pendingCsvRelationsErrors = [];
  pendingCsvRelationsWarnings = [];

  const inputNurses = document.getElementById("file-input-nurses") as HTMLInputElement | null;
  const inputReqs = document.getElementById("file-input-requests") as HTMLInputElement | null;
  const inputRels = document.getElementById("file-input-relations") as HTMLInputElement | null;
  if (inputNurses) inputNurses.value = "";
  if (inputReqs) inputReqs.value = "";
  if (inputRels) inputRels.value = "";

  const stN = document.getElementById("file-status-nurses");
  const stReq = document.getElementById("file-status-requests");
  const stRel = document.getElementById("file-status-relations");
  if (stN) {
    stN.textContent = "未選択";
    stN.className = "csv-file-status";
  }
  if (stReq) {
    stReq.textContent = "未選択";
    stReq.className = "csv-file-status";
  }
  if (stRel) {
    stRel.textContent = "未選択";
    stRel.className = "csv-file-status";
  }

  const feedbackEl = document.getElementById("csv-import-feedback");
  if (feedbackEl) {
    feedbackEl.hidden = true;
    feedbackEl.replaceChildren();
  }

  const execBtn = document.getElementById("btn-execute-csv-import") as HTMLButtonElement | null;
  if (execBtn) execBtn.disabled = true;

  const dialog = document.getElementById("csv-import-dialog") as HTMLDialogElement | null;
  if (dialog) dialog.showModal();
}

export function buildCsvImportFeedback(params: {
  nurses: NurseProfile[] | null;
  requests: ShiftPreference[] | null;
  relations: PairRelation[] | null;
  numDays: number;
  customShiftCodes: ReadonlySet<string>;
  parseErrors: string[];
  parseWarnings: string[];
}): { ready: boolean; isError: boolean; title: string; lines: string[] } {
  const { nurses, requests, relations, numDays, customShiftCodes, parseErrors, parseWarnings } =
    params;
  if (parseErrors.length > 0) {
    return {
      ready: false,
      isError: true,
      title: `⚠️ CSV読\u307f込\u307f\u30a8\u30e9\u30fc (${parseErrors.length}件):`,
      lines: [...parseErrors, ...parseWarnings],
    };
  }
  if (!nurses || nurses.length === 0) {
    return {
      ready: false,
      isError: parseWarnings.length > 0,
      title: parseWarnings.length > 0 ? `⚠️ 警告 (${parseWarnings.length}件):` : "",
      lines: [...parseWarnings],
    };
  }

  const validation = validateNurseDataset(
    nurses,
    requests ?? [],
    relations ?? [],
    numDays,
    customShiftCodes
  );
  const allWarnings = [...parseWarnings, ...validation.warnings];
  if (!validation.valid) {
    return {
      ready: false,
      isError: true,
      title: `⚠️ \u30c7\u30fc\u30bf\u306e不整合\u3092検出\u3057\u307e\u3057\u305f (${validation.errors.length}件):`,
      lines: [...validation.errors, ...allWarnings],
    };
  }

  const reqCount = requests?.length ?? 0;
  const relCount = relations?.length ?? 0;
  return {
    ready: true,
    isError: false,
    title: `✅ \u30a4\u30f3\u30dd\u30fc\u30c8準備完了: 看護師 ${nurses.length}名、希望 ${reqCount}件、\u30da\u30a2 ${relCount}件`,
    lines: allWarnings,
  };
}

function checkImportReadiness(): void {
  const feedbackEl = document.getElementById("csv-import-feedback");
  const execBtn = document.getElementById("btn-execute-csv-import") as HTMLButtonElement | null;

  const parseErrors = [
    ...pendingCsvNursesErrors,
    ...pendingCsvRequestsErrors,
    ...pendingCsvRelationsErrors,
  ];
  const parseWarnings = [
    ...pendingCsvNursesWarnings,
    ...pendingCsvRequestsWarnings,
    ...pendingCsvRelationsWarnings,
  ];
  const customCodes = new Set((appState.customShiftDefs ?? []).map((c) => c.code));
  const feedback = buildCsvImportFeedback({
    nurses: pendingCsvNurses,
    requests: pendingCsvRequests,
    relations: pendingCsvRelations,
    numDays: appState.config.numDays,
    customShiftCodes: customCodes,
    parseErrors,
    parseWarnings,
  });

  if (execBtn) execBtn.disabled = !feedback.ready;
  if (!feedbackEl) return;

  if (!feedback.title && feedback.lines.length === 0) {
    feedbackEl.hidden = true;
    feedbackEl.replaceChildren();
    return;
  }

  feedbackEl.hidden = false;
  feedbackEl.className = feedback.ready ? "csv-feedback-box is-success" : "csv-feedback-box";
  feedbackEl.replaceChildren();

  if (feedback.title) {
    const titleEl = document.createElement("strong");
    titleEl.textContent = feedback.title;
    feedbackEl.appendChild(titleEl);
  }
  for (const line of feedback.lines) {
    feedbackEl.appendChild(document.createElement("br"));
    feedbackEl.appendChild(document.createTextNode(line));
  }
}

function executeCsvImport(): void {
  if (!pendingCsvNurses || pendingCsvNurses.length === 0) return;

  appState = {
    ...createBlankNurseSchedulingState({
      year: appState.config.year,
      month: appState.config.month,
      numDays: appState.config.numDays,
      staffCount: pendingCsvNurses.length,
    }),
    nurses: pendingCsvNurses,
    preferences: pendingCsvRequests ?? [],
    relations: pendingCsvRelations ?? [],
    customRules: [],
  };

  currentSchedule = null;
  currentEvaluation = null;
  lastSolveOutcome = null;

  const dialog = document.getElementById("csv-import-dialog") as HTMLDialogElement | null;
  if (dialog) dialog.close();

  renderAllViews();
  switchTab("schedule");

  appendChatMessage({
    role: "assistant",
    senderLabel: "🏥 AI \u30B7\u30D5\u30C8相談",
    initialText:
      `📂 **CSV\u30C7\u30FC\u30BF\u3092正常\u306B\u30A4\u30F3\u30DD\u30FC\u30C8\u3057\u307E\u3057\u305F**\n` +
      `- **看護師名簿**: ${appState.nurses.length}名\n` +
      `- **\u30B7\u30D5\u30C8希望**: ${appState.preferences.length}件\n` +
      `- **相性\u30FB\u30DA\u30A2制約**: ${appState.relations.length}件\n\n` +
      `右上\u306E **「⚡ \u30B7\u30D5\u30C8\u3092自動作成」** \u30DC\u30BF\u30F3\u3092押\u3059\u3068最適化計算\u3092開始\u3057\u307E\u3059！`,
  });
}

function handleDownloadAllSamples(): void {
  downloadTextFile("nurses_sample.csv", getSampleNursesCsv());
  setTimeout(() => {
    downloadTextFile("requests_sample.csv", getSampleRequestsCsv());
  }, 200);
  setTimeout(() => {
    downloadTextFile("relations_sample.csv", getSampleRelationsCsv());
  }, 400);
}

function handleExportCsvs(): void {
  if (appState.nurses.length === 0) {
    alert("\u30A8\u30AF\u30B9\u30DD\u30FC\u30C8\u3059\u308B\u30B9\u30BF\u30C3\u30D5\u30C7\u30FC\u30BF\u304C\u3042\u308A\u307E\u305B\u3093。");
    return;
  }
  downloadTextFile("nurses.csv", exportNursesCsv(appState.nurses));
  setTimeout(() => {
    downloadTextFile("requests.csv", exportRequestsCsv(appState.preferences));
  }, 200);
  setTimeout(() => {
    downloadTextFile("relations.csv", exportRelationsCsv(appState.relations));
  }, 400);
}

function handleGenerateSample(staffCount = 30, autoSwitchToSchedule = false): void {
  const normalizedCount = Math.max(
    MIN_STAFF_COUNT,
    Math.min(MAX_STAFF_COUNT, Math.floor(staffCount) || 30)
  );
  const countInput = document.getElementById("input-staff-count") as HTMLInputElement | null;
  if (countInput) {
    countInput.value = String(normalizedCount);
  }
  currentSeed += 7;
  appState = generateNurseSchedulingState({
    year: appState.config.year,
    month: appState.config.month,
    staffCount: normalizedCount,
    seed: currentSeed,
  });
  appState.customRules = createDefaultStaffingRules(normalizedCount);
  currentSchedule = null;
  currentEvaluation = null;
  lastSolveOutcome = null;

  renderAllViews();
  if (autoSwitchToSchedule) {
    switchTab("schedule");
  } else {
    switchTab("staff");
  }

  appendChatMessage({
    role: "assistant",
    senderLabel: "🏥 AI \u30B7\u30D5\u30C8相談",
    initialText:
      `✨ **${normalizedCount}名\u30FB3交代制\u306E基礎\u30C7\u30FC\u30BF\u3092\u30BB\u30C3\u30C8\u3057\u307E\u3057\u305F**\n` +
      `「基礎\u30C7\u30FC\u30BF」\u30BF\u30D6\u3067看護師名簿\u30FB\u30B9\u30AD\u30EB\u30FB前月末実績\u30FB希望\u30B7\u30D5\u30C8\u30FB相性\u30DA\u30A2\u3092確認\u3067\u304D\u307E\u3059。\n\n` +
      `**次\u306E\u30B9\u30C6\u30C3\u30D7**:\n` +
      `1. 「⚙️ 条件\u30FB\u30EB\u30FC\u30EB設定」\u30BF\u30D6\u3067必要出勤人数（日勤/準夜/深夜）\u30FB連勤上限\u30FB夜勤\u30EB\u30FC\u30EB等\u3092確認\u30FB調整\n` +
      `2. 「⚡ \u30B7\u30D5\u30C8\u3092自動作成」\u30DC\u30BF\u30F3\u3092押\u3057\u3066\u30B7\u30D5\u30C8\u3092一括最適化（HiGHS）\n` +
      `3. \u30B7\u30D5\u30C8表\u306E完成後、\u3053\u306E\u30C1\u30E3\u30C3\u30C8\u3067個別\u306E調整\u3084相談\u304C\u3067\u304D\u307E\u3059。`,
  });
}

function handleClearBlank(): void {
  appState = createBlankNurseSchedulingState({
    year: appState.config.year,
    month: appState.config.month,
    numDays: appState.config.numDays,
  });
  currentSchedule = null;
  currentEvaluation = null;
  lastSolveOutcome = null;

  renderAllViews();
  switchTab("staff");

  appendChatMessage({
    role: "assistant",
    senderLabel: "🏥 AI \u30B7\u30D5\u30C8相談",
    initialText: "🗑️ **\u30B7\u30D5\u30C8\u30FB\u30B9\u30BF\u30C3\u30D5\u30C7\u30FC\u30BF\u3092\u3059\u3079\u3066\u30AF\u30EA\u30A2\u3057\u3066白紙状態\u306B戻\u3057\u307E\u3057\u305F。**",
  });
}

// ==================== INITIALIZATION & EVENT LISTENERS ====================
function setupEventListeners(): void {
  // Language switcher buttons
  document.querySelectorAll<HTMLButtonElement>("[data-lang-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const l = btn.dataset.langBtn as Locale | undefined;
      if (l === "en" || l === "ja" || l === "zh") {
        applyLocale(l);
      }
    });
  });

  // Theme toggle
  const themeBtn = $("ai-shift-theme-btn");
  const updateThemeIcon = () => {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    themeBtn.textContent = isDark ? "☀️" : "🌙";
  };
  updateThemeIcon();
  themeBtn.addEventListener("click", () => {
    const isDark = document.documentElement.getAttribute("data-theme") === "dark";
    const next = isDark ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem("washi-theme", next);
      localStorage.setItem("vitepress-theme-appearance", next);
    } catch (_) {}
    updateThemeIcon();
  });

  // Tutorial banner toggle & interactive step buttons
  const tutorialBanner = $("tutorial-banner");
  $("btn-toggle-tutorial").addEventListener("click", () => {
    tutorialBanner.hidden = !tutorialBanner.hidden;
  });
  $("btn-close-tutorial").addEventListener("click", () => {
    tutorialBanner.hidden = true;
  });

  // 4-Step Interactive Tutorial Workflow Buttons
  // Step 1: Generate sample data or load CSV (stays on staff master data tab)
  $("btn-tut-step1")?.addEventListener("click", () => {
    handleGenerateSample(30, false);
    switchTab("staff");
  });

  // Step 2: Review and tweak constraints (switches to constraints tab)
  $("btn-tut-step2")?.addEventListener("click", () => {
    switchTab("constraints");
  });

  // Step 3: Auto-solve nurse schedule (switches to schedule tab and optimizes)
  $("btn-tut-step3")?.addEventListener("click", () => {
    if (!readConfigInputsToState()) return;
    if (appState.nurses.length === 0) {
      handleGenerateSample(30, true);
    } else {
      switchTab("schedule");
    }
    void runWashiOptimization();
  });

  // Step 4: AI consultation and fine-tuning (switches to schedule and focuses chat)
  $("btn-tut-step4")?.addEventListener("click", () => {
    switchTab("schedule");
    const chatInput = document.getElementById("chat-input") as HTMLTextAreaElement | null;
    if (chatInput) {
      chatInput.value = "佐藤\u3055\u3093\u306E15日\u3092「休」\u306B\u3057\u3066、夜勤回数\u306E\u30D0\u30E9\u30F3\u30B9\u3092再調整\u3057\u3066";
      chatInput.focus();
    }
  });


  // Tabs switching
  const tabBtns = document.querySelectorAll<HTMLButtonElement>(".results-tab-btn");
  tabBtns.forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetTab = btn.dataset.tab as "schedule" | "constraints" | "staff";
      if (targetTab) switchTab(targetTab);
    });
  });

  // Schedule filters
  $("filter-role").addEventListener("change", () => {
    renderScheduleMatrix();
  });
  $("chk-show-all-prev").addEventListener("change", () => {
    renderScheduleMatrix();
  });
  $("chk-highlight-diff").addEventListener("change", () => {
    renderScheduleMatrix();
  });
  $("chk-preserve-schedule").addEventListener("change", () => {
    const chk = $("chk-preserve-schedule") as HTMLInputElement;
    appState = {
      ...appState,
      config: {
        ...appState.config,
        preserveCurrentSchedule: chk.checked,
      },
    };
  });

  // Top action bar buttons
  $("btn-solve-washi").addEventListener("click", () => {
    if (!readConfigInputsToState()) return;
    if (appState.nurses.length === 0) {
      handleGenerateSample(30, false);
    }
    switchTab("schedule");
    void runWashiOptimization();
  });

  $("btn-abort-solve").addEventListener("click", () => {
    pendingSolveRequested = false;
    activeSolveAbortController?.abort();
  });

  $("btn-check-current").addEventListener("click", () => {
    if (!readConfigInputsToState()) return;
    void runExplicitConflictDiagnosis();
  });

  $("btn-diagnose-conflict").addEventListener("click", () => {
    if (!readConfigInputsToState()) return;
    void runExplicitConflictDiagnosis();
  });

  const resetToCleanState = () => {
    currentSchedule = null;
    currentEvaluation = null;
    lastSolveOutcome = null;
    void nanoManager.resetConversation();
    if (appState.nurses.length === 0) {
      appState = createBlankNurseSchedulingState({
        year: appState.config.year,
        month: appState.config.month,
        numDays: appState.config.numDays,
      });
      renderAllViews();
      return;
    }
    appState = {
      ...appState,
      customRules: createDefaultStaffingRules(appState.nurses.length),
    };
    syncConfigInputsFromState();
    renderAllViews();
  };

  const resetToDefaultConfig = () => {
    currentSchedule = null;
    currentEvaluation = null;
    lastSolveOutcome = null;
    void nanoManager.resetConversation();
    appState = {
      ...appState,
      config: createDefaultConfig({
        year: appState.config.year,
        month: appState.config.month,
        numDays: appState.config.numDays,
        staffCount: appState.nurses.length,
      }),
      customRules: createDefaultStaffingRules(appState.nurses.length),
    };
    syncConfigInputsFromState();
    renderAllViews();
  };

  $("btn-reset-clean")?.addEventListener("click", resetToCleanState);
  $("btn-reset-default-config")?.addEventListener("click", resetToDefaultConfig);

  // Sentence Rule Builder & Weight Select Listeners
  $("btn-add-sentence-rule")?.addEventListener("click", handleAddSentenceRule);

  const dayTypeSelect = $("builder-day-type") as HTMLSelectElement | null;
  const attrSelect = $("builder-attribute") as HTMLSelectElement | null;
  const customDaysRow = $("builder-custom-days-row");
  const customAttrsRow = $("builder-custom-attrs-row");

  dayTypeSelect?.addEventListener("change", () => {
    if (customDaysRow) {
      customDaysRow.hidden = dayTypeSelect.value !== "custom";
    }
  });

  attrSelect?.addEventListener("change", () => {
    if (customAttrsRow) {
      customAttrsRow.hidden = attrSelect.value !== "custom";
    }
  });

  const dowInputs = () =>
    Array.from(document.querySelectorAll<HTMLInputElement>(".chk-builder-dow"));
  const holInput = () =>
    document.getElementById("chk-builder-holiday") as HTMLInputElement | null;

  $("btn-preset-weekday")?.addEventListener("click", () => {
    for (const el of dowInputs()) {
      const v = Number(el.value);
      el.checked = v >= 1 && v <= 5;
    }
    const h = holInput();
    if (h) h.checked = false;
  });

  $("btn-preset-mwf")?.addEventListener("click", () => {
    for (const el of dowInputs()) {
      const v = Number(el.value);
      el.checked = v === 1 || v === 3 || v === 5;
    }
    const h = holInput();
    if (h) h.checked = false;
  });

  $("btn-preset-tt")?.addEventListener("click", () => {
    for (const el of dowInputs()) {
      const v = Number(el.value);
      el.checked = v === 2 || v === 4;
    }
    const h = holInput();
    if (h) h.checked = false;
  });

  $("btn-preset-weekend")?.addEventListener("click", () => {
    for (const el of dowInputs()) {
      const v = Number(el.value);
      el.checked = v === 6 || v === 0;
    }
    const h = holInput();
    if (h) h.checked = true;
  });

  $("btn-preset-all-days")?.addEventListener("click", () => {
    for (const el of dowInputs()) {
      el.checked = true;
    }
    const h = holInput();
    if (h) h.checked = true;
  });

  const weightSelectIds = [
    "sel-weight-enforce36Agreement",
    "sel-weight-consecutive",
    "sel-weight-monthlyDaysOff",
    "sel-weight-monthlyNightCap",
    "sel-weight-enforcePrevMonthCarryover",
    "sel-weight-enforcePreceptorPairs",
    "sel-weight-enforceNgPairs",
    "sel-weight-requireWeekendOff",
    "sel-weight-enforceHardRequests",
  ];
  for (const id of weightSelectIds) {
    document.getElementById(id)?.addEventListener("change", () => {
      if (!readConfigInputsToState()) return;
      triggerAutoOptimizationIfNeeded();
    });
  }

  // Top Action Bar & Empty State CSV / Sample Actions
  $("btn-empty-generate")?.addEventListener("click", () => handleGenerateSample(30));
  $("btn-cat-generate-sample")?.addEventListener("click", () => {
    const rawCount = ($("input-staff-count") as HTMLInputElement | null)?.value ?? "";
    const parsedCount = parseStrictInt(rawCount);
    if (parsedCount === null || parsedCount < MIN_STAFF_COUNT || parsedCount > MAX_STAFF_COUNT) {
      alert(`\u30b9\u30bf\u30c3\u30d5人数\u306f ${MIN_STAFF_COUNT}〜${MAX_STAFF_COUNT} \u306e整数\u3067指定\u3057\u3066\u304f\u3060\u3055\u3044。`);
      return;
    }
    handleGenerateSample(parsedCount);
  });

  $("btn-empty-csv")?.addEventListener("click", openCsvDialog);
  $("btn-cat-import-csv")?.addEventListener("click", openCsvDialog);
  $("btn-export-csvs")?.addEventListener("click", handleExportCsvs);

  // CSV Dialog Events
  $("btn-close-csv-dialog")?.addEventListener("click", () => {
    ($("csv-import-dialog") as HTMLDialogElement | null)?.close();
  });
  $("btn-close-csv-dialog-cancel")?.addEventListener("click", () => {
    ($("csv-import-dialog") as HTMLDialogElement | null)?.close();
  });
  $("btn-dl-sample-nurses")?.addEventListener("click", () => {
    downloadTextFile("nurses_sample.csv", getSampleNursesCsv());
  });
  $("btn-dl-sample-requests")?.addEventListener("click", () => {
    downloadTextFile("requests_sample.csv", getSampleRequestsCsv());
  });
  $("btn-dl-sample-relations")?.addEventListener("click", () => {
    downloadTextFile("relations_sample.csv", getSampleRelationsCsv());
  });
  $("btn-dl-all-samples")?.addEventListener("click", handleDownloadAllSamples);
  $("btn-empty-samples")?.addEventListener("click", handleDownloadAllSamples);
  $("btn-cat-download-samples")?.addEventListener("click", handleDownloadAllSamples);

  $("btn-execute-csv-import")?.addEventListener("click", executeCsvImport);

  $("file-input-nurses")?.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    const st = $("file-status-nurses");
    if (!file) {
      pendingCsvNurses = null;
      pendingCsvNursesErrors = [];
      pendingCsvNursesWarnings = [];
      st.textContent = "未選択";
      st.className = "csv-file-status";
      checkImportReadiness();
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = String(ev.target?.result ?? "");
      const parsed = parseNursesCsv(text);
      pendingCsvNursesErrors = parsed.errors;
      pendingCsvNursesWarnings = parsed.warnings;
      if (parsed.errors.length > 0) {
        pendingCsvNurses = null;
        st.textContent = `❌ ${parsed.errors.length}件\u30a8\u30e9\u30fc: ${parsed.errors[0]}`;
        st.className = "csv-file-status is-error";
      } else {
        pendingCsvNurses = parsed.nurses;
        st.textContent =
          parsed.warnings.length > 0
            ? `⚠️ ${parsed.nurses.length}名 読込 (警告 ${parsed.warnings.length}件)`
            : `✅ ${parsed.nurses.length}名 読\u307F込\u307F完了`;
        st.className = "csv-file-status is-ready";
      }
      checkImportReadiness();
    };
    reader.onerror = () => {
      pendingCsvNurses = null;
      pendingCsvNursesErrors = [`看護師CSV "${file.name}" \u306e読\u307f込\u307f\u306b失敗\u3057\u307e\u3057\u305f。`];
      pendingCsvNursesWarnings = [];
      st.textContent = `❌ \u30d5\u30a1\u30a4\u30eb読\u307f込\u307f失敗`;
      st.className = "csv-file-status is-error";
      checkImportReadiness();
    };
    reader.readAsText(file, "utf-8");
  });

  $("file-input-requests")?.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    const st = $("file-status-requests");
    if (!file) {
      pendingCsvRequests = null;
      pendingCsvRequestsErrors = [];
      pendingCsvRequestsWarnings = [];
      st.textContent = "未選択";
      st.className = "csv-file-status";
      checkImportReadiness();
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = String(ev.target?.result ?? "");
      const knownIds = pendingCsvNurses ? new Set(pendingCsvNurses.map((n) => n.id)) : undefined;
      const customCodes = new Set((appState.customShiftDefs ?? []).map((c) => c.code));
      const parsed = parseRequestsCsv(text, knownIds, customCodes);
      pendingCsvRequestsErrors = parsed.errors;
      pendingCsvRequestsWarnings = parsed.warnings;
      if (parsed.errors.length > 0) {
        pendingCsvRequests = null;
        st.textContent = `❌ ${parsed.errors.length}件\u30a8\u30e9\u30fc: ${parsed.errors[0]}`;
        st.className = "csv-file-status is-error";
      } else {
        pendingCsvRequests = parsed.preferences;
        st.textContent =
          parsed.warnings.length > 0
            ? `⚠️ ${parsed.preferences.length}件 読込 (警告 ${parsed.warnings.length}件)`
            : `✅ ${parsed.preferences.length}件 読\u307F込\u307F完了`;
        st.className = "csv-file-status is-ready";
      }
      checkImportReadiness();
    };
    reader.onerror = () => {
      pendingCsvRequests = null;
      pendingCsvRequestsErrors = [`希望CSV "${file.name}" \u306e読\u307f込\u307f\u306b失敗\u3057\u307e\u3057\u305f。`];
      pendingCsvRequestsWarnings = [];
      st.textContent = `❌ \u30d5\u30a1\u30a4\u30eb読\u307f込\u307f失敗`;
      st.className = "csv-file-status is-error";
      checkImportReadiness();
    };
    reader.readAsText(file, "utf-8");
  });

  $("file-input-relations")?.addEventListener("change", (e) => {
    const input = e.target as HTMLInputElement;
    const file = input.files?.[0];
    const st = $("file-status-relations");
    if (!file) {
      pendingCsvRelations = null;
      pendingCsvRelationsErrors = [];
      pendingCsvRelationsWarnings = [];
      st.textContent = "未選択";
      st.className = "csv-file-status";
      checkImportReadiness();
      return;
    }
    const reader = new FileReader();
    reader.onload = (ev) => {
      const text = String(ev.target?.result ?? "");
      const knownIds = pendingCsvNurses ? new Set(pendingCsvNurses.map((n) => n.id)) : undefined;
      const customCodes = new Set((appState.customShiftDefs ?? []).map((c) => c.code));
      const parsed = parseRelationsCsv(text, knownIds, customCodes);
      pendingCsvRelationsErrors = parsed.errors;
      pendingCsvRelationsWarnings = parsed.warnings;
      if (parsed.errors.length > 0) {
        pendingCsvRelations = null;
        st.textContent = `❌ ${parsed.errors.length}件\u30a8\u30e9\u30fc: ${parsed.errors[0]}`;
        st.className = "csv-file-status is-error";
      } else {
        pendingCsvRelations = parsed.relations;
        st.textContent =
          parsed.warnings.length > 0
            ? `⚠️ ${parsed.relations.length}件 読込 (警告 ${parsed.warnings.length}件)`
            : `✅ ${parsed.relations.length}件 読\u307F込\u307F完了`;
        st.className = "csv-file-status is-ready";
      }
      checkImportReadiness();
    };
    reader.onerror = () => {
      pendingCsvRelations = null;
      pendingCsvRelationsErrors = [`\u30da\u30a2関係CSV "${file.name}" \u306e読\u307f込\u307f\u306b失敗\u3057\u307e\u3057\u305f。`];
      pendingCsvRelationsWarnings = [];
      st.textContent = `❌ \u30d5\u30a1\u30a4\u30eb読\u307f込\u307f失敗`;
      st.className = "csv-file-status is-error";
      checkImportReadiness();
    };
    reader.readAsText(file, "utf-8");
  });

  $("btn-add-skill-def").addEventListener("click", () => {
    const nameInput = $("input-new-skill-name") as HTMLInputElement;
    const subSelect = $("select-new-skill-sub") as HTMLSelectElement;
    const minDInput = $("input-new-skill-min-d") as HTMLInputElement;
    const minEInput = $("input-new-skill-min-e") as HTMLInputElement;
    const minNInput = $("input-new-skill-min-n") as HTMLInputElement;

    const rawName = nameInput.value.trim();
    if (!rawName) return;

    const parseSkillMin = (rawVal: string, label: string): number | null => {
      const trimmed = rawVal.trim();
      if (trimmed === "") return 0;
      const n = parseStrictInt(trimmed);
      if (n === null || n < 0) {
        alert(`${label} "${rawVal}" \u306f0以上\u306e整数\u3067入力\u3057\u3066\u304f\u3060\u3055\u3044。`);
        return null;
      }
      return n;
    };
    const skillMinDay = parseSkillMin(minDInput.value, "日勤必要人数");
    if (skillMinDay === null) return;
    const skillMinEvening = parseSkillMin(minEInput.value, "準夜勤必要人数");
    if (skillMinEvening === null) return;
    const skillMinNight = parseSkillMin(minNInput.value, "深夜勤必要人数");
    if (skillMinNight === null) return;

    const { updatedState, appliedLogs, rejectedLogs } = applyChatOperationsToState(appState, [
      {
        op: "add_skill_def",
        skillName: rawName,
        substitutesFor: subSelect.value ? subSelect.value : undefined,
        skillMinDay,
        skillMinEvening,
        skillMinNight,
      },
    ]);
    if (rejectedLogs.length > 0 && appliedLogs.length === 0) {
      alert(rejectedLogs.join("\n"));
      return;
    }
    appState = updatedState;
    nameInput.value = "";
    subSelect.value = "";
    minDInput.value = "0";
    minEInput.value = "0";
    minNInput.value = "0";
    renderAllViews();
    if (appliedLogs.length > 0) {
      appendChatMessage({
        role: "system",
        senderLabel: "🎖️ \u30B9\u30AD\u30EB\u30FB資格追加",
        initialText: appliedLogs.map((l) => `- ${l}`).join("\n"),
      });
    }
    void runWashiOptimization();
  });

  const baseShiftSelect = document.getElementById(
    "select-new-custom-shift-base"
  ) as HTMLSelectElement | null;
  if (baseShiftSelect) {
    baseShiftSelect.addEventListener("change", () => {
      const b = baseShiftSelect.value;
      const chkW = document.getElementById("chk-custom-alias-W") as HTMLInputElement | null;
      const chkD = document.getElementById("chk-custom-alias-D") as HTMLInputElement | null;
      const chkEN = document.getElementById("chk-custom-alias-EN") as HTMLInputElement | null;
      if (chkW) chkW.checked = b !== "O";
      if (chkD) chkD.checked = false;
      if (chkEN) chkEN.checked = b === "E" || b === "N";
    });
  }

  $("btn-add-custom-shift-def").addEventListener("click", () => {
    const codeInput = $("input-new-custom-shift-code") as HTMLInputElement;
    const shortInput = $("input-new-custom-shift-short") as HTMLInputElement;
    const labelInput = $("input-new-custom-shift-label") as HTMLInputElement;
    const baseSel = document.getElementById("select-new-custom-shift-base") as HTMLSelectElement | null;
    const chkW = document.getElementById("chk-custom-alias-W") as HTMLInputElement | null;
    const chkD = document.getElementById("chk-custom-alias-D") as HTMLInputElement | null;
    const chkEN = document.getElementById("chk-custom-alias-EN") as HTMLInputElement | null;

    const rawLabel = labelInput.value.trim();
    if (!rawLabel) return;
    const rawCode = codeInput.value.trim();
    const rawShort = shortInput.value.trim();
    const baseShift = ((baseSel?.value as "D" | "E" | "N" | "O") || "D");
    const includedInAliases: string[] = [];
    if (chkW?.checked) includedInAliases.push("W");
    if (chkD?.checked) includedInAliases.push("D");
    if (chkEN?.checked) includedInAliases.push("EN");

    const { updatedState, appliedLogs } = applyChatOperationsToState(appState, [
      {
        op: "add_custom_shift",
        shift: rawCode || undefined,
        shiftName: rawLabel,
        shortLabel: rawShort || undefined,
        baseShift,
        includedInAliases,
      },
    ]);
    if (appliedLogs.length === 0) {
      appendChatMessage({
        role: "system",
        senderLabel: "⚠️ \u30AB\u30B9\u30BF\u30E0\u30B7\u30D5\u30C8追加\u30A8\u30E9\u30FC",
        initialText: `指定\u3055\u308C\u305F\u30B3\u30FC\u30C9「${rawCode || rawLabel}」\u306F予約\u30B3\u30FC\u30C9（D/E/N/O/W/EN）\u307E\u305F\u306F既存\u306E\u30AB\u30B9\u30BF\u30E0\u30B7\u30D5\u30C8\u3068重複\u3057\u3066\u3044\u308B\u305F\u3081追加\u3067\u304D\u307E\u305B\u3093。別\u306E\u30B3\u30FC\u30C9\u3092指定\u3057\u3066\u304F\u3060\u3055\u3044。`,
      });
      return;
    }
    appState = updatedState;
    codeInput.value = "";
    shortInput.value = "";
    labelInput.value = "";
    renderAllViews();
    appendChatMessage({
      role: "system",
      senderLabel: "🏷️ \u30AB\u30B9\u30BF\u30E0\u30B7\u30D5\u30C8追加",
      initialText: appliedLogs.map((l) => `- ${l}`).join("\n"),
    });
    void runWashiOptimization();
  });


  // Conflict Alert buttons
  $("btn-clear-custom-conflicts").addEventListener("click", () => {
    resetToCleanState();
  });

  $("btn-ask-nano-conflict").addEventListener("click", () => {
    const conflictSummary =
      lastSolveOutcome?.conflicts
        .slice(0, 4)
        .map((c) => c.labelJa)
        .join(" / ") ?? "";
    const promptText = `現在\u30B7\u30D5\u30C8\u304C組\u3081\u305A、以下\u306E矛盾(${conflictSummary})\u304C検出\u3055\u308C\u307E\u3057\u305F。\u3069\u3046調整\u3059\u308C\u3070解決\u3067\u304D\u308B\u304B教\u3048\u3066。`;
    ($("chat-input") as HTMLTextAreaElement).value = promptText;
    void handleChatSubmit(promptText);
  });

  // Tab 2 Settings apply button
  $("btn-apply-config-solve").addEventListener("click", () => {
    if (!readConfigInputsToState()) return;
    switchTab("schedule");
    void runWashiOptimization();
  });

  // Popover Prompt Chips (Auto-close popover on selection)
  const popoverEl = $("prompt-examples-popover") as HTMLElement & {
    hidePopover?: () => void;
  };
  const chips = document.querySelectorAll<HTMLButtonElement>(".prompt-chip");
  chips.forEach((chip) => {
    chip.addEventListener("click", () => {
      const prompt = chip.dataset.prompt ?? "";
      const input = $("chat-input") as HTMLTextAreaElement;
      input.value = prompt;
      if (typeof popoverEl.hidePopover === "function") {
        try {
          popoverEl.hidePopover();
        } catch (_) {}
      }
      input.focus();
    });
  });

  // Chat Form Submit & Keyboard Shortcut
  const chatForm = $("chat-form") as HTMLFormElement;
  const chatInput = $("chat-input") as HTMLTextAreaElement;

  chatForm.addEventListener("submit", (ev) => {
    ev.preventDefault();
    const text = chatInput.value;
    if (!text.trim()) return;
    chatInput.value = "";
    void handleChatSubmit(text);
  });

  chatInput.addEventListener("keydown", (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key === "Enter") {
      ev.preventDefault();
      chatForm.requestSubmit();
    }
  });

  $("btn-chat-abort").addEventListener("click", () => {
    if (activeChatAbortController) {
      activeChatAbortController.abort();
    }
  });

  // Shift Cell Dialog controls
  const cellDialog = $("shift-cell-dialog") as HTMLDialogElement;
  $("btn-close-cell-dialog").addEventListener("click", () => {
    cellDialog.close();
  });

  document.querySelectorAll<HTMLInputElement>('input[name="cell-apply-mode"]').forEach((radio) => {
    radio.addEventListener("change", () => {
      renderCellDialogShiftButtons();
    });
  });

  $("btn-apply-cell-pattern").addEventListener("click", () => {
    if (!selectedCellContext) return;
    const { nurseId } = selectedCellContext;
    const selectedDows: number[] = [];
    document
      .querySelectorAll<HTMLInputElement>('#cell-pattern-weekdays input[type="checkbox"]:checked')
      .forEach((chk) => {
        const v = Number(chk.value);
        if (Number.isInteger(v) && v >= 0 && v <= 6) selectedDows.push(v);
      });
    const holidays = (
      ($("cell-pattern-holidays") as HTMLSelectElement).value || "ignore"
    ) as HolidayFilterMode;
    const shift = (($("cell-pattern-shift") as HTMLSelectElement).value || "O") as ShiftCode;
    const exclusiveOff = ($("cell-pattern-exclusive-off") as HTMLInputElement).checked;
    const mode = getSelectedCellApplyMode();
    const matchedDays = resolveDaysBySelector(
      appState.config.year,
      appState.config.month,
      appState.config.numDays,
      { kind: "pattern", daysOfWeek: selectedDows, holidays }
    );
    if (matchedDays.length === 0) return;

    const { updatedState } = applyChatOperationsToState(appState, [
      mode === "forbid"
        ? {
            op: "forbid_shift",
            nurseNameOrId: nurseId,
            days: matchedDays,
            forbidShifts: [shift],
          }
        : {
            op: "add_request",
            nurseNameOrId: nurseId,
            days: matchedDays,
            shift,
            isHard: mode !== "pref_soft",
            onlyMatchedDaysWork: exclusiveOff,
            isCalendarPattern: true,
          },
    ]);
    appState = updatedState;
    cellDialog.close();
    renderAllViews();
    triggerAutoOptimizationIfNeeded();
  });

  $("btn-unpin-cell").addEventListener("click", () => {
    if (selectedCellContext) {
      const { nurseId, day } = selectedCellContext;
      appState = {
        ...appState,
        customRules: appState.customRules.filter(
          (r) => !(r.nurseId === nurseId && r.day === day)
        ),
        preferences: appState.preferences.filter(
          (p) => !(p.nurseId === nurseId && p.day === day)
        ),
      };
      cellDialog.close();
      renderAllViews();
      triggerAutoOptimizationIfNeeded();
    }
  });

  // Nurse Contract Dialog controls
  const contractDialog = $("nurse-contract-dialog") as HTMLDialogElement;
  $("btn-close-contract-dialog").addEventListener("click", () => {
    contractDialog.close();
  });
  $("btn-cancel-contract-dialog").addEventListener("click", () => {
    contractDialog.close();
  });

  $("contract-preset-select").addEventListener("change", () => {
    if (!editingContractNurseId) return;
    const nurse = appState.nurses.find((n) => n.id === editingContractNurseId);
    if (!nurse) return;
    const presetVal = ($("contract-preset-select") as HTMLSelectElement).value as
      | ContractPresetId
      | "";
    if (!presetVal) return;
    const previewNurse = applyContractPresetToNurse(nurse, presetVal);
    populateContractModalFieldsFromNurse(previewNurse);
  });

  $("btn-reset-nurse-contract").addEventListener("click", () => {
    if (!editingContractNurseId) return;
    const targetId = editingContractNurseId;
    appState = clearNurseContractFromState(appState, targetId, { resetNightOk: true });
    contractDialog.close();
    renderAllViews();
    triggerAutoOptimizationIfNeeded();
  });

  $("btn-save-nurse-contract").addEventListener("click", () => {
    if (!editingContractNurseId) return;
    const targetId = editingContractNurseId;
    const nightOk = ($("contract-night-ok") as HTMLInputElement).checked;
    const weekdayOnly = ($("contract-weekday-only") as HTMLInputElement).checked;
    const holidaysOff = ($("contract-holidays-off") as HTMLInputElement).checked;

    const forbiddenShifts: ActiveShiftCode[] = [];
    if (($("contract-forbid-D") as HTMLInputElement).checked) forbiddenShifts.push("D");
    if (($("contract-forbid-E") as HTMLInputElement).checked) forbiddenShifts.push("E");
    if (($("contract-forbid-N") as HTMLInputElement).checked) forbiddenShifts.push("N");

    const parsedContract = parseStrictContractInputs({
      minMonthlyWorkDays: ($("contract-min-work") as HTMLInputElement).value,
      maxMonthlyWorkDays: ($("contract-max-work") as HTMLInputElement).value,
      minMonthlyDaysOff: ($("contract-min-off") as HTMLInputElement).value,
      maxMonthlyNightShifts: ($("contract-max-night") as HTMLInputElement).value,
      maxConsecutiveWorkDays: ($("contract-max-streak") as HTMLInputElement).value,
    });
    if (!parsedContract.ok) {
      alert(`個別契約\u306e入力\u30a8\u30e9\u30fc:\n${parsedContract.errors.join("\n")}`);
      return;
    }

    const clearedState = clearNurseContractFromState(appState, targetId);
    const { updatedState, rejectedLogs } = applyChatOperationsToState(clearedState, [
      {
        op: "set_nurse_contract",
        nurseNameOrId: targetId,
        nightOk,
        weekdayOnly,
        holidaysOff,
        forbiddenShifts,
        ...parsedContract.values,
      },
    ]);
    if (rejectedLogs.length > 0) {
      alert(rejectedLogs.join("\n"));
      return;
    }
    appState = updatedState;
    contractDialog.close();
    renderAllViews();
    triggerAutoOptimizationIfNeeded();
  });

  // Fallback for browsers that do not yet support `<dialog closedby="any">`
  if (
    typeof HTMLDialogElement !== "undefined" &&
    !("closedBy" in HTMLDialogElement.prototype)
  ) {
    document.querySelectorAll<HTMLDialogElement>("dialog.shift-dialog").forEach((dlg) => {
      dlg.addEventListener("click", (event) => {
        const rect = dlg.getBoundingClientRect();
        const isInDialog =
          rect.top <= event.clientY &&
          event.clientY <= rect.top + rect.height &&
          rect.left <= event.clientX &&
          event.clientX <= rect.left + rect.width;
        if (!isInDialog) {
          dlg.close();
        }
      });
    });
  }

  // Gemini Nano Setup Dialog controls
  const nanoDialog = $("nano-setup-dialog") as HTMLDialogElement;
  $("btn-nano-setup-help").addEventListener("click", () => {
    nanoDialog.showModal();
  });
  $("btn-open-nano-modal").addEventListener("click", () => {
    nanoDialog.showModal();
  });
  $("btn-close-nano-dialog").addEventListener("click", () => {
    nanoDialog.close();
  });
  $("btn-dialog-close-ok").addEventListener("click", () => {
    nanoDialog.close();
  });
  $("btn-retry-nano").addEventListener("click", () => {
    void checkAndInitNano(true);
  });
  $("btn-dialog-recheck-nano").addEventListener("click", () => {
    void checkAndInitNano(true);
  });

  // Trajectory Inspector & Export Dialog controls
  const trajectoryDialog = $("trajectory-dialog") as HTMLDialogElement;
  $("btn-open-trajectory").addEventListener("click", () => {
    syncTrajectoryUI();
    trajectoryDialog.showModal();
  });
  $("btn-close-trajectory-dialog").addEventListener("click", () => {
    trajectoryDialog.close();
  });
  $("btn-copy-trajectory").addEventListener("click", async () => {
    const jsonText = JSON.stringify(buildTrajectoryExport(), null, 2);
    const copyBtn = $("btn-copy-trajectory");
    const origLabel = copyBtn.textContent;
    try {
      await navigator.clipboard.writeText(jsonText);
      copyBtn.textContent = "✅ \u30AF\u30EA\u30C3\u30D7\u30DC\u30FC\u30C9\u306B\u30B3\u30D4\u30FC\u3057\u307E\u3057\u305F！";
      setTimeout(() => {
        copyBtn.textContent = origLabel;
      }, 2000);
    } catch {
      copyBtn.textContent = "⚠️ 下\u306E\u30D7\u30EC\u30D3\u30E5\u30FC\u304B\u3089\u30B3\u30D4\u30FC\u3057\u3066\u304F\u3060\u3055\u3044";
      setTimeout(() => {
        copyBtn.textContent = origLabel;
      }, 2500);
    }
  });
  $("btn-download-trajectory").addEventListener("click", () => {
    const jsonText = JSON.stringify(buildTrajectoryExport(), null, 2);
    const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    a.href = url;
    a.download = `washi-ai-shift-trajectory-${ts}.json`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  });
  $("btn-clear-trajectory").addEventListener("click", () => {
    trajectoryTurns.length = 0;
    syncTrajectoryUI();
  });
}

async function bootstrap(): Promise<void> {
  setupEventListeners();
  syncConfigInputsFromState();

  updateLanguageButtonsUI(currentLocale);
  const cat = getShiftCatalog(currentLocale);
  if (cat.ui) {
    document.title = cat.ui.title;
    const headerEl = document.querySelector(".demo-header-title");
    if (headerEl) headerEl.textContent = cat.ui.headerTitle;
    const tutBtn = document.getElementById("btn-toggle-tutorial");
    if (tutBtn) tutBtn.textContent = cat.ui.btnTutorial;
  }

  switchTab("schedule");

  appendChatMessage({
    role: "assistant",
    senderLabel: "🏥 AI \u30B7\u30D5\u30C8相談",
    initialText:
      "### 🏥 \u30CA\u30FC\u30B9\u30B9\u30B1\u30B8\u30E5\u30FC\u30EA\u30F3\u30B0 AI Copilot \u3078\u3088\u3046\u3053\u305D\n" +
      "1\u30F6月分\u306E病棟\u30B7\u30D5\u30C8表\u3092数理最適化（WaSHI / HiGHS）\u3067瞬時\u306B自動作成\u30FB調整\u3067\u304D\u307E\u3059。\n\n" +
      "1. **\u30B7\u30D5\u30C8自動作成**: 上部\u306E **「⚡ \u30B7\u30D5\u30C8\u3092自動作成」** \u3092\u30AF\u30EA\u30C3\u30AF\u3059\u308B\u3068、30名\u306E最適\u30B7\u30D5\u30C8\u304C一括編成\u3055\u308C\u307E\u3059。\n" +
      "2. **個別調整\u30FB固定**: 表\u306E\u30DE\u30B9目\u3092直接\u30AF\u30EA\u30C3\u30AF\u3059\u308B\u304B、\u3053\u306E\u30C1\u30E3\u30C3\u30C8\u3067「鈴木\u3055\u3093\u306E15日\u3092日勤\u306B\u3057\u3066」\u306E\u3088\u3046\u306B指示\u3059\u308B\u3068固定\u3067\u304D\u307E\u3059。\n" +
      "3. **基礎\u30C7\u30FC\u30BF & \u30EB\u30FC\u30EB変更**: 「👥 基礎\u30C7\u30FC\u30BF」\u30BF\u30D6\u3067CSV入出力\u3084名簿管理、「⚙️ 条件\u30FB\u30EB\u30FC\u30EB設定」\u30BF\u30D6\u3067必要人数\u308436協定\u30FB連勤上限\u306A\u3069\u3092\u30AB\u30B9\u30BF\u30DE\u30A4\u30BA\u3067\u304D\u307E\u3059。",
  });

  // Check LanguageModel availability and pre-warm session if already available
  void checkGeminiNanoAvailability()
    .then((st) => {
      updateNanoStatusUI(st);
      if (st === "available") {
        void checkAndInitNano(true);
      }
    })
    .catch((err) => {
      console.error("Initial Gemini Nano availability check failed:", err);
      updateNanoStatusUI("unavailable");
    });

  renderAllViews();
}

if (typeof document !== "undefined") {
  void bootstrap();
}
