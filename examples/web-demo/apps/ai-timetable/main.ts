import {
  DAYS_OF_WEEK,
  PERIODS,
  STUDENT_COHORTS,
  type AiTimetableTrajectoryExport,
  type AssignedSession,
  type CustomRuleKind,
  type CustomTimetableRule,
  type MovedSessionHint,
  type TimetableCellDiff,
  type TimetableDay,
  type TimetableEvaluationReport,
  type TimetablePeriod,
  type TimetableState,
  type TrajectoryTurnRecord,
  type WashiTimetableSolveOutcome,
  type WeeklyTimetableSolution,
} from "./types";
import {
  CATEGORY_I18N,
  COHORT_I18N,
  DAY_FULL_I18N,
  DAY_HEADER_I18N,
  DAY_SHORT_I18N,
  EQUIPMENT_I18N,
  ROOM_TYPE_I18N,
  UI_TEXT_I18N,
  formatConstraintMetaI18n,
  formatCustomRuleI18n,
  formatDiffReasonI18n,
  formatPeriodI18n,
  formatSlotI18n,
  formatSlotReasonI18n,
  formatUiTemplate,
  getCourseI18n,
  getProfessorI18n,
  getRoomI18n,
  getTimetableLang,
  pickTimetableLang,
  setTimetableLang,
  type TimetableLang,
} from "./i18n";
import {
  createBlankTimetableState,
  generateTimetableState,
  injectTimetableConflictScenario,
} from "./generator";
import {
  exportCoursesCsv,
  exportProfessorsCsv,
  exportRoomsCsv,
  getSampleCoursesCsv,
  getSampleProfessorsCsv,
  getSampleRoomsCsv,
  parseCoursesCsv,
  parseProfessorsCsv,
  parseRoomsCsv,
  validateTimetableDataset,
} from "./csv-handler";
import {
  buildTimetableWashiModel,
  diagnoseTimetableWithHiGHS,
  generateTimetableWashiCodePreview,
  isRoomCompatibleWithCourse,
  solveTimetableWithWashi,
} from "./solver";
import { isBrowserWebWorkerAvailable } from "../../../../src/modeler/solvers/browser-worker";
import {
  applyTimetableChatOperationsToState,
  createTimetableGeminiNanoManager,
  type GeminiNanoStatus,
} from "./nano-client";

export type TimetableBoardViewMode = "cohorts_4" | "professors_matrix" | "rooms_matrix";

declare global {
  interface Window {
    __WASHI_AI_TIMETABLE_TRAJECTORY__?: AiTimetableTrajectoryExport;
  }
}

let activeLang: TimetableLang = getTimetableLang();
// Start with default baseline master data and empty timetable until user clicks solve (like AI Shift)
let appState: TimetableState = generateTimetableState();
let currentTimetable: WeeklyTimetableSolution | null = null;
let currentEvaluation: TimetableEvaluationReport | null = null;
let lastSolveOutcome: WashiTimetableSolveOutcome | null = null;
let lastNanoStatus: GeminiNanoStatus = "unavailable";
let activeViewMode: TimetableBoardViewMode = "cohorts_4";
let activeCrossFilter: { kind: "prof" | "room"; id: string } | null = null;

let isSolving = false;
let pendingSolveRequested = false;
let pendingSolveOptions: { movedSession?: MovedSessionHint } | undefined;
let pendingSolveWaiters: Array<{
  resolve: (res: WashiTimetableSolveOutcome | null) => void;
  reject: (err: unknown) => void;
}> = [];
let activeSolveAbortController: AbortController | null = null;
let activeChatAbortController: AbortController | null = null;

const nanoManager = createTimetableGeminiNanoManager();
const trajectoryTurns: TrajectoryTurnRecord[] = [];

// Buffered CSV profiles awaiting import confirmation
let pendingCsvProfs: typeof appState.professors | null = null;
let pendingCsvRooms: typeof appState.rooms | null = null;
let pendingCsvCourses: typeof appState.courses | null = null;

// Drag and drop state for timetable sessions
export interface TimetableDragPayload {
  courseId: string;
  sessionIndex: number;
  fromDay: TimetableDay;
  fromPeriod: TimetablePeriod;
  fromRoomId: string;
  fromProfId: string;
  sourceView: TimetableBoardViewMode;
}

let activeDragPayload: TimetableDragPayload | null = null;
let isDraggingJustFinished = false;
let revertFeedbackTimer: ReturnType<typeof setTimeout> | null = null;

function clearRevertFeedback(): void {
  if (revertFeedbackTimer !== null && typeof clearTimeout === "function") {
    clearTimeout(revertFeedbackTimer);
    revertFeedbackTimer = null;
  }
  document
    ?.querySelectorAll?.(
      ".is-revert-flash, .is-revert-cohort, .is-drop-rejected, .is-card-reverted"
    )
    ?.forEach((el) => {
      el.classList?.remove?.(
        "is-revert-flash",
        "is-revert-cohort",
        "is-drop-rejected",
        "is-card-reverted"
      );
    });
}

function flashRevertFeedback(
  course: CourseProfile,
  fromDay: TimetableDay,
  fromPeriod: TimetablePeriod,
  toDay: TimetableDay,
  toPeriod: TimetablePeriod,
  toRoomId?: string
): void {
  if (typeof document === "undefined") return;
  clearRevertFeedback();

  document?.getElementById?.("timetable-views-container")?.classList?.add?.("is-revert-flash");

  if (activeViewMode === "cohorts_4") {
    for (const cohortId of course.cohorts) {
      document
        ?.querySelectorAll?.(`.cohort-board-card[data-cohort-id="${cohortId}"]`)
        ?.forEach((card) => card.classList?.add?.("is-revert-cohort"));
      document
        ?.querySelectorAll?.(
          `.mini-slot-td[data-cohort-id="${cohortId}"][data-day="${toDay}"][data-period="${toPeriod}"]`
        )
        ?.forEach((cell) => cell.classList?.add?.("is-drop-rejected"));
    }
  } else if (activeViewMode === "professors_matrix") {
    document
      ?.querySelectorAll?.(
        `.matrix-slot-cell[data-prof-id="${course.professorId}"][data-day="${toDay}"][data-period="${toPeriod}"]`
      )
      ?.forEach((cell) => cell.classList?.add?.("is-drop-rejected"));
  } else {
    const selector = toRoomId
      ? `.matrix-slot-cell[data-room-id="${toRoomId}"][data-day="${toDay}"][data-period="${toPeriod}"]`
      : `.matrix-slot-cell[data-day="${toDay}"][data-period="${toPeriod}"]`;
    document?.querySelectorAll?.(selector)?.forEach((cell) => {
      cell.classList?.add?.("is-drop-rejected");
    });
  }

  document
    ?.querySelectorAll?.(
      `[data-course-id="${course.id}"][data-day="${fromDay}"][data-period="${fromPeriod}"]`
    )
    ?.forEach((cardEl) => cardEl.classList?.add?.("is-card-reverted"));

  if (typeof setTimeout === "function") {
    revertFeedbackTimer = setTimeout(() => {
      revertFeedbackTimer = null;
      clearRevertFeedback();
    }, 2200);
  }
}

function cleanupDragTargets(): void {
  document
    ?.querySelectorAll?.(
      ".is-drag-target, .is-drag-invalid, .is-dragging, .is-drag-cascade-target, .is-drag-blocked-hint"
    )
    ?.forEach((el) => {
      el.classList?.remove?.(
        "is-drag-target",
        "is-drag-invalid",
        "is-dragging",
        "is-drag-cascade-target",
        "is-drag-blocked-hint"
      );
    });
}

function focusCascadeCourseCards(courseId: string | null): void {
  document?.querySelectorAll?.(".is-cascade-focused")?.forEach((el) => {
    el.classList?.remove?.("is-cascade-focused");
  });
  if (!courseId) return;
  document
    ?.querySelectorAll?.(
      `.course-session-card[data-course-id="${courseId}"], .matrix-course-btn[data-course-id="${courseId}"], [data-vacated-course-id="${courseId}"]`
    )
    ?.forEach((el) => {
      el.classList?.add?.("is-cascade-focused");
    });
}

function highlightDragPreviewSlots(payload: TimetableDragPayload): void {
  if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return;
  const course = appState.courses.find((c) => c.id === payload.courseId);
  if (!course) return;
  const prof = appState.professors.find((p) => p.id === course.professorId);
  const courseMap = new Map(appState.courses.map((c) => [c.id, c]));
  const compatibleRoomIds = new Set(
    appState.rooms
      .filter((r) => isRoomCompatibleWithCourse(r, course, appState.config).compatible)
      .map((r) => r.id)
  );

  const noOverlapPartnerIds = new Set<string>();
  for (const r of appState.customRules) {
    if (!r.enabled || r.isHard === false || r.kind !== "course_no_overlap") continue;
    if (r.courseId === course.id && r.secondCourseId) noOverlapPartnerIds.add(r.secondCourseId);
    if (r.secondCourseId === course.id && r.courseId) noOverlapPartnerIds.add(r.courseId);
  }

  const customMaxRule = prof
    ? appState.customRules.find(
        (r) =>
          r.enabled &&
          r.isHard !== false &&
          r.kind === "prof_max_daily" &&
          r.professorId === prof.id
      )
    : undefined;
  const maxDaily =
    customMaxRule?.maxDailySessions ??
    (prof
      ? Math.min(prof.maxSessionsPerDay, appState.config.maxProfessorSessionsPerDay)
      : appState.config.maxProfessorSessionsPerDay);

  document
    .querySelectorAll<HTMLElement>(".mini-slot-td[data-day][data-period], .matrix-slot-cell[data-day][data-period]")
    .forEach((cell) => {
      const day = cell.dataset.day as TimetableDay | undefined;
      const period = Number(cell.dataset.period) as TimetablePeriod;
      if (!day || !period) return;
      const cellRoomId = cell.dataset.roomId;
      const cellProfId = cell.dataset.profId;
      const cellCohortId = cell.dataset.cohortId;

      // In cohorts_4 view, scope drag preview highlights to the cohorts taking this course
      if (cellCohortId && !(course.cohorts as readonly string[]).includes(cellCohortId)) {
        return;
      }

      // Skip source cell itself (allow room swaps within rooms_matrix)
      if (
        day === payload.fromDay &&
        period === payload.fromPeriod &&
        (!cellRoomId || cellRoomId === payload.fromRoomId) &&
        (!cellProfId || cellProfId === payload.fromProfId)
      ) {
        return;
      }

      if (cellProfId && cellProfId !== course.professorId) {
        cell.classList.add("is-drag-blocked-hint");
        return;
      }

      const enforceProfDays = prof
        ? prof.employment === "adjunct"
          ? appState.config.enforceAdjunctDayRestrictions
          : appState.config.enforceProfessorAvailability
        : false;
      const isProfDayNg = Boolean(prof && enforceProfDays && prof.unavailableDays.includes(day));
      const isProfSlotNg = Boolean(
        prof &&
          appState.config.enforceProfessorAvailability &&
          prof.unavailableSlots.some((u) => u.day === day && u.period === period)
      );
      const isForbidRule = appState.customRules.some(
        (r) =>
          r.enabled &&
          r.isHard !== false &&
          r.kind === "forbid_slot" &&
          (r.courseId === course.id || r.professorId === course.professorId) &&
          (!r.days || r.days.length === 0 || r.days.includes(day)) &&
          (!r.periods || r.periods.length === 0 || r.periods.includes(period))
      );
      const isClosedRoom = Boolean(
        cellRoomId &&
          appState.customRules.some(
            (r) =>
              r.enabled &&
              r.isHard !== false &&
              r.kind === "room_closure" &&
              r.roomId === cellRoomId &&
              (!r.days || r.days.length === 0 || r.days.includes(day)) &&
              (!r.periods || r.periods.length === 0 || r.periods.includes(period))
          )
      );
      const isIncompatRoom = Boolean(cellRoomId && !compatibleRoomIds.has(cellRoomId));

      if (isProfDayNg || isProfSlotNg || isForbidRule || isClosedRoom || isIncompatRoom) {
        cell.classList.add("is-drag-blocked-hint");
        return;
      }

      if (!currentTimetable) return;
      const slotSessions = (currentTimetable.bySlot[`${day}_${period}`] ?? []).filter(
        (s) => !(s.courseId === payload.courseId && day === payload.fromDay && period === payload.fromPeriod)
      );
      const hasProfCollision = slotSessions.some(
        (s) => courseMap.get(s.courseId)?.professorId === course.professorId
      );
      const profDayLoad =
        day === payload.fromDay
          ? 0
          : currentTimetable.sessions.filter(
              (s) => s.day === day && courseMap.get(s.courseId)?.professorId === course.professorId
            ).length;
      const hitsProfDailyCap = Boolean(day !== payload.fromDay && profDayLoad >= maxDaily);
      const hasCohortCollision =
        appState.config.enforceCohortNoOverlap &&
        slotSessions.some((s) => {
          const other = courseMap.get(s.courseId);
          return other && other.cohorts.some((coh) => course.cohorts.includes(coh));
        });
      const occupiedCompatCount = slotSessions.filter((s) => compatibleRoomIds.has(s.roomId)).length;
      const hasRoomCollision = cellRoomId
        ? Boolean(currentTimetable.bySlotAndRoom[`${day}_${period}_${cellRoomId}`])
        : compatibleRoomIds.size > 0 && occupiedCompatCount >= compatibleRoomIds.size;
      const hasRuleOverlap = slotSessions.some((s) => noOverlapPartnerIds.has(s.courseId));

      if (
        hasProfCollision ||
        hitsProfDailyCap ||
        hasCohortCollision ||
        hasRoomCollision ||
        hasRuleOverlap
      ) {
        cell.classList.add("is-drag-cascade-target");
      }
    });
}

function downloadTextFile(filename: string, content: string, mime = "text/csv;charset=utf-8"): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Missing DOM element #${id}`);
  }
  return el as T;
}

function setText(id: string, text: string): void {
  const el = document.getElementById(id);
  if (el) el.textContent = text;
}

function setHtml(id: string, html: string): void {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function buildTrajectoryExport(): AiTimetableTrajectoryExport {
  return {
    exportedAt: new Date().toISOString(),
    userAgent: typeof navigator !== "undefined" ? navigator.userAgent : "unknown",
    nanoStatus: nanoManager.getStatus(),
    turnCount: trajectoryTurns.length,
    currentStateSummary: {
      config: { ...appState.config },
      customRules: [...appState.customRules],
    },
    turns: trajectoryTurns,
  };
}

function syncTrajectoryUI(): void {
  const payload = buildTrajectoryExport();
  if (typeof window !== "undefined") {
    window.__WASHI_AI_TIMETABLE_TRAJECTORY__ = payload;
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

export function switchTab(tabName: "timetable" | "constraints" | "catalog"): void {
  const workspace = document.getElementById("ai-timetable-workspace");
  if (workspace) {
    workspace.dataset.activeTab = tabName;
  }
  const tabBtns = document.querySelectorAll<HTMLButtonElement>(".results-tab-btn");
  tabBtns.forEach((b) => {
    const active = b.dataset.tab === tabName;
    b.classList.toggle("active", active);
    b.setAttribute("aria-selected", active ? "true" : "false");
  });
  for (const panelId of ["timetable", "constraints", "catalog"]) {
    const panel = $(`tab-panel-${panelId}`);
    panel.hidden = panelId !== tabName;
  }
}

// ==================== SAFE MARKDOWN DOM RENDERER ====================
function appendInlineMarkdown(parent: HTMLElement, text: string): void {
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

    if (trimmed === "") {
      i++;
      continue;
    }

    if (trimmed.startsWith("```")) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !(lines[i] ?? "").trim().startsWith("```")) {
        codeLines.push(lines[i] ?? "");
        i++;
      }
      if (i < lines.length) i++;
      const preEl = document.createElement("pre");
      preEl.className = "md-code-block";
      const codeEl = document.createElement("code");
      codeEl.textContent = codeLines.join("\n");
      preEl.appendChild(codeEl);
      container.appendChild(preEl);
      continue;
    }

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

    if (/^([-*•\u30FB]|\d+\.)\s+/.test(trimmed)) {
      const isOrdered = /^\d+\.\s+/.test(trimmed);
      const listEl = document.createElement(isOrdered ? "ol" : "ul");
      listEl.className = "md-list";
      while (i < lines.length) {
        const l = (lines[i] ?? "").trim();
        const itemMatch = l.match(/^([-*•\u30FB]|\d+\.)\s+(.+)$/);
        if (!itemMatch) break;
        const li = document.createElement("li");
        appendInlineMarkdown(li, itemMatch[2]);
        listEl.appendChild(li);
        i++;
      }
      container.appendChild(listEl);
      continue;
    }

    const pEl = document.createElement("p");
    pEl.className = "md-p";
    appendInlineMarkdown(pEl, trimmed);
    container.appendChild(pEl);
    i++;
  }
}

function appendChatMessage(
  role: "user" | "assistant" | "system",
  markdownText: string,
  appliedOps?: string[],
  isWelcome = false
): { msgEl: HTMLElement; bodyEl: HTMLElement; opsEl: HTMLElement | null } {
  const ui = UI_TEXT_I18N[activeLang];
  const logEl = $("chat-messages");
  const msgEl = document.createElement("div");
  msgEl.className = `chat-msg chat-msg-${role}`;
  msgEl.dataset.chatRole = role;
  if (isWelcome) {
    msgEl.dataset.welcomeMsg = "true";
  }

  const headerEl = document.createElement("div");
  headerEl.className = "chat-msg-header";
  const senderSpan = document.createElement("span");
  senderSpan.dataset.chatSender = role;
  senderSpan.textContent =
    role === "user"
      ? ui.chatSenderUser
      : role === "assistant"
        ? ui.chatSenderAssistant
        : ui.chatSenderSystem;
  const timeSpan = document.createElement("span");
  const locale = activeLang === "en" ? "en-US" : activeLang === "zh" ? "zh-CN" : "ja-JP";
  timeSpan.textContent = new Date().toLocaleTimeString(locale, {
    hour: "2-digit",
    minute: "2-digit",
  });
  headerEl.append(senderSpan, timeSpan);

  const bodyEl = document.createElement("div");
  bodyEl.className = "chat-msg-body";
  renderSafeMarkdown(bodyEl, markdownText);

  msgEl.append(headerEl, bodyEl);

  let opsEl: HTMLElement | null = null;
  if (appliedOps && appliedOps.length > 0) {
    opsEl = document.createElement("div");
    opsEl.className = "chat-applied-ops";
    for (const opText of appliedOps) {
      const pill = document.createElement("div");
      pill.className = "chat-op-pill";
      pill.textContent = `✓ ${opText}`;
      opsEl.appendChild(pill);
    }
    msgEl.appendChild(opsEl);
  }

  logEl.appendChild(msgEl);
  logEl.scrollTop = logEl.scrollHeight;
  return { msgEl, bodyEl, opsEl };
}

export function isGeminiNanoVisibleStatus(status: GeminiNanoStatus): boolean {
  return status === "available" || status === "downloadable" || status === "downloading";
}

function isCompactAiDrawerViewport(): boolean {
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(max-width: 1100px)").matches;
  }
  return true;
}

export function setAiDrawerOpen(open: boolean): void {
  if (typeof document === "undefined") return;
  const effectiveOpen = open && isCompactAiDrawerViewport();
  const workspace = document.getElementById("ai-timetable-workspace");
  const toggleBtn = document.getElementById("btn-toggle-ai-drawer");
  const backdrop = document.getElementById("ai-drawer-backdrop");
  if (workspace) {
    workspace.dataset.aiDrawerOpen = effectiveOpen ? "true" : "false";
  }
  if (toggleBtn) {
    toggleBtn.setAttribute("aria-expanded", effectiveOpen ? "true" : "false");
  }
  if (backdrop) {
    backdrop.hidden = !effectiveOpen;
  }
  if (open && (effectiveOpen || isGeminiNanoVisibleStatus(lastNanoStatus))) {
    const closeBtn = document.getElementById("btn-close-ai-drawer") as HTMLButtonElement | null;
    const chatInput = document.getElementById("chat-input") as HTMLTextAreaElement | null;
    (chatInput ?? closeBtn)?.focus?.();
  }
}

export function clearWorkspaceActionBanner(): void {
  if (typeof document === "undefined") return;
  clearRevertFeedback();
  const banner = document.getElementById("workspace-action-banner");
  const body = document.getElementById("workspace-action-body");
  if (banner) {
    banner.hidden = true;
    banner.classList?.remove?.("is-revert-pulse");
    if (banner.dataset) {
      delete banner.dataset.revert;
    }
  }
  if (body) body.replaceChildren();
  focusCascadeCourseCards(null);
}

export function showWorkspaceNotice(
  title: string,
  opts?: {
    variant?: "info" | "success" | "warning" | "error";
    emphasizeRevert?: boolean;
    detailLines?: string[];
    cascadeSteps?: Array<{
      courseId: string;
      stepLabel: string;
      courseLabel: string;
      transition: string;
      reason: string;
      isUserMove: boolean;
    }>;
    showBanner?: boolean;
    clearBanner?: boolean;
    autoHideMs?: number;
  }
): void {
  if (typeof document === "undefined") return;
  const variant = opts?.variant ?? "info";
  const ui = UI_TEXT_I18N[activeLang];

  // 1. Update persistent inline banner when requested (or clear obsolete banner when resolved)
  const banner = document.getElementById("workspace-action-banner");
  const bannerBody = document.getElementById("workspace-action-body");
  if (opts?.showBanner && banner && bannerBody) {
    bannerBody.replaceChildren();
    banner.dataset.variant = variant;
    banner.classList?.remove?.("is-revert-pulse");
    if (opts.emphasizeRevert) {
      banner.dataset.revert = "true";
    } else if (banner.dataset) {
      delete banner.dataset.revert;
    }
    const heading = document.createElement("strong");
    heading.className = "workspace-banner-title";
    heading.textContent = title;
    bannerBody.appendChild(heading);
    if (opts.cascadeSteps && opts.cascadeSteps.length > 0) {
      const list = document.createElement("ol");
      list.className = "workspace-cascade-list";
      let stickyCourseId: string | null = null;
      const stepButtons: HTMLButtonElement[] = [];

      for (const step of opts.cascadeSteps) {
        const li = document.createElement("li");
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = step.isUserMove
          ? "cascade-step-btn is-user-step"
          : "cascade-step-btn is-auto-step";
        btn.dataset.courseId = step.courseId;

        const badge = document.createElement("span");
        badge.className = "cascade-step-badge";
        badge.textContent = step.stepLabel;

        const courseEl = document.createElement("span");
        courseEl.className = "cascade-step-course";
        courseEl.textContent = step.courseLabel;

        const arrowEl = document.createElement("span");
        arrowEl.className = "cascade-step-arrow";
        arrowEl.textContent = step.transition;

        btn.append(badge, courseEl, arrowEl);
        if (step.reason) {
          const reasonEl = document.createElement("span");
          reasonEl.className = "cascade-step-reason";
          reasonEl.textContent = step.reason;
          btn.appendChild(reasonEl);
        }

        btn.addEventListener("mouseenter", () => {
          focusCascadeCourseCards(step.courseId);
        });
        btn.addEventListener("mouseleave", () => {
          focusCascadeCourseCards(stickyCourseId);
        });
        btn.addEventListener("click", () => {
          const isSame = stickyCourseId === step.courseId;
          stickyCourseId = isSame ? null : step.courseId;
          for (const sb of stepButtons) {
            sb.classList?.toggle?.("is-active", !isSame && sb === btn);
          }
          focusCascadeCourseCards(stickyCourseId);
          if (!isSame) {
            document
              ?.querySelector?.(
                `.course-session-card[data-course-id="${step.courseId}"], .matrix-course-btn[data-course-id="${step.courseId}"]`
              )
              ?.scrollIntoView?.({ block: "nearest", inline: "nearest", behavior: "smooth" });
          }
        });

        stepButtons.push(btn);
        li.appendChild(btn);
        list.appendChild(li);
      }
      bannerBody.appendChild(list);
    } else if (opts.detailLines && opts.detailLines.length > 0) {
      const list = document.createElement("ul");
      list.className = "workspace-banner-list";
      for (const line of opts.detailLines) {
        const li = document.createElement("li");
        li.textContent = line;
        list.appendChild(li);
      }
      bannerBody.appendChild(list);
    }
    banner.hidden = false;
    if (opts.emphasizeRevert) {
      void banner.offsetWidth;
      banner.classList?.add?.("is-revert-pulse");
    }
  } else if (opts?.clearBanner) {
    clearWorkspaceActionBanner();
  }

  // 2. Push lightweight toast notification to #workspace-toast-region (never into AI chat)
  const toastRegion = document.getElementById("workspace-toast-region") as
    | (HTMLElement & { showPopover?: () => void; hidePopover?: () => void })
    | null;
  if (!toastRegion) return;

  const toast = document.createElement("div");
  toast.className = opts?.emphasizeRevert
    ? `workspace-toast workspace-toast-${variant} workspace-toast-revert`
    : `workspace-toast workspace-toast-${variant}`;

  const content = document.createElement("div");
  content.className = "workspace-toast-content";
  const titleEl = document.createElement("div");
  titleEl.className = "workspace-toast-title";
  titleEl.textContent = title;
  content.appendChild(titleEl);
  if (opts?.detailLines && opts.detailLines.length > 0) {
    const visibleToastLines = opts.detailLines.slice(0, 2);
    for (const line of visibleToastLines) {
      const subEl = document.createElement("div");
      subEl.className = "workspace-toast-detail";
      subEl.textContent = line;
      content.appendChild(subEl);
    }
    if (opts.detailLines.length > 2) {
      const moreEl = document.createElement("div");
      moreEl.className = "workspace-toast-detail";
      moreEl.textContent = formatUiTemplate(ui.noticeCascadeMore, {
        count: opts.detailLines.length - 2,
      });
      content.appendChild(moreEl);
    }
  }

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "workspace-toast-close";
  closeBtn.setAttribute("aria-label", ui.toastCloseLabel);
  closeBtn.textContent = "✕";

  const removeToast = () => {
    toast.remove();
    if ((toastRegion.children?.length ?? 0) === 0) {
      toastRegion.dataset.open = "false";
      try {
        toastRegion.hidePopover?.();
      } catch {
        // Ignore if not in top layer
      }
    }
  };
  closeBtn.addEventListener("click", removeToast);

  toast.append(content, closeBtn);
  toastRegion.appendChild(toast);
  toastRegion.dataset.open = "true";
  try {
    toastRegion.showPopover?.();
  } catch {
    // Ignore when headless / already shown / unsupported
  }

  const timeoutMs =
    opts?.autoHideMs ?? (variant === "warning" || variant === "error" ? 8000 : 5600);
  if (timeoutMs > 0 && typeof setTimeout === "function") {
    setTimeout(removeToast, timeoutMs);
  }
}

export function updateNanoStatusUI(status: GeminiNanoStatus, pct?: number | null): void {
  lastNanoStatus = status;
  if (typeof document === "undefined") return;
  const ui = UI_TEXT_I18N[activeLang];
  const aiVisible = isGeminiNanoVisibleStatus(status);

  const workspace = document.getElementById("ai-timetable-workspace");
  if (workspace) {
    workspace.dataset.aiAvailable = aiVisible ? "true" : "false";
  }

  const chatPane = document.getElementById("chat-pane-aside");
  if (chatPane) {
    chatPane.hidden = !aiVisible;
  }

  const toggleDrawerBtn = document.getElementById("btn-toggle-ai-drawer");
  if (toggleDrawerBtn) {
    toggleDrawerBtn.hidden = !aiVisible;
  }

  const btnAskConflict = document.getElementById("btn-ask-nano-conflict");
  if (btnAskConflict) {
    btnAskConflict.hidden = !aiVisible;
  }

  const btnTutStep4 = document.getElementById("btn-tut-step4");
  if (btnTutStep4) {
    btnTutStep4.hidden = !aiVisible;
  }

  if (!aiVisible) {
    setAiDrawerOpen(false);
  }

  const badge = document.getElementById("nano-status-badge");
  const unavailBanner = document.getElementById("nano-unavailable-banner");
  const dlWrap = document.getElementById("nano-download-bar-wrap");
  const dlBar = document.getElementById("nano-download-bar");
  const dlLabel = document.getElementById("nano-download-label");

  if (!badge) return;
  badge.className = "nano-badge";
  if (status === "available") {
    badge.classList.add("nano-ready");
    badge.textContent = ui.nanoReady;
    if (unavailBanner) unavailBanner.hidden = true;
    if (dlWrap) dlWrap.hidden = true;
  } else if (status === "downloading") {
    badge.classList.add("nano-downloadable");
    badge.textContent = ui.nanoDownloading;
    if (unavailBanner) unavailBanner.hidden = true;
    if (dlWrap) dlWrap.hidden = false;
    const p = pct ?? 0;
    if (dlBar) dlBar.style.width = `${p}%`;
    if (dlLabel) dlLabel.textContent = `${p}%`;
  } else if (status === "downloadable") {
    badge.classList.add("nano-downloadable");
    badge.textContent = ui.nanoDownloadable;
    if (unavailBanner) unavailBanner.hidden = true;
    if (dlWrap) dlWrap.hidden = true;
  } else {
    badge.classList.add("nano-unavailable");
    badge.textContent = ui.nanoUnavailableBadge;
    if (unavailBanner) unavailBanner.hidden = false;
    if (dlWrap) dlWrap.hidden = true;
  }
}

function populateSelectOptions(): void {
  const ui = UI_TEXT_I18N[activeLang];
  const courseSelectIds = [
    "select-new-rule-course1",
    "select-new-rule-course2",
    "dialog-select-course",
  ];
  for (const id of courseSelectIds) {
    const sel = $<HTMLSelectElement>(id);
    const prevVal = sel.value;
    sel.replaceChildren();
    for (const c of appState.courses) {
      const prof = appState.professors.find((p) => p.id === c.professorId);
      const cI18n = getCourseI18n(c, activeLang);
      const pI18n = prof ? getProfessorI18n(prof, activeLang) : null;
      const cohortStr = c.cohorts.map((cid) => COHORT_I18N[activeLang][cid].shortLabel).join("/");
      const opt = document.createElement("option");
      opt.value = c.id;
      opt.textContent = `${c.id}: ${cI18n.title} (${cohortStr} · ${pI18n?.shortName ?? ""})`;
      sel.appendChild(opt);
    }
    if (prevVal && appState.courses.some((c) => c.id === prevVal)) {
      sel.value = prevVal;
    } else if (id === "select-new-rule-course2" && appState.courses.length > 1) {
      sel.value = appState.courses[1].id;
    }
  }

  const roomSelectIds = ["select-new-rule-room", "dialog-select-room"];
  for (const id of roomSelectIds) {
    const sel = $<HTMLSelectElement>(id);
    const prevVal = sel.value;
    sel.replaceChildren();
    const autoOpt = document.createElement("option");
    autoOpt.value = "";
    autoOpt.textContent = ui.autoAssignRoomOpt;
    sel.appendChild(autoOpt);
    for (const r of appState.rooms) {
      const rI18n = getRoomI18n(r, activeLang);
      const opt = document.createElement("option");
      opt.value = r.id;
      const capText = pickTimetableLang(activeLang, {
        ja: `定員${r.capacity}名`,
        en: `Cap ${r.capacity}`,
        zh: `容量${r.capacity}人`,
      });
      opt.textContent = `${rI18n.name} (${capText} · ${ROOM_TYPE_I18N[activeLang][r.roomType]})`;
      sel.appendChild(opt);
    }
    if (prevVal && appState.rooms.some((r) => r.id === prevVal)) {
      sel.value = prevVal;
    }
  }

  const daySelectIds = ["select-new-rule-day", "dialog-select-day"];
  for (const id of daySelectIds) {
    const sel = $<HTMLSelectElement>(id);
    const prev = sel.value;
    Array.from(sel.options).forEach((opt) => {
      const d = opt.value as TimetableDay;
      if (DAY_HEADER_I18N[activeLang][d]) {
        opt.textContent = DAY_HEADER_I18N[activeLang][d];
      }
    });
    if (prev) sel.value = prev;
  }

  const periodSelectIds = ["select-new-rule-period", "dialog-select-period"];
  for (const id of periodSelectIds) {
    const sel = $<HTMLSelectElement>(id);
    const prev = sel.value;
    Array.from(sel.options).forEach((opt) => {
      const p = Number(opt.value) as TimetablePeriod;
      if (p >= 1 && p <= 5) {
        opt.textContent = formatPeriodI18n(p, activeLang);
      }
    });
    if (prev) sel.value = prev;
  }
}

function applyCrossHighlightClasses(): void {
  const cards = document.querySelectorAll<HTMLElement>("[data-course-id]");
  if (!activeCrossFilter) {
    cards.forEach((el) => {
      el.classList.remove("is-cross-dimmed", "is-cross-highlighted");
    });
    return;
  }

  cards.forEach((el) => {
    const profId = el.dataset.profId;
    const roomId = el.dataset.roomId;
    const matched =
      (activeCrossFilter?.kind === "prof" && profId === activeCrossFilter.id) ||
      (activeCrossFilter?.kind === "room" && roomId === activeCrossFilter.id);
    el.classList.toggle("is-cross-highlighted", matched);
    el.classList.toggle("is-cross-dimmed", !matched);
  });
}

function renderCrossHighlightBar(): void {
  const ui = UI_TEXT_I18N[activeLang];
  const bar = $("cross-highlight-bar");
  bar.replaceChildren();

  const label = document.createElement("span");
  label.className = "cross-bar-label";
  label.textContent = ui.crossBarLabel;
  bar.appendChild(label);

  const clearChip = document.createElement("button");
  clearChip.type = "button";
  clearChip.className = `cross-chip ${activeCrossFilter === null ? "active" : ""}`;
  clearChip.textContent = ui.crossBarAll;
  clearChip.addEventListener("click", () => {
    activeCrossFilter = null;
    renderCrossHighlightBar();
    applyCrossHighlightClasses();
  });
  bar.appendChild(clearChip);

  for (const p of appState.professors) {
    const pI18n = getProfessorI18n(p, activeLang);
    const chip = document.createElement("button");
    chip.type = "button";
    const isActive = activeCrossFilter?.kind === "prof" && activeCrossFilter.id === p.id;
    chip.className = `cross-chip ${isActive ? "active" : ""}`;
    chip.textContent = `👨‍🏫${pI18n.shortName}${p.employment === "adjunct" ? ui.adjunctSuffix : ""}`;
    chip.title = pickTimetableLang(activeLang, {
      ja: `${pI18n.name} (${pI18n.title}) \u304C担当\u3059\u308B\u30B3\u30DE\u3092全学年\u306E時間割\u3067\u30CF\u30A4\u30E9\u30A4\u30C8`,
      en: `Highlight courses taught by ${pI18n.name} (${pI18n.title}) across all cohort boards`,
      zh: `在所有年级课表中高亮显示 ${pI18n.name} (${pI18n.title}) 讲授的课程`,
    });
    chip.addEventListener("mouseenter", () => {
      const prev = activeCrossFilter;
      activeCrossFilter = { kind: "prof", id: p.id };
      applyCrossHighlightClasses();
      activeCrossFilter = prev;
    });
    chip.addEventListener("mouseleave", () => {
      applyCrossHighlightClasses();
    });
    chip.addEventListener("click", () => {
      if (activeCrossFilter?.kind === "prof" && activeCrossFilter.id === p.id) {
        activeCrossFilter = null;
      } else {
        activeCrossFilter = { kind: "prof", id: p.id };
      }
      renderCrossHighlightBar();
      applyCrossHighlightClasses();
    });
    bar.appendChild(chip);
  }

  for (const r of appState.rooms) {
    const rI18n = getRoomI18n(r, activeLang);
    const chip = document.createElement("button");
    chip.type = "button";
    const isActive = activeCrossFilter?.kind === "room" && activeCrossFilter.id === r.id;
    chip.className = `cross-chip ${isActive ? "active" : ""}`;
    chip.textContent = `🏫${rI18n.shortName}`;
    chip.title = pickTimetableLang(activeLang, {
      ja: `${rI18n.name} (定員${r.capacity}名) \u3092使用\u3059\u308B\u30B3\u30DE\u3092全学年\u306E時間割\u3067\u30CF\u30A4\u30E9\u30A4\u30C8`,
      en: `Highlight courses assigned to ${rI18n.name} (Cap ${r.capacity}) across all cohort boards`,
      zh: `在所有年级课表中高亮显示使用 ${rI18n.name} (容量${r.capacity}人) 的课程`,
    });
    chip.addEventListener("mouseenter", () => {
      const prev = activeCrossFilter;
      activeCrossFilter = { kind: "room", id: r.id };
      applyCrossHighlightClasses();
      activeCrossFilter = prev;
    });
    chip.addEventListener("mouseleave", () => {
      applyCrossHighlightClasses();
    });
    chip.addEventListener("click", () => {
      if (activeCrossFilter?.kind === "room" && activeCrossFilter.id === r.id) {
        activeCrossFilter = null;
      } else {
        activeCrossFilter = { kind: "room", id: r.id };
      }
      renderCrossHighlightBar();
      applyCrossHighlightClasses();
    });
    bar.appendChild(chip);
  }
}

function renderTimetableBoard(): void {
  renderCrossHighlightBar();
  const ui = UI_TEXT_I18N[activeLang];

  const viewSelect = document.getElementById("select-view-mode") as HTMLSelectElement | null;
  if (viewSelect && viewSelect.value !== activeViewMode) {
    viewSelect.value = activeViewMode;
  }

  const emptyStateEl = document.getElementById("empty-timetable-state");
  const heroStateEl = document.getElementById("unscheduled-hero-state");
  const controlsBarEl = document.getElementById("schedule-controls-bar");
  const crossHighlightEl = document.getElementById("cross-highlight-bar");
  const guideEl = document.getElementById("board-interaction-guide");
  const viewsContainerEl = document.getElementById("timetable-views-container");

  if (appState.courses.length === 0) {
    if (heroStateEl) heroStateEl.hidden = true;
    if (controlsBarEl) controlsBarEl.hidden = true;
    if (crossHighlightEl) crossHighlightEl.hidden = true;
    if (guideEl) guideEl.hidden = true;
    if (viewsContainerEl) viewsContainerEl.hidden = true;
    if (emptyStateEl) {
      emptyStateEl.hidden = false;
      emptyStateEl.innerHTML = `
        <div class="empty-state-workflow">
          <div class="workflow-header">
            <h3>${pickTimetableLang(activeLang, {
              ja: "時間割\u30C7\u30FC\u30BF\u304C\u3042\u308A\u307E\u305B\u3093（白紙\u30E2\u30FC\u30C9）",
              en: "No Timetable Data (Blank Slate)",
              zh: "暂无排课数据（空白模式）",
            })}</h3>
            <p>${pickTimetableLang(activeLang, {
              ja: "時間割\u3092自動編成\u3059\u308B\u306B\u306F、\u307E\u305A教員名簿\u30FB教室設備\u30FB開講科目\u304C必要\u3067\u3059。「基礎\u30C7\u30FC\u30BF」\u30BF\u30D6\u3067登録\u3057\u3066\u304F\u3060\u3055\u3044。",
              en: "University timetabling requires faculty, classrooms, and courses. Please set up baseline data in the Master Data tab.",
              zh: "排课需要先录入教师、教室及课程数据。请前往“基础数据”标签页进行配置。",
            })}</p>
          </div>
          <div class="workflow-cards-grid">
            <div class="workflow-card highlighted">
              <div class="wf-card-icon">📚</div>
              <h4>${pickTimetableLang(activeLang, {
                ja: "基礎\u30C7\u30FC\u30BF管理\u3092開\u304F (推奨)",
                en: "Open Master Data (Recommended)",
                zh: "打开基础数据管理 (推荐)",
              })}</h4>
              <p>${pickTimetableLang(activeLang, {
                ja: "教員\u30FB教室\u30FB科目\u306E登録画面\u3092開\u304D、\u30B5\u30F3\u30D7\u30EB\u30C7\u30FC\u30BF\u3092読\u307F込\u3080\u304BCSV\u30D5\u30A1\u30A4\u30EB\u3092\u30A4\u30F3\u30DD\u30FC\u30C8\u3057\u307E\u3059。",
                en: "Open the master data catalog to load benchmark sample data or import your own CSVs.",
                zh: "打开基础数据名册，载入示例数据或导入自有CSV文件。",
              })}</p>
              <button type="button" id="btn-empty-view-catalog" class="btn-solve-primary">
                📚 ${pickTimetableLang(activeLang, {
                  ja: "基礎\u30C7\u30FC\u30BF管理\u3092開\u304F",
                  en: "Open Master Data",
                  zh: "打开基础数据管理",
                })}
              </button>
            </div>
            <div class="workflow-card">
              <div class="wf-card-icon">📂</div>
              <h4>${pickTimetableLang(activeLang, {
                ja: "手持\u3061\u306ECSV\u3092読\u307F込\u3080",
                en: "Import Your CSV Files",
                zh: "导入已有CSV文件",
              })}</h4>
              <p>${pickTimetableLang(activeLang, {
                ja: "professors.csv / rooms.csv / courses.csv \u306E3\u30D5\u30A1\u30A4\u30EB\u3092\u30A4\u30F3\u30DD\u30FC\u30C8\u3057\u3066自前\u306E\u30C7\u30FC\u30BF\u3067時間割\u3092作成\u3057\u307E\u3059。",
                en: "Import professors.csv, rooms.csv, and courses.csv to schedule your own university curriculum.",
                zh: "导入教师、教室与课程3份CSV文件，为自己的课程方案排课。",
              })}</p>
              <button type="button" id="btn-empty-csv" class="btn-toolbar-outline">
                📂 ${pickTimetableLang(activeLang, {
                  ja: "CSV読込\u30C0\u30A4\u30A2\u30ED\u30B0\u3092開\u304F",
                  en: "Open CSV Dialog",
                  zh: "打开CSV导入窗口",
                })}
              </button>
            </div>
            <div class="workflow-card">
              <div class="wf-card-icon">📥</div>
              <h4>${pickTimetableLang(activeLang, {
                ja: "CSV\u30C6\u30F3\u30D7\u30EC\u30FC\u30C8\u3092取得",
                en: "Download Templates",
                zh: "获取CSV模板",
              })}</h4>
              <p>${pickTimetableLang(activeLang, {
                ja: "CSV\u306E列名（ID\u30FB氏名\u30FB出講NG日\u30FB教室定員\u30FB履修学年等）\u3092確認\u3067\u304D\u308B\u30C6\u30F3\u30D7\u30EC\u30FC\u30C8\u3092保存\u3057\u307E\u3059。",
                en: "Download sample CSV templates to check column headers (IDs, names, unavailable days, room capacities, cohorts).",
                zh: "下载CSV模板以查阅表头格式（编号、姓名、不可出勤日、容量、年级等）。",
              })}</p>
              <button type="button" id="btn-empty-samples" class="btn-toolbar-outline">
                📥 ${pickTimetableLang(activeLang, {
                  ja: "\u30B5\u30F3\u30D7\u30EBCSV\u3092\u30C0\u30A6\u30F3\u30ED\u30FC\u30C9",
                  en: "Download Sample CSVs",
                  zh: "下载示例CSV",
                })}
              </button>
            </div>
          </div>
        </div>
      `;
      wireEmptyStateButtons();
    }
    const cohortsGrid = $("view-cohorts-grid");
    const matrixWrap = $("view-matrix-wrap");
    if (cohortsGrid) cohortsGrid.hidden = true;
    if (matrixWrap) matrixWrap.hidden = true;
    return;
  }

  if (emptyStateEl) emptyStateEl.hidden = true;

  const cohortsGrid = document.getElementById("view-cohorts-grid");
  const matrixWrap = document.getElementById("view-matrix-wrap");

  const isScheduled = Boolean(currentTimetable);
  if (heroStateEl) heroStateEl.hidden = isScheduled;
  if (controlsBarEl) controlsBarEl.hidden = false;
  if (crossHighlightEl) crossHighlightEl.hidden = !isScheduled;
  if (guideEl) {
    guideEl.hidden = !isScheduled;
    if (isScheduled) {
      const guideDragEl = document.getElementById("board-guide-drag");
      const guideOptEl = document.getElementById("board-guide-optimize");
      if (guideDragEl) guideDragEl.textContent = ui.boardGuideDrag;
      if (guideOptEl) guideOptEl.textContent = ui.boardGuideOptimize;
    }
  }
  if (viewsContainerEl) viewsContainerEl.hidden = false;

  const highlightDiff = $<HTMLInputElement>("chk-highlight-diff").checked;
  const courseMap = new Map(appState.courses.map((c) => [c.id, c]));
  const profMap = new Map(appState.professors.map((p) => [p.id, p]));
  const roomMap = new Map(appState.rooms.map((r) => [r.id, r]));

  const pinnedCourseSlots = new Set<string>();
  for (const r of appState.customRules) {
    if (r.enabled && r.kind === "pin_slot" && r.courseId && r.days && r.periods) {
      for (const d of r.days) {
        for (const p of r.periods) {
          pinnedCourseSlots.add(`${r.courseId}_${d}_${p}`);
        }
      }
    }
  }

  const changedCourseSlots = new Set<string>();
  const diffReasonBySlotCourse = new Map<string, string>();
  const diffEntryBySlotCourse = new Map<string, TimetableCellDiff>();
  const vacatedBySlotCohort = new Map<
    string,
    { courseId: string; courseShortTitle: string; nextSlotLabel: string }
  >();
  if (highlightDiff && lastSolveOutcome?.diffFromPrevious) {
    for (const ch of lastSolveOutcome.diffFromPrevious.changes) {
      const key = `${ch.courseId}_${ch.nextDay}_${ch.nextPeriod}`;
      changedCourseSlots.add(key);
      diffEntryBySlotCourse.set(key, ch);
      const reasonText = formatDiffReasonI18n(ch.reason, appState, activeLang);
      if (reasonText) {
        diffReasonBySlotCourse.set(key, reasonText);
      }
      if (ch.prevDay !== ch.nextDay || ch.prevPeriod !== ch.nextPeriod) {
        const movedCourse = courseMap.get(ch.courseId);
        if (movedCourse) {
          const cTitle = getCourseI18n(movedCourse, activeLang).shortTitle;
          const nextSlotLabel = formatSlotI18n(ch.nextDay, ch.nextPeriod, activeLang);
          for (const cohId of movedCourse.cohorts) {
            const vacKey = `${cohId}_${ch.prevDay}_${ch.prevPeriod}`;
            if (!vacatedBySlotCohort.has(vacKey)) {
              vacatedBySlotCohort.set(vacKey, {
                courseId: ch.courseId,
                courseShortTitle: cTitle,
                nextSlotLabel,
              });
            }
          }
        }
      }
    }
  }

  if (!cohortsGrid || !matrixWrap) return;

  if (activeViewMode === "cohorts_4") {
    cohortsGrid.hidden = false;
    matrixWrap.hidden = true;
    cohortsGrid.replaceChildren();

    // Render 4 independent Weekly Timetables (Y1, Y2, Y3, Y4) side by side in a 2x2 grid!
    for (const cohort of STUDENT_COHORTS) {
      const cohortI18n = COHORT_I18N[activeLang][cohort.id];
      const card = document.createElement("div");
      card.className = isScheduled
        ? "cohort-board-card"
        : "cohort-board-card is-unscheduled";
      card.dataset.cohortId = cohort.id;

      const header = document.createElement("div");
      header.className = "cohort-board-header";
      const titleSpan = document.createElement("span");
      titleSpan.textContent = pickTimetableLang(activeLang, {
        ja: `🎓 ${cohortI18n.label} 時間割`,
        en: `🎓 ${cohortI18n.label}`,
        zh: `🎓 ${cohortI18n.label} 课表`,
      });

      const cohortCourses = appState.courses.filter((c) => c.cohorts.includes(cohort.id));
      const plannedSessions = cohortCourses.reduce((acc, c) => acc + c.sessionsPerWeek, 0);
      const cohortSum = currentEvaluation?.cohortSummaries[cohort.id];
      const metaSpan = document.createElement("span");
      metaSpan.className = "cohort-board-meta";
      if (cohortSum) {
        metaSpan.textContent = formatUiTemplate(ui.cohortMetaFull, {
          students: cohort.studentCount,
          sessions: cohortSum.totalSessions,
          gaps: cohortSum.hollowGapsCount,
        });
      } else {
        metaSpan.textContent = formatUiTemplate(ui.cohortMetaUnscheduled, {
          students: cohort.studentCount,
          sessions: plannedSessions,
        });
      }

      header.append(titleSpan, metaSpan);
      card.appendChild(header);

      if (!isScheduled && cohortCourses.length > 0) {
        const queuedStrip = document.createElement("div");
        queuedStrip.className = "cohort-queued-strip";
        const labelSpan = document.createElement("span");
        labelSpan.className = "cohort-queued-label";
        labelSpan.textContent = formatUiTemplate(ui.queuedStripPrefix, {
          count: cohortCourses.length,
        });
        queuedStrip.appendChild(labelSpan);
        for (const qc of cohortCourses.slice(0, 5)) {
          const chip = document.createElement("span");
          chip.className = "queued-course-chip";
          chip.textContent = getCourseI18n(qc, activeLang).shortTitle;
          queuedStrip.appendChild(chip);
        }
        if (cohortCourses.length > 5) {
          const moreChip = document.createElement("span");
          moreChip.className = "queued-course-chip is-overflow";
          moreChip.textContent = `+${cohortCourses.length - 5}`;
          queuedStrip.appendChild(moreChip);
        }
        card.appendChild(queuedStrip);
      }

      const tbl = document.createElement("table");
      tbl.className = "mini-timetable";

      const thead = document.createElement("thead");
      const headTr = document.createElement("tr");
      const pTh = document.createElement("th");
      pTh.className = "mini-period-th";
      pTh.textContent = ui.periodColHeader;
      headTr.appendChild(pTh);
      for (const d of DAYS_OF_WEEK) {
        const dTh = document.createElement("th");
        dTh.textContent = DAY_HEADER_I18N[activeLang][d];
        headTr.appendChild(dTh);
      }
      thead.appendChild(headTr);
      tbl.appendChild(thead);

      const tbody = document.createElement("tbody");
      for (const period of PERIODS) {
        const tr = document.createElement("tr");
        const pCell = document.createElement("td");
        pCell.className = "mini-period-th";
        pCell.textContent = formatPeriodI18n(period, activeLang);
        tr.appendChild(pCell);

        for (const day of DAYS_OF_WEEK) {
          const td = document.createElement("td");
          td.className = "mini-slot-td";
          td.dataset.day = day;
          td.dataset.period = String(period);
          td.dataset.cohortId = cohort.id;

          td.addEventListener("dragover", (e) => {
            if (!activeDragPayload) return;
            e.preventDefault();
            if (e.dataTransfer) {
              e.dataTransfer.dropEffect = "move";
            }
            td.classList.add("is-drag-target");
          });

          td.addEventListener("dragleave", (e) => {
            if (!td.contains(e.relatedTarget as Node)) {
              td.classList.remove("is-drag-target");
            }
          });

          td.addEventListener("drop", (e) => {
            e.preventDefault();
            td.classList.remove("is-drag-target");
            if (!activeDragPayload) return;
            const payload = activeDragPayload;
            activeDragPayload = null;
            cleanupDragTargets();
            void applyDropMove(payload, day, period);
          });

          const slotSessions = (currentTimetable?.bySlot[`${day}_${period}`] ?? []).filter(
            (s) => {
              const c = courseMap.get(s.courseId);
              return c ? c.cohorts.includes(cohort.id) : false;
            }
          );

          if (slotSessions.length > 0) {
            const stack = document.createElement("div");
            stack.className =
              slotSessions.length > 1
                ? "slot-cards-stack is-multi-session"
                : "slot-cards-stack";

            for (const s of slotSessions) {
              const course = courseMap.get(s.courseId);
              if (!course) continue;
              const prof = profMap.get(course.professorId);
              const room = roomMap.get(s.roomId);
              const cI18n = getCourseI18n(course, activeLang);
              const pI18n = prof ? getProfessorI18n(prof, activeLang) : null;
              const rI18n = room ? getRoomI18n(room, activeLang) : null;
              const catMeta = CATEGORY_I18N[activeLang][course.category];

              const btn = document.createElement("button");
              btn.type = "button";
              btn.className = `course-session-card ${catMeta.colorClass}`;
              btn.dataset.courseId = course.id;
              btn.dataset.profId = course.professorId;
              btn.dataset.roomId = s.roomId;
              btn.dataset.sessionIndex = String(s.sessionIndex);
              btn.dataset.day = day;
              btn.dataset.period = String(period);
              btn.dataset.cohortId = cohort.id;
              btn.draggable = true;

              const baseTitle = pickTimetableLang(activeLang, {
                ja: `${cI18n.title} (\u30C9\u30E9\u30C3\u30B0\u3057\u3066移動 / \u30AF\u30EA\u30C3\u30AF\u3067設定)`,
                en: `${cI18n.title} (Drag to move / Click to configure)`,
                zh: `${cI18n.title} (拖拽以移动 / 点击以配置)`,
              });
              const diffReason = diffReasonBySlotCourse.get(`${course.id}_${day}_${period}`);
              btn.title = diffReason ? `${baseTitle}\n💡 [${diffReason}]` : baseTitle;

              btn.addEventListener("dragstart", (e) => {
                clearRevertFeedback();
                activeDragPayload = {
                  courseId: course.id,
                  sessionIndex: s.sessionIndex,
                  fromDay: day,
                  fromPeriod: period,
                  fromRoomId: s.roomId,
                  fromProfId: course.professorId,
                  sourceView: "cohorts_4",
                };
                btn.classList.add("is-dragging");
                highlightDragPreviewSlots(activeDragPayload);
                if (e.dataTransfer) {
                  e.dataTransfer.setData("text/plain", course.id);
                  e.dataTransfer.effectAllowed = "move";
                }
              });

              btn.addEventListener("dragend", () => {
                btn.classList.remove("is-dragging");
                cleanupDragTargets();
                isDraggingJustFinished = true;
                setTimeout(() => {
                  isDraggingJustFinished = false;
                }, 100);
              });

              const slotCourseKey = `${course.id}_${day}_${period}`;
              if (pinnedCourseSlots.has(slotCourseKey)) {
                btn.classList.add("cell-pinned-outline");
              }
              const diffEntry = diffEntryBySlotCourse.get(slotCourseKey);
              if (changedCourseSlots.has(slotCourseKey)) {
                btn.classList.add("cell-diff-changed");
                btn.classList.add(
                  diffEntry?.isUserPinned || diffEntry?.reason?.kind === "user_pin"
                    ? "is-user-move"
                    : "is-auto-cascade"
                );
              }

              const topRow = document.createElement("div");
              topRow.className = "card-top-row";
              const catSpan = document.createElement("span");
              const gripSpan = document.createElement("span");
              gripSpan.className = "card-drag-grip";
              gripSpan.setAttribute("aria-hidden", "true");
              gripSpan.textContent = "⋮⋮";
              catSpan.append(gripSpan, `${catMeta.shortLabel}·${course.id}`);
              const roomSpan = document.createElement("span");
              roomSpan.className = "card-room-pill";
              roomSpan.textContent = rI18n ? rI18n.shortName : s.roomId;
              topRow.append(catSpan, roomSpan);

              const titleRow = document.createElement("div");
              titleRow.className = "card-course-title";
              titleRow.textContent =
                course.sessionsPerWeek > 1
                  ? `${cI18n.shortTitle}(${s.sessionIndex + 1}/${course.sessionsPerWeek})`
                  : cI18n.shortTitle;

              const metaRow = document.createElement("div");
              metaRow.className = "card-meta-row";
              const profSpan = document.createElement("span");
              profSpan.textContent = `👨‍🏫${pI18n ? pI18n.shortName : course.professorId}`;
              const capSpan = document.createElement("span");
              capSpan.textContent = pickTimetableLang(activeLang, {
                ja: `${course.enrollment}名`,
                en: `${course.enrollment}p`,
                zh: `${course.enrollment}人`,
              });
              metaRow.append(profSpan, capSpan);

              btn.append(topRow, titleRow, metaRow);
              if (course.cohorts.length > 1) {
                const jointPill = document.createElement("div");
                jointPill.className = "card-joint-pill";
                const sep = activeLang === "ja" ? "\u30FB" : "/";
                const cohortList = course.cohorts
                  .map((cid) => COHORT_I18N[activeLang][cid].shortLabel)
                  .join(sep);
                jointPill.textContent = formatUiTemplate(ui.jointCohortTag, {
                  cohorts: cohortList,
                });
                btn.appendChild(jointPill);
              }
              if (diffEntry) {
                const movedBadge = document.createElement("div");
                movedBadge.className = "card-moved-badge";
                const prevRoom = roomMap.get(diffEntry.prevRoomId);
                const prevFromLabel =
                  diffEntry.prevDay === day && diffEntry.prevPeriod === period
                    ? prevRoom
                      ? getRoomI18n(prevRoom, activeLang).shortName
                      : diffEntry.prevRoomId
                    : formatSlotI18n(diffEntry.prevDay, diffEntry.prevPeriod, activeLang);
                movedBadge.textContent = `${ui.cardMovedFromPrefix}${prevFromLabel}`;
                btn.appendChild(movedBadge);
              }
              btn.addEventListener("click", () => {
                if (isDraggingJustFinished) return;
                openSlotInspectorDialog(day, period, s);
              });
              stack.appendChild(btn);
            }
            td.appendChild(stack);
          } else {
            const vacInfo = isScheduled
              ? vacatedBySlotCohort.get(`${cohort.id}_${day}_${period}`)
              : undefined;
            const emptyBtn = document.createElement("button");
            emptyBtn.type = "button";
            if (vacInfo) {
              emptyBtn.className = "mini-slot-empty mini-slot-vacated";
              emptyBtn.dataset.vacatedCourseId = vacInfo.courseId;
              const nameSpan = document.createElement("span");
              nameSpan.className = "vacated-course-name";
              nameSpan.textContent = vacInfo.courseShortTitle;
              const destSpan = document.createElement("span");
              destSpan.className = "vacated-dest-hint";
              destSpan.textContent = `${ui.slotVacatedPrefix}${vacInfo.nextSlotLabel}`;
              emptyBtn.append(nameSpan, destSpan);
              emptyBtn.title = `${vacInfo.courseShortTitle} (${ui.slotVacatedPrefix}${vacInfo.nextSlotLabel})`;
              emptyBtn.addEventListener("mouseenter", () => {
                focusCascadeCourseCards(vacInfo.courseId);
              });
              emptyBtn.addEventListener("mouseleave", () => {
                focusCascadeCourseCards(null);
              });
            } else {
              emptyBtn.className = isScheduled
                ? "mini-slot-empty"
                : "mini-slot-empty is-unscheduled";
              emptyBtn.textContent = ui.pinEmptySlotBtn;
              emptyBtn.title = pickTimetableLang(activeLang, {
                ja: `${cohortI18n.shortLabel}\u306E科目\u3092 ${formatSlotI18n(day, period, activeLang)} \u306B固定`,
                en: `Pin a ${cohortI18n.shortLabel} course to ${formatSlotI18n(day, period, activeLang)}`,
                zh: `将${cohortI18n.shortLabel}课程固定在 ${formatSlotI18n(day, period, activeLang)}`,
              });
            }
            emptyBtn.addEventListener("click", () => {
              if (isDraggingJustFinished) return;
              openSlotInspectorDialog(day, period, null);
            });
            td.appendChild(emptyBtn);
          }

          tr.appendChild(td);
        }
        tbody.appendChild(tr);
      }
      tbl.appendChild(tbody);
      card.appendChild(tbl);
      cohortsGrid.appendChild(card);
    }

    applyCrossHighlightClasses();
    return;
  }

  // ==================== VIEW 2 & 3: 25-SLOT FULL MATRIX (LIKE NURSE SHIFT MATRIX) ====================
  cohortsGrid.hidden = true;
  matrixWrap.hidden = false;

  const thead = $("matrix-25-thead");
  const tbody = $("matrix-25-tbody");
  const tfoot = $("matrix-25-tfoot");
  thead.replaceChildren();
  tbody.replaceChildren();
  tfoot.replaceChildren();

  const isProfMatrix = activeViewMode === "professors_matrix";

  // Build 2-row header: Row 1 = Days (Mon..Fri, colspan=5), Row 2 = Periods (1..5)
  const trDays = document.createElement("tr");
  const thCorner = document.createElement("th");
  thCorner.className = "sticky-nurse-col";
  thCorner.rowSpan = 2;
  thCorner.textContent = isProfMatrix ? ui.matrixProfCorner : ui.matrixRoomCorner;
  trDays.appendChild(thCorner);

  for (const d of DAYS_OF_WEEK) {
    const thDay = document.createElement("th");
    thDay.colSpan = 5;
    thDay.className = "matrix-day-group-th matrix-day-divider";
    thDay.textContent =
      activeLang === "en"
        ? DAY_FULL_I18N.en[d]
        : `${DAY_FULL_I18N[activeLang][d]} (${d})`;
    trDays.appendChild(thDay);
  }

  const thStat = document.createElement("th");
  thStat.rowSpan = 2;
  thStat.className = "stat-col";
  thStat.textContent = isProfMatrix ? ui.matrixProfStatCol : ui.matrixRoomStatCol;
  trDays.appendChild(thStat);
  thead.appendChild(trDays);

  const trPeriods = document.createElement("tr");
  for (const d of DAYS_OF_WEEK) {
    void d;
    for (const p of PERIODS) {
      const thP = document.createElement("th");
      if (p === 5) thP.className = "matrix-day-divider";
      thP.textContent = formatPeriodI18n(p, activeLang);
      trPeriods.appendChild(thP);
    }
  }
  thead.appendChild(trPeriods);

  if (isProfMatrix) {
    // Rows = 10 Professors
    for (const prof of appState.professors) {
      const pI18n = getProfessorI18n(prof, activeLang);
      const tr = document.createElement("tr");
      const tdName = document.createElement("td");
      tdName.className = "sticky-nurse-col";

      const topDiv = document.createElement("div");
      topDiv.className = "nurse-cell-top";
      const nameSpan = document.createElement("span");
      nameSpan.className = "nurse-name-label";
      nameSpan.textContent = `${prof.id} ${pI18n.name}`;
      const roleSpan = document.createElement("span");
      roleSpan.className = `role-pill ${prof.employment === "adjunct" ? "role-newcomer" : "role-mid"}`;
      roleSpan.textContent = pI18n.title;
      topDiv.append(nameSpan, roleSpan);
      tdName.appendChild(topDiv);
      tr.appendChild(tdName);

      const profCourseIds = new Set(
        appState.courses.filter((c) => c.professorId === prof.id).map((c) => c.id)
      );

      for (const d of DAYS_OF_WEEK) {
        for (const p of PERIODS) {
          const td = document.createElement("td");
          td.className = `matrix-slot-cell ${p === 5 ? "matrix-day-divider" : ""}`;
          td.dataset.day = d;
          td.dataset.period = String(p);
          td.dataset.profId = prof.id;

          const assigned = (currentTimetable?.bySlot[`${d}_${p}`] ?? []).find((s) =>
            profCourseIds.has(s.courseId)
          );

          const enforceDays =
            prof.employment === "adjunct"
              ? appState.config.enforceAdjunctDayRestrictions
              : appState.config.enforceProfessorAvailability;
          const enforceSlots = appState.config.enforceProfessorAvailability;

          const isUnavailDay = Boolean(enforceDays && prof.unavailableDays.includes(d));
          const unavailSlot = enforceSlots
            ? prof.unavailableSlots.find((u) => u.day === d && u.period === p)
            : undefined;
          const customForbidRule = appState.customRules.find(
            (r) =>
              r.enabled &&
              r.isHard !== false &&
              r.kind === "forbid_slot" &&
              r.professorId === prof.id &&
              (!r.days || r.days.includes(d)) &&
              (!r.periods || r.periods.includes(p))
          );
          const isSlotBlocked = Boolean(isUnavailDay || unavailSlot || customForbidRule);

          td.addEventListener("dragover", (e) => {
            if (!activeDragPayload) return;
            if (activeDragPayload.fromProfId !== prof.id || isSlotBlocked) {
              if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
              td.classList.add("is-drag-invalid");
              return;
            }
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
            td.classList.add("is-drag-target");
          });

          td.addEventListener("dragleave", (e) => {
            if (!td.contains(e.relatedTarget as Node)) {
              td.classList.remove("is-drag-target", "is-drag-invalid");
            }
          });

          td.addEventListener("drop", (e) => {
            e.preventDefault();
            td.classList.remove("is-drag-target", "is-drag-invalid");
            if (!activeDragPayload) return;
            if (activeDragPayload.fromProfId !== prof.id || isSlotBlocked) return;
            const payload = activeDragPayload;
            activeDragPayload = null;
            cleanupDragTargets();
            void applyDropMove(payload, d, p);
          });

          if (assigned) {
            const c = courseMap.get(assigned.courseId)!;
            const r = roomMap.get(assigned.roomId);
            const cI18n = getCourseI18n(c, activeLang);
            const rI18n = r ? getRoomI18n(r, activeLang) : null;
            const catMeta = CATEGORY_I18N[activeLang][c.category];
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = `matrix-course-btn ${catMeta.colorClass}`;
            btn.dataset.courseId = c.id;
            btn.dataset.profId = prof.id;
            btn.dataset.roomId = assigned.roomId;
            btn.dataset.sessionIndex = String(assigned.sessionIndex);
            btn.dataset.day = d;
            btn.dataset.period = String(p);
            btn.draggable = true;

            if (pinnedCourseSlots.has(`${c.id}_${d}_${p}`)) {
              btn.classList.add("cell-pinned-outline");
            }
            if (changedCourseSlots.has(`${c.id}_${d}_${p}`)) {
              btn.classList.add("cell-diff-changed");
            }

            const codeSpan = document.createElement("span");
            codeSpan.className = "matrix-course-code";
            codeSpan.textContent = cI18n.shortTitle;
            const subSpan = document.createElement("span");
            subSpan.className = "matrix-course-sub";
            subSpan.textContent = `${c.cohorts.join("/")}[${rI18n?.shortName ?? assigned.roomId}]`;
            btn.append(codeSpan, subSpan);
            const baseTitle = `${formatSlotI18n(d, p, activeLang)}: ${cI18n.title} (${c.cohorts.join("/")} · ${rI18n?.name ?? ""}) ${pickTimetableLang(activeLang, { ja: "(\u30C9\u30E9\u30C3\u30B0\u3057\u3066移動 / \u30AF\u30EA\u30C3\u30AF\u3067設定)", en: "(Drag to move / Click to configure)", zh: "(拖拽以移动 / 点击以配置)" })}`;
            const diffReason = diffReasonBySlotCourse.get(`${c.id}_${d}_${p}`);
            btn.title = diffReason ? `${baseTitle}\n💡 [${diffReason}]` : baseTitle;

            btn.addEventListener("dragstart", (e) => {
              clearRevertFeedback();
              activeDragPayload = {
                courseId: c.id,
                sessionIndex: assigned.sessionIndex,
                fromDay: d,
                fromPeriod: p,
                fromRoomId: assigned.roomId,
                fromProfId: prof.id,
                sourceView: "professors_matrix",
              };
              btn.classList.add("is-dragging");
              highlightDragPreviewSlots(activeDragPayload);
              if (e.dataTransfer) {
                e.dataTransfer.setData("text/plain", c.id);
                e.dataTransfer.effectAllowed = "move";
              }
            });

            btn.addEventListener("dragend", () => {
              btn.classList.remove("is-dragging");
              cleanupDragTargets();
              isDraggingJustFinished = true;
              setTimeout(() => {
                isDraggingJustFinished = false;
              }, 100);
            });

            btn.addEventListener("click", () => {
              if (isDraggingJustFinished) return;
              openSlotInspectorDialog(d, p, assigned);
            });
            td.appendChild(btn);
          } else if (isUnavailDay || unavailSlot || customForbidRule) {
            td.classList.add("matrix-slot-unavail");
            td.textContent = isUnavailDay ? ui.matrixUnavailDay : ui.matrixUnavailSlot;
            td.title = isUnavailDay
              ? pickTimetableLang(activeLang, {
                  ja: `${pI18n.name}: ${DAY_FULL_I18N.ja[d]}\u306F出講不可`,
                  en: `${pI18n.name}: Unavailable on ${DAY_FULL_I18N.en[d]}`,
                  zh: `${pI18n.name}: ${DAY_FULL_I18N.zh[d]}不可出勤`,
                })
              : unavailSlot
                ? `${pI18n.name}: ${formatSlotReasonI18n(unavailSlot.reason, activeLang)}`
                : formatCustomRuleI18n(customForbidRule!, appState, activeLang);
          }

          tr.appendChild(td);
        }
      }

      const tdStat = document.createElement("td");
      tdStat.className = "stat-col";
      const sum = currentEvaluation?.professorSummaries[prof.id];
      tdStat.textContent = sum
        ? pickTimetableLang(activeLang, {
            ja: `${sum.assignedSessions}\u30B3\u30DE (連${sum.maxConsecutiveCount})`,
            en: `${sum.assignedSessions}/wk (Max ${sum.maxConsecutiveCount})`,
            zh: `${sum.assignedSessions}节 (连${sum.maxConsecutiveCount})`,
          })
        : "--";
      tr.appendChild(tdStat);
      tbody.appendChild(tr);
    }
  } else {
    // Rows = 7 Rooms
    for (const room of appState.rooms) {
      const rI18n = getRoomI18n(room, activeLang);
      const tr = document.createElement("tr");
      const tdName = document.createElement("td");
      tdName.className = "sticky-nurse-col";

      const topDiv = document.createElement("div");
      topDiv.className = "nurse-cell-top";
      const nameSpan = document.createElement("span");
      nameSpan.className = "nurse-name-label";
      nameSpan.textContent = rI18n.name;
      const capSpan = document.createElement("span");
      capSpan.className = "role-pill role-leader";
      capSpan.textContent = pickTimetableLang(activeLang, {
        ja: `定員${room.capacity}`,
        en: `Cap ${room.capacity}`,
        zh: `容量${room.capacity}`,
      });
      topDiv.append(nameSpan, capSpan);
      tdName.appendChild(topDiv);
      tr.appendChild(tdName);

      for (const d of DAYS_OF_WEEK) {
        for (const p of PERIODS) {
          const td = document.createElement("td");
          td.className = `matrix-slot-cell ${p === 5 ? "matrix-day-divider" : ""}`;
          td.dataset.day = d;
          td.dataset.period = String(p);
          td.dataset.roomId = room.id;

          const assigned = currentTimetable?.bySlotAndRoom[`${d}_${p}_${room.id}`];
          const isClosed = appState.customRules.some(
            (r) =>
              r.enabled &&
              r.kind === "room_closure" &&
              r.roomId === room.id &&
              (!r.days || r.days.includes(d)) &&
              (!r.periods || r.periods.includes(p))
          );

          td.addEventListener("dragover", (e) => {
            if (!activeDragPayload) return;
            if (isClosed) {
              if (e.dataTransfer) e.dataTransfer.dropEffect = "none";
              td.classList.add("is-drag-invalid");
              return;
            }
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
            td.classList.add("is-drag-target");
          });

          td.addEventListener("dragleave", (e) => {
            if (!td.contains(e.relatedTarget as Node)) {
              td.classList.remove("is-drag-target", "is-drag-invalid");
            }
          });

          td.addEventListener("drop", (e) => {
            e.preventDefault();
            td.classList.remove("is-drag-target", "is-drag-invalid");
            if (!activeDragPayload) return;
            if (isClosed) return;
            const payload = activeDragPayload;
            activeDragPayload = null;
            cleanupDragTargets();
            void applyDropMove(payload, d, p, room.id);
          });

          if (assigned) {
            const c = courseMap.get(assigned.courseId)!;
            const prof = profMap.get(c.professorId);
            const cI18n = getCourseI18n(c, activeLang);
            const pI18n = prof ? getProfessorI18n(prof, activeLang) : null;
            const catMeta = CATEGORY_I18N[activeLang][c.category];
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = `matrix-course-btn ${catMeta.colorClass}`;
            btn.dataset.courseId = c.id;
            btn.dataset.profId = c.professorId;
            btn.dataset.roomId = room.id;
            btn.dataset.sessionIndex = String(assigned.sessionIndex);
            btn.dataset.day = d;
            btn.dataset.period = String(p);
            btn.draggable = true;

            if (pinnedCourseSlots.has(`${c.id}_${d}_${p}`)) {
              btn.classList.add("cell-pinned-outline");
            }
            if (changedCourseSlots.has(`${c.id}_${d}_${p}`)) {
              btn.classList.add("cell-diff-changed");
            }

            const codeSpan = document.createElement("span");
            codeSpan.className = "matrix-course-code";
            codeSpan.textContent = cI18n.shortTitle;
            const subSpan = document.createElement("span");
            subSpan.className = "matrix-course-sub";
            subSpan.textContent = `${c.cohorts.join("/")}·${pI18n?.shortName ?? ""} (${c.enrollment})`;
            btn.append(codeSpan, subSpan);
            const baseTitle = `${formatSlotI18n(d, p, activeLang)} [${rI18n.name}]: ${cI18n.title} (${c.enrollment}/${room.capacity}) ${pickTimetableLang(activeLang, { ja: "(\u30C9\u30E9\u30C3\u30B0\u3057\u3066移動 / \u30AF\u30EA\u30C3\u30AF\u3067設定)", en: "(Drag to move / Click to configure)", zh: "(拖拽以移动 / 点击以配置)" })}`;
            const diffReason = diffReasonBySlotCourse.get(`${c.id}_${d}_${p}`);
            btn.title = diffReason ? `${baseTitle}\n💡 [${diffReason}]` : baseTitle;

            btn.addEventListener("dragstart", (e) => {
              clearRevertFeedback();
              activeDragPayload = {
                courseId: c.id,
                sessionIndex: assigned.sessionIndex,
                fromDay: d,
                fromPeriod: p,
                fromRoomId: room.id,
                fromProfId: c.professorId,
                sourceView: "rooms_matrix",
              };
              btn.classList.add("is-dragging");
              highlightDragPreviewSlots(activeDragPayload);
              if (e.dataTransfer) {
                e.dataTransfer.setData("text/plain", c.id);
                e.dataTransfer.effectAllowed = "move";
              }
            });

            btn.addEventListener("dragend", () => {
              btn.classList.remove("is-dragging");
              cleanupDragTargets();
              isDraggingJustFinished = true;
              setTimeout(() => {
                isDraggingJustFinished = false;
              }, 100);
            });

            btn.addEventListener("click", () => {
              if (isDraggingJustFinished) return;
              openSlotInspectorDialog(d, p, assigned);
            });
            td.appendChild(btn);
          } else if (isClosed) {
            td.classList.add("matrix-slot-unavail");
            td.textContent = ui.matrixClosedSlot;
          }

          tr.appendChild(td);
        }
      }

      const tdStat = document.createElement("td");
      tdStat.className = "stat-col";
      const used =
        currentTimetable?.sessions.filter((s) => s.roomId === room.id).length ?? 0;
      const pct = currentEvaluation?.roomUtilizationPct[room.id] ?? 0;
      tdStat.textContent = `${used}/25 (${pct}%)`;
      tr.appendChild(tdStat);
      tbody.appendChild(tr);
    }
  }

  // Footer row: Active simultaneous courses per slot (out of 7 rooms)
  const footTr = document.createElement("tr");
  const footLabel = document.createElement("td");
  footLabel.className = "sticky-nurse-col";
  footLabel.textContent = ui.matrixFooterLabel;
  footTr.appendChild(footLabel);

  for (const d of DAYS_OF_WEEK) {
    for (const p of PERIODS) {
      const td = document.createElement("td");
      if (p === 5) td.className = "matrix-day-divider";
      const cnt = (currentTimetable?.bySlot[`${d}_${p}`] ?? []).length;
      td.textContent = `${cnt}`;
      footTr.appendChild(td);
    }
  }
  const footTotal = document.createElement("td");
  footTotal.className = "stat-col";
  const totalSessions = currentTimetable?.sessions.length ?? 0;
  footTotal.textContent = pickTimetableLang(activeLang, {
    ja: `計${totalSessions}\u30B3\u30DE`,
    en: `Total ${totalSessions}`,
    zh: `共${totalSessions}节`,
  });
  footTr.appendChild(footTotal);
  tfoot.appendChild(footTr);

  applyCrossHighlightClasses();
}

function shouldAutoSolveOnUpdate(): boolean {
  if (!currentTimetable) return false;
  const autoChk = document.getElementById("chk-auto-solve-on-chat") as HTMLInputElement | null;
  return autoChk ? autoChk.checked : true;
}

function renderCustomRulesAndSettings(): void {
  const ui = UI_TEXT_I18N[activeLang];

  const listEl = $("custom-rules-list");
  listEl.replaceChildren();

  const activeCount = appState.customRules.filter((r) => r.enabled).length;
  const badge = $("badge-custom-rules");
  badge.textContent = String(activeCount);
  badge.hidden = activeCount === 0;

  if (appState.customRules.length === 0) {
    const empty = document.createElement("div");
    empty.className = "constraint-card-desc";
    empty.textContent = ui.customRulesEmpty;
    listEl.appendChild(empty);
  } else {
    for (const rule of appState.customRules) {
      const row = document.createElement("div");
      row.className = "custom-rule-item";

      const left = document.createElement("label");
      left.style.display = "flex";
      left.style.alignItems = "center";
      left.style.gap = "8px";
      left.style.cursor = "pointer";
      left.style.flex = "1";

      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = rule.enabled;
      chk.addEventListener("change", () => {
        rule.enabled = chk.checked;
        if (currentTimetable && shouldAutoSolveOnUpdate()) {
          void triggerSolve();
        }
      });

      const badgeSpan = document.createElement("span");
      badgeSpan.className = "constraint-tag";
      badgeSpan.textContent = rule.isHard !== false ? ui.tagHardRule : ui.tagSoftRule;

      const descSpan = document.createElement("span");
      descSpan.textContent = formatCustomRuleI18n(rule, appState, activeLang);

      left.append(chk, badgeSpan, descSpan);

      const right = document.createElement("div");
      right.style.display = "flex";
      right.style.gap = "6px";

      const toggleHardBtn = document.createElement("button");
      toggleHardBtn.type = "button";
      toggleHardBtn.className = "btn-xs-outline";
      toggleHardBtn.textContent =
        rule.isHard !== false ? ui.btnSwitchToSoft : ui.btnSwitchToHard;
      toggleHardBtn.addEventListener("click", () => {
        rule.isHard = rule.isHard === false;
        renderCustomRulesAndSettings();
        if (currentTimetable && shouldAutoSolveOnUpdate()) {
          void triggerSolve();
        }
      });

      const delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "btn-xs-outline";
      delBtn.textContent = ui.btnDeleteRule;
      delBtn.addEventListener("click", () => {
        appState.customRules = appState.customRules.filter((r) => r.id !== rule.id);
        renderCustomRulesAndSettings();
        if (currentTimetable && shouldAutoSolveOnUpdate()) {
          void triggerSolve();
        }
      });

      right.append(toggleHardBtn, delBtn);
      row.append(left, right);
      listEl.appendChild(row);
    }
  }

  // Sync config inputs
  const c = appState.config;
  $<HTMLInputElement>("cfg-enforceRoomCapacity").checked = c.enforceRoomCapacity;
  $<HTMLInputElement>("cfg-enforceRoomEquipment").checked = c.enforceRoomEquipment;
  $<HTMLInputElement>("cfg-enforceCohortNoOverlap").checked = c.enforceCohortNoOverlap;
  $<HTMLInputElement>("cfg-forbidSameCourseSameDay").checked = c.forbidSameCourseSameDay;
  $<HTMLInputElement>("cfg-enforceAdjunctDayRestrictions").checked =
    c.enforceAdjunctDayRestrictions;
  $<HTMLInputElement>("cfg-enforceProfessorAvailability").checked = c.enforceProfessorAvailability;
  $<HTMLInputElement>("cfg-enforceMaxConsecutivePeriods").checked = c.enforceMaxConsecutivePeriods;
  $<HTMLInputElement>("cfg-maxProfessorConsecutivePeriods").value = String(
    c.maxProfessorConsecutivePeriods
  );
  $<HTMLInputElement>("cfg-maxProfessorSessionsPerDay").value = String(
    c.maxProfessorSessionsPerDay
  );
  $<HTMLInputElement>("cfg-maxCohortCompulsoryPerDay").value = String(
    c.maxCohortCompulsoryPerDay
  );
  $<HTMLInputElement>("cfg-weightCohortIdleGaps").value = String(c.weightCohortIdleGaps);
  $<HTMLInputElement>("chk-preserve-timetable").checked = c.preserveCurrentTimetable;
}

function renderCatalogTables(): void {
  const ui = UI_TEXT_I18N[activeLang];
  const isBlank = appState.courses.length === 0;

  const mgmtCard = $("cat-mgmt-card");
  const tablesContainer = $("cat-tables-container");
  const clearBlankBtn = $("btn-cat-clear-blank");
  const genBtn = $<HTMLButtonElement>("btn-cat-generate-sample");

  if (mgmtCard) mgmtCard.hidden = false;
  if (tablesContainer) tablesContainer.hidden = false;

  if (genBtn) {
    if (isBlank) {
      genBtn.className = "btn-solve-primary";
      genBtn.textContent = ui.btnCatGenerate;
      genBtn.title = pickTimetableLang(activeLang, {
        ja: "情報科学科\u30E2\u30C7\u30EB（10教員\u30FB7教室\u30FB30科目\u30FB計36\u30B3\u30DE）\u306E\u30B5\u30F3\u30D7\u30EB\u30C7\u30FC\u30BF\u3092読\u307F込\u307F\u307E\u3059",
        en: "Load sample CS department benchmark data (10 faculty, 7 rooms, 30 courses / 36 slots)",
        zh: "载入计算机系示例数据（10位教师\u30FB7间教室\u30FB30门课\u30FB计36节）",
      });
    } else {
      genBtn.className = "btn-toolbar-outline";
      genBtn.textContent = pickTimetableLang(activeLang, {
        ja: "🎲 \u30B5\u30F3\u30D7\u30EB再生成",
        en: "🎲 Regenerate Sample",
        zh: "🎲 重新生成示例",
      });
      genBtn.title = pickTimetableLang(activeLang, {
        ja: "教員10名\u30FB教室7室\u30FB30科目\u306E\u30B5\u30F3\u30D7\u30EB\u30C7\u30FC\u30BF\u3092再生成\u3057\u307E\u3059",
        en: "Regenerate benchmark sample data (10 faculty, 7 rooms, 30 courses)",
        zh: "重新生成示例数据（10位教师\u30FB7间教室\u30FB30门课）",
      });
    }
  }

  if (clearBlankBtn) {
    clearBlankBtn.hidden = isBlank;
  }

  // Update table headers
  const profHeadRow = $("cat-prof-thead-row");
  profHeadRow.replaceChildren();
  for (const h of ui.catProfHeaders) {
    const th = document.createElement("th");
    th.textContent = h;
    profHeadRow.appendChild(th);
  }

  const roomHeadRow = $("cat-room-thead-row");
  roomHeadRow.replaceChildren();
  for (const h of ui.catRoomHeaders) {
    const th = document.createElement("th");
    th.textContent = h;
    roomHeadRow.appendChild(th);
  }

  const courseHeadRow = $("cat-course-thead-row");
  courseHeadRow.replaceChildren();
  for (const h of ui.catCourseHeaders) {
    const th = document.createElement("th");
    th.textContent = h;
    courseHeadRow.appendChild(th);
  }

  // Titles with counts or (未登録)
  setText(
    "cat-prof-title",
    pickTimetableLang(activeLang, {
      ja: `👨‍🏫 教員一覧 ＆ 出講条件\u30FB割当\u30B3\u30DE集計 (${isBlank ? "0名" : `${appState.professors.length}名`})`,
      en: `👨‍🏫 Faculty Roster, Availability & Assigned Load (${isBlank ? "0 Faculty" : `${appState.professors.length} Faculty`})`,
      zh: `👨‍🏫 教师名录、出勤条件与排课统计 (${isBlank ? "0名" : `${appState.professors.length}名`})`,
    })
  );
  setText(
    "cat-room-title",
    pickTimetableLang(activeLang, {
      ja: `🏫 講義室\u30FB演習室一覧 ＆ 設備\u30FB稼働率 (${isBlank ? "0室" : `${appState.rooms.length}室`})`,
      en: `🏫 Classrooms & Computer Labs (${isBlank ? "0 Rooms" : `${appState.rooms.length} Rooms`})`,
      zh: `🏫 讲义教室与实验机房名录 (${isBlank ? "0间" : `${appState.rooms.length}间`})`,
    })
  );
  setText(
    "cat-course-title",
    pickTimetableLang(activeLang, {
      ja: `📖 開講科目\u30FB\u30AB\u30EA\u30AD\u30E5\u30E9\u30E0一覧 (${isBlank ? "0科目" : `${appState.courses.length}科目`})`,
      en: `📖 Course Offerings & Curriculum (${isBlank ? "0 Courses" : `${appState.courses.length} Courses`})`,
      zh: `📖 开课科目与培养计划 (${isBlank ? "0门" : `${appState.courses.length}门`})`,
    })
  );

  const profTbody = $("catalog-prof-tbody");
  profTbody.replaceChildren();
  const roomTbody = $("catalog-room-tbody");
  roomTbody.replaceChildren();
  const courseTbody = $("catalog-course-tbody");
  courseTbody.replaceChildren();

  if (isBlank) {
    const pTr = document.createElement("tr");
    pTr.className = "cat-table-empty-row";
    const pTd = document.createElement("td");
    pTd.colSpan = ui.catProfHeaders.length;
    pTd.className = "cat-table-empty-cell";
    pTd.textContent = pickTimetableLang(activeLang, {
      ja: "教員\u30C7\u30FC\u30BF\u304C登録\u3055\u308C\u3066\u3044\u307E\u305B\u3093。上\u306E「🎲 \u30B5\u30F3\u30D7\u30EB\u30C7\u30FC\u30BF\u3092読\u307F込\u3080」\u307E\u305F\u306F「📂 CSV\u30A4\u30F3\u30DD\u30FC\u30C8」\u3067登録\u3057\u3066\u304F\u3060\u3055\u3044。",
      en: 'No faculty data registered. Click "🎲 Load Sample Data" or "📂 Import CSV" above to register.',
      zh: "未录入教师数据。请点击上方的“🎲 载入示例数据”或“📂 CSV导入”进行录入。",
    });
    pTr.appendChild(pTd);
    profTbody.appendChild(pTr);

    const rTr = document.createElement("tr");
    rTr.className = "cat-table-empty-row";
    const rTd = document.createElement("td");
    rTd.colSpan = ui.catRoomHeaders.length;
    rTd.className = "cat-table-empty-cell";
    rTd.textContent = pickTimetableLang(activeLang, {
      ja: "講義室\u30FB演習室\u30C7\u30FC\u30BF\u304C登録\u3055\u308C\u3066\u3044\u307E\u305B\u3093。",
      en: "No classroom or computer lab data registered.",
      zh: "未录入讲义教室与实验机房数据。",
    });
    rTr.appendChild(rTd);
    roomTbody.appendChild(rTr);

    const cTr = document.createElement("tr");
    cTr.className = "cat-table-empty-row";
    const cTd = document.createElement("td");
    cTd.colSpan = ui.catCourseHeaders.length;
    cTd.className = "cat-table-empty-cell";
    cTd.textContent = pickTimetableLang(activeLang, {
      ja: "開講科目\u30C7\u30FC\u30BF\u304C登録\u3055\u308C\u3066\u3044\u307E\u305B\u3093。",
      en: "No course or curriculum data registered.",
      zh: "未录入开课科目与培养计划数据。",
    });
    cTr.appendChild(cTd);
    courseTbody.appendChild(cTr);
    return;
  }

  // 1. Professors
  for (const p of appState.professors) {
    const pI18n = getProfessorI18n(p, activeLang);
    const tr = document.createElement("tr");
    const tdId = document.createElement("td");
    tdId.textContent = p.id;

    const tdName = document.createElement("td");
    const nameStrong = document.createElement("strong");
    nameStrong.textContent = pI18n.name;
    tdName.appendChild(nameStrong);

    const tdTitle = document.createElement("td");
    const pill = document.createElement("span");
    pill.className = `role-pill ${p.employment === "adjunct" ? "role-newcomer" : "role-mid"}`;
    pill.textContent = pI18n.title;
    tdTitle.appendChild(pill);

    const tdSpec = document.createElement("td");
    tdSpec.textContent = pI18n.specialty;

    const tdUnavail = document.createElement("td");
    const unavailParts: string[] = [];
    if (p.unavailableDays.length > 0) {
      const avail = DAYS_OF_WEEK.filter((d) => !p.unavailableDays.includes(d))
        .map((d) => DAY_SHORT_I18N[activeLang][d])
        .join(activeLang === "en" ? "/" : "\u30FB");
      unavailParts.push(
        pickTimetableLang(activeLang, {
          ja: `出講曜日: ${avail}曜\u306E\u307F`,
          en: `Available: ${avail} only`,
          zh: `可出勤日: 仅${avail}`,
        })
      );
    }
    for (const s of p.unavailableSlots) {
      const reason = formatSlotReasonI18n(s.reason, activeLang);
      unavailParts.push(
        `${formatSlotI18n(s.day, s.period, activeLang)} NG${reason ? ` (${reason})` : ""}`
      );
    }
    tdUnavail.textContent =
      unavailParts.length > 0
        ? unavailParts.join(" / ")
        : pickTimetableLang(activeLang, {
            ja: "全日可",
            en: "All Days Available",
            zh: "全周可排",
          });

    const tdPref = document.createElement("td");
    const prefParts: string[] = [
      pickTimetableLang(activeLang, {
        ja: `1日最大${p.maxSessionsPerDay}\u30B3\u30DE`,
        en: `Max ${p.maxSessionsPerDay}/day`,
        zh: `单日最多${p.maxSessionsPerDay}节`,
      }),
    ];
    if (p.avoidPeriod1) {
      prefParts.push(
        pickTimetableLang(activeLang, {
          ja: "1限回避希望",
          en: "Avoid P1",
          zh: "回避第1节",
        })
      );
    }
    if (p.avoidPeriod5) {
      prefParts.push(
        pickTimetableLang(activeLang, {
          ja: "5限回避希望",
          en: "Avoid P5",
          zh: "回避第5节",
        })
      );
    }
    tdPref.textContent = prefParts.join(" · ");

    const tdStat = document.createElement("td");
    const sum = currentEvaluation?.professorSummaries[p.id];
    if (sum) {
      tdStat.textContent = pickTimetableLang(activeLang, {
        ja: `週${sum.assignedSessions}\u30B3\u30DE (出講${sum.activeDaysCount}日 / 最大連続:${sum.maxConsecutiveCount}\u30B3\u30DE)`,
        en: `${sum.assignedSessions}/wk (${sum.activeDaysCount} days / Max consec: ${sum.maxConsecutiveCount})`,
        zh: `周${sum.assignedSessions}节 (出勤${sum.activeDaysCount}天 / 最大连堂:${sum.maxConsecutiveCount}节)`,
      });
    } else {
      tdStat.textContent = "--";
    }

    tr.append(tdId, tdName, tdTitle, tdSpec, tdUnavail, tdPref, tdStat);
    profTbody.appendChild(tr);
  }

  // 2. Rooms
  for (const r of appState.rooms) {
    const rI18n = getRoomI18n(r, activeLang);
    const tr = document.createElement("tr");
    const tdId = document.createElement("td");
    tdId.textContent = r.id;

    const tdName = document.createElement("td");
    const strong = document.createElement("strong");
    strong.textContent = rI18n.name;
    tdName.appendChild(strong);

    const tdType = document.createElement("td");
    tdType.textContent = `${ROOM_TYPE_I18N[activeLang][r.roomType]} (${rI18n.building})`;

    const tdCap = document.createElement("td");
    tdCap.textContent = pickTimetableLang(activeLang, {
      ja: `${r.capacity}名`,
      en: `${r.capacity}`,
      zh: `${r.capacity}人`,
    });

    const tdEquip = document.createElement("td");
    tdEquip.textContent = r.equipment
      .map((e) => EQUIPMENT_I18N[activeLang][e])
      .join(activeLang === "en" ? ", " : "\u30FB");

    const tdUtil = document.createElement("td");
    const usedCount =
      currentTimetable?.sessions.filter((s) => s.roomId === r.id).length ?? 0;
    const pct = currentEvaluation?.roomUtilizationPct[r.id] ?? 0;
    tdUtil.textContent = pickTimetableLang(activeLang, {
      ja: `${usedCount} / 25\u30B3\u30DE (${pct}%)`,
      en: `${usedCount} / 25 slots (${pct}%)`,
      zh: `${usedCount} / 25节 (${pct}%)`,
    });

    tr.append(tdId, tdName, tdType, tdCap, tdEquip, tdUtil);
    roomTbody.appendChild(tr);
  }

  // 3. Courses
  const profMap = new Map(appState.professors.map((p) => [p.id, p]));
  const roomMap = new Map(appState.rooms.map((r) => [r.id, r]));

  for (const c of appState.courses) {
    const cI18n = getCourseI18n(c, activeLang);
    const tr = document.createElement("tr");
    const tdId = document.createElement("td");
    tdId.textContent = c.id;

    const tdTitle = document.createElement("td");
    const strong = document.createElement("strong");
    strong.textContent = cI18n.title;
    tdTitle.appendChild(strong);

    const tdCat = document.createElement("td");
    const catMeta = CATEGORY_I18N[activeLang][c.category];
    const badge = document.createElement("span");
    badge.className = `shift-badge ${catMeta.colorClass}`;
    const cohortShort = c.cohorts.map((cid) => COHORT_I18N[activeLang][cid].shortLabel).join("/");
    badge.textContent = `${cohortShort} · ${catMeta.shortLabel}`;
    tdCat.appendChild(badge);

    const tdProf = document.createElement("td");
    const prof = profMap.get(c.professorId);
    const pI18n = prof ? getProfessorI18n(prof, activeLang) : null;
    tdProf.textContent = pI18n ? `${pI18n.name} (${pI18n.title})` : c.professorId;

    const tdEnr = document.createElement("td");
    tdEnr.textContent = pickTimetableLang(activeLang, {
      ja: `${c.enrollment}名 / 週${c.sessionsPerWeek}\u30B3\u30DE`,
      en: `${c.enrollment} students / ${c.sessionsPerWeek}x wk`,
      zh: `${c.enrollment}人 / 周${c.sessionsPerWeek}节`,
    });

    const tdReq = document.createElement("td");
    const reqs = c.requiredEquipment.map((e) => EQUIPMENT_I18N[activeLang][e]);
    if (c.requiredRoomType) {
      reqs.unshift(
        pickTimetableLang(activeLang, {
          ja: `${ROOM_TYPE_I18N.ja[c.requiredRoomType]}必須`,
          en: `${ROOM_TYPE_I18N.en[c.requiredRoomType]} Req.`,
          zh: `需${ROOM_TYPE_I18N.zh[c.requiredRoomType]}`,
        })
      );
    }
    tdReq.textContent = reqs.join(activeLang === "en" ? ", " : "\u30FB");

    const tdAssigned = document.createElement("td");
    const assigned = currentTimetable?.byCourse[c.id] ?? [];
    if (assigned.length > 0) {
      tdAssigned.textContent = assigned
        .map((s) => {
          const rm = roomMap.get(s.roomId);
          const rmShort = rm ? getRoomI18n(rm, activeLang).shortName : s.roomId;
          return `${formatSlotI18n(s.day, s.period, activeLang)} [${rmShort}]`;
        })
        .join(" / ");
    } else {
      tdAssigned.textContent = pickTimetableLang(activeLang, {
        ja: "未割当",
        en: "Unassigned",
        zh: "未分配",
      });
    }

    tr.append(tdId, tdTitle, tdCat, tdProf, tdEnr, tdReq, tdAssigned);
    courseTbody.appendChild(tr);
  }
}

export function updateDeveloperModelInspector(): void {
  const codeBox = document.getElementById("washi-code-preview");
  const lpBox = document.getElementById("washi-lp-preview");
  const statsBadge = document.getElementById("lp-stats-badge");
  if (!codeBox || !lpBox || !statsBadge) return;

  if (appState.courses.length === 0) {
    codeBox.textContent = pickTimetableLang(activeLang, {
      ja: "// 基礎\u30C7\u30FC\u30BF\u304C未登録（白紙）\u306E\u305F\u3081、WaSHI数理\u30E2\u30C7\u30EB\u306F\u307E\u3060構築\u3055\u308C\u3066\u3044\u307E\u305B\u3093。\n// 「✨ \u30B5\u30F3\u30D7\u30EB生成」\u307E\u305F\u306F「📂 CSV読込」\u3067\u30C7\u30FC\u30BF\u3092登録\u3059\u308B\u3068、\u3053\u3053\u306B自動生成\u30B3\u30FC\u30C9\u304C表示\u3055\u308C\u307E\u3059。",
      en: "// Timetable data is blank. WaSHI mathematical model is not built yet.\n// Generate sample data or import CSV to inspect the TypeScript model code.",
      zh: "// 基础数据为空，WaSHI数学模型尚未构建。\n// 请点击“生成示例”或“导入CSV”后查看自动生成的代码。",
    });
    lpBox.textContent = pickTimetableLang(activeLang, {
      ja: "\\ CPLEX LP preview is empty (no courses loaded)",
      en: "\\ CPLEX LP preview is empty (no courses loaded)",
      zh: "\\ CPLEX LP preview is empty (no courses loaded)",
    });
    statsBadge.textContent = "0 vars / 0 constraints";
    return;
  }

  try {
    const { model } = buildTimetableWashiModel(appState, {
      referenceTimetable: appState.config.preserveCurrentTimetable ? currentTimetable : null,
    });
    const lpFull = model.toLpString();
    const lpLines = lpFull.split("\n");
    const lpPreview =
      lpLines.length > 140
        ? lpLines.slice(0, 120).join("\n") +
          `\n... (${lpLines.length - 140} lines omitted) ...\n` +
          lpLines.slice(-20).join("\n")
        : lpFull;

    const numVars = model.variables.size;
    const numConstrs = model.constraints.size;
    statsBadge.textContent = `${numVars} vars / ${numConstrs} constraints`;
    lpBox.textContent = lpPreview;
    codeBox.textContent = generateTimetableWashiCodePreview(appState);
  } catch (err) {
    console.warn("Failed to generate model inspector preview:", err);
  }
}

function updateStatusAndConflictsUI(outcome: WashiTimetableSolveOutcome): void {
  const ui = UI_TEXT_I18N[activeLang];
  const badge = $("kpi-status-badge");
  const summaryText = $("kpi-summary-text");
  const solveTimeEl = $("kpi-solve-time");
  const conflictAlert = $("conflict-alert");
  const conflictList = $("conflict-list");

  solveTimeEl.textContent = `${outcome.solveTimeMs} ms`;
  $("lp-stats-badge").textContent =
    `${outcome.numVariables} vars / ${outcome.numConstraints} constraints`;
  $("washi-code-preview").textContent = outcome.modelCodePreview;
  $("washi-lp-preview").textContent = outcome.lpPreview;

  badge.className = "status-pill";
  if (outcome.status === "Optimal" || outcome.status === "Feasible") {
    badge.classList.add("status-optimal");
    badge.textContent = outcome.status === "Optimal" ? ui.statusOptimal : ui.statusFeasible;
    const ev = outcome.evaluation;
    const diff = outcome.diffFromPrevious;
    const diffStr =
      diff && diff.totalSessions > 0 && diff.changedSessionsCount > 0
        ? formatUiTemplate(ui.statusDiffSuffix, { count: diff.changedSessionsCount })
        : "";
    const nCourses = appState.courses.length;
    const nSess = outcome.timetable?.sessions.length ?? 0;
    const gaps = ev?.softPenaltyCount ?? 0;
    summaryText.textContent = formatUiTemplate(ui.statusSummarySolved, {
      courses: nCourses,
      sessions: nSess,
      vars: outcome.numVariables,
      constrs: outcome.numConstraints,
      gaps,
      diff: diffStr,
    });
    conflictAlert.hidden = true;
  } else if (outcome.status === "Infeasible") {
    badge.classList.add("status-infeasible");
    badge.textContent = ui.statusInfeasible;
    summaryText.textContent = pickTimetableLang(activeLang, {
      ja: `制約衝突: ${outcome.conflicts.length}件`,
      en: `Conflicts: ${outcome.conflicts.length}`,
      zh: `约束冲突: ${outcome.conflicts.length}项`,
    });
    conflictAlert.hidden = false;
    conflictList.replaceChildren();
    if (outcome.conflicts.length === 0 && outcome.errorMessage) {
      const li = document.createElement("li");
      li.textContent = outcome.errorMessage;
      conflictList.appendChild(li);
    }
    for (const c of outcome.conflicts) {
      const loc = formatConstraintMetaI18n(c, appState, activeLang);
      const li = document.createElement("li");
      const strong = document.createElement("strong");
      strong.textContent = loc.label;
      li.appendChild(strong);
      if (loc.suggestion) {
        const hint = document.createElement("span");
        hint.style.marginLeft = "6px";
        hint.style.opacity = "0.85";
        hint.textContent = `💡 ${loc.suggestion}`;
        li.appendChild(hint);
      }
      conflictList.appendChild(li);
    }
  } else {
    badge.classList.add("status-infeasible");
    badge.textContent = ui.statusError;
    summaryText.textContent =
      outcome.errorMessage ??
      pickTimetableLang(activeLang, {
        ja: "\u30BD\u30EB\u30D0\u30FC実行中\u306B\u30A8\u30E9\u30FC\u304C発生\u3057\u307E\u3057\u305F",
        en: "An error occurred while running the solver",
        zh: "求解器执行过程中发生错误",
      });
  }
}

function updateStatusBlankUI(): void {
  const badge = $("kpi-status-badge");
  const summaryText = $("kpi-summary-text");
  const solveTimeEl = $("kpi-solve-time");
  const conflictAlert = $("conflict-alert");
  conflictAlert.hidden = true;

  if (appState.courses.length === 0) {
    badge.className = "status-pill status-idle";
    badge.textContent = pickTimetableLang(activeLang, {
      ja: "未登録",
      en: "Blank",
      zh: "未录入",
    });
    summaryText.textContent = pickTimetableLang(activeLang, {
      ja: "基礎\u30C7\u30FC\u30BF（教員\u30FB教室\u30FB科目）\u3092登録\u3059\u308B\u3068時間割\u3092自動編成\u3067\u304D\u307E\u3059",
      en: "Register master data (faculty, rooms, courses) to auto-schedule timetables",
      zh: "录入基础数据（教师、教室、课程）后即可自动排课",
    });
  } else {
    badge.className = "status-pill status-active";
    badge.textContent = pickTimetableLang(activeLang, {
      ja: "未編成",
      en: "Unscheduled",
      zh: "未编排",
    });
    summaryText.textContent = pickTimetableLang(activeLang, {
      ja: `${appState.professors.length}教員 · ${appState.rooms.length}教室 · ${appState.courses.length}科目`,
      en: `${appState.professors.length} faculty · ${appState.rooms.length} rooms · ${appState.courses.length} courses`,
      zh: `${appState.professors.length}位教师 · ${appState.rooms.length}间教室 · ${appState.courses.length}门课`,
    });
  }
  solveTimeEl.textContent = "-- ms";
}

export function updateToolbarButtonsState(): void {
  if (typeof document === "undefined") return;
  const hasCoursesAndRooms = appState.courses.length > 0 && appState.rooms.length > 0;
  const hasAnyData = appState.courses.length > 0 || appState.professors.length > 0 || appState.rooms.length > 0;
  const isScheduled = !!currentTimetable;
  const workspace = document.getElementById("ai-timetable-workspace");
  if (workspace) {
    workspace.dataset.scheduled = isScheduled ? "true" : "false";
    workspace.dataset.hasCourses = appState.courses.length > 0 ? "true" : "false";
  }

  const btnSolve = document.getElementById("btn-solve-washi") as HTMLButtonElement | null;
  const btnHeroSolve = document.getElementById("btn-hero-solve") as HTMLButtonElement | null;
  const btnCheck = document.getElementById("btn-check-current") as HTMLButtonElement | null;
  const btnExport = document.getElementById("btn-export-csvs") as HTMLButtonElement | null;
  const btnClear = document.getElementById("btn-clear-blank") as HTMLButtonElement | null;
  const btnReset = document.getElementById("btn-reset-clean") as HTMLButtonElement | null;

  const ui = UI_TEXT_I18N[activeLang];
  const heroEyebrowEl = document.getElementById("hero-eyebrow");
  if (heroEyebrowEl) {
    const totalSessions = appState.courses.reduce((acc, c) => acc + c.sessionsPerWeek, 0);
    heroEyebrowEl.textContent = formatUiTemplate(ui.heroEyebrow, {
      sessions: totalSessions,
      profs: appState.professors.length,
      rooms: appState.rooms.length,
      courses: appState.courses.length,
    });
  }

  if (btnHeroSolve) {
    btnHeroSolve.disabled = isSolving || !hasCoursesAndRooms;
    btnHeroSolve.textContent = isSolving ? ui.statusSolving : ui.heroPrimaryBtn;
  }

  if (btnSolve) {
    btnSolve.disabled = isSolving || !hasCoursesAndRooms;
    btnSolve.textContent = isScheduled ? ui.btnSolveReoptimize : ui.btnSolveWashi;
    btnSolve.title = !hasCoursesAndRooms
      ? pickTimetableLang(activeLang, {
          ja: "\u30c7\u30fc\u30bf\u3092\u8aad\u307f\u8fbc\u3080\u3068\u6642\u9593\u5272\u306e\u6700\u9069\u5316\u3092\u5b9f\u884c\u3067\u304d\u307e\u3059",
          en: "Load data before solving",
          zh: "载入数据后可执行优化",
        })
      : isScheduled
      ? pickTimetableLang(activeLang, {
          ja: "\u73fe\u5728\u306e\u5236\u7d04\u3068\u6761\u4ef6\u3067\u6642\u9593\u5272\u3092\u518d\u6700\u9069\u5316\u3057\u307e\u3059",
          en: "Re-optimize timetable with current constraints",
          zh: "按当前约束条件重新优化课表",
        })
      : pickTimetableLang(activeLang, {
          ja: "\u767b\u9332\u3055\u308c\u305f\u30c7\u30fc\u30bf\u3068\u5236\u7d04\u3067\u6642\u9593\u5272\u3092\u81ea\u52d5\u7de8\u6210\u3057\u307e\u3059",
          en: "Auto-schedule timetable with registered data",
          zh: "按已录入数据与规则自动排课",
        });
  }

  if (btnCheck) {
    btnCheck.disabled = isSolving || !hasCoursesAndRooms;
    btnCheck.title = !hasCoursesAndRooms
      ? pickTimetableLang(activeLang, {
          ja: "\u30c7\u30fc\u30bf\u3092\u8aad\u307f\u8fbc\u3080\u3068\u5236\u7d04\u6761\u4ef6\u306e\u77db\u76fe\u30c1\u30a7\u30c3\u30af\u3092\u5b9f\u884c\u3067\u304d\u307e\u3059",
          en: "Load data before checking constraints",
          zh: "载入数据后可检查约束冲突",
        })
      : UI_TEXT_I18N[activeLang].btnCheckCurrentTitle;
  }

  if (btnExport) {
    btnExport.disabled = !hasAnyData;
  }

  if (btnClear) {
    btnClear.disabled = !hasAnyData && !isScheduled;
  }

  if (btnReset) {
    btnReset.disabled = !hasCoursesAndRooms;
  }

  const tutStep1 = document.getElementById("btn-tut-step1") as HTMLButtonElement | null;
  const tutStep2 = document.getElementById("btn-tut-step2") as HTMLButtonElement | null;
  const tutStep3 = document.getElementById("btn-tut-step3") as HTMLButtonElement | null;
  const tutStep4 = document.getElementById("btn-tut-step4") as HTMLButtonElement | null;
  if (tutStep1) tutStep1.disabled = false;
  if (tutStep2) tutStep2.disabled = false;
  if (tutStep3) tutStep3.disabled = false;
  if (tutStep4) tutStep4.disabled = false;
}

function renderPromptCatalogDialog(lang: TimetableLang): void {
  const container = document.getElementById("prompt-catalog-categories-container");
  if (!container) return;
  const ui = UI_TEXT_I18N[lang];
  setText("prompt-catalog-dialog-title", ui.promptCatalogTitle);
  setText("prompt-catalog-intro", ui.promptCatalogIntro);
  setText("btn-close-prompt-catalog-bottom", ui.promptCatalogCloseBtn);

  const html = ui.promptCatalogCategories
    .map(
      (cat) => `
    <div class="prompt-category-group">
      <div class="prompt-category-title">${escapeHtml(cat.title)}</div>
      <div class="prompt-catalog-grid">
        ${cat.items
          .map(
            (item) => `
          <button type="button" class="prompt-catalog-item" data-prompt="${escapeHtml(item.prompt)}">
            <span class="prompt-catalog-text">${escapeHtml(item.label)}</span>
            <span class="prompt-catalog-desc">${escapeHtml(item.desc)}</span>
          </button>`
          )
          .join("")}
      </div>
    </div>`
    )
    .join("");

  container.innerHTML = html;

  container.querySelectorAll<HTMLButtonElement>(".prompt-catalog-item").forEach((btn) => {
    btn.addEventListener("click", () => {
      const p = btn.dataset.prompt;
      if (p) {
        $<HTMLTextAreaElement>("chat-input").value = p;
        $<HTMLDialogElement>("prompt-catalog-dialog").close();
        $<HTMLTextAreaElement>("chat-input").focus();
      }
    });
  });
}

function renderAll(): void {
  renderTimetableBoard();
  renderCustomRulesAndSettings();
  renderCatalogTables();
  populateSelectOptions();
  syncTrajectoryUI();
  if (!currentTimetable) {
    updateStatusBlankUI();
  }
  updateToolbarButtonsState();
  updateDeveloperModelInspector();
}

function wireEmptyStateButtons(): void {
  document.getElementById("btn-empty-generate")?.addEventListener("click", () => handleGenerateSample(false));
  document.getElementById("btn-empty-csv")?.addEventListener("click", openCsvDialog);
  document.getElementById("btn-empty-samples")?.addEventListener("click", handleDownloadAllSamples);
  document.getElementById("btn-empty-solve")?.addEventListener("click", () => void triggerSolve());
  document.getElementById("btn-empty-view-catalog")?.addEventListener("click", () => {
    $<HTMLButtonElement>("tab-btn-catalog").click();
  });
  document.getElementById("btn-empty-view-constraints")?.addEventListener("click", () => {
    $<HTMLButtonElement>("tab-btn-constraints").click();
  });
  document.getElementById("btn-empty-clear")?.addEventListener("click", () => handleClearToBlank());
}

export function handleGenerateSample(autoSwitchToCatalog = false): void {
  appState = generateTimetableState();
  currentTimetable = null;
  currentEvaluation = null;
  lastSolveOutcome = null;
  if (typeof document !== "undefined") {
    clearWorkspaceActionBanner();
    renderAll();
    if (autoSwitchToCatalog) {
      $<HTMLButtonElement>("tab-btn-catalog").click();
    }
    showWorkspaceNotice(
      formatUiTemplate(UI_TEXT_I18N[activeLang].noticeSampleLoaded, {
        profs: appState.professors.length,
        rooms: appState.rooms.length,
        courses: appState.courses.length,
      }),
      { variant: "info" }
    );
  }
}

export function handleClearToBlank(skipConfirm: boolean | unknown = false): boolean {
  const confirmFn =
    typeof confirm === "function"
      ? confirm
      : typeof window !== "undefined" && typeof (window as any).confirm === "function"
        ? (window as any).confirm
        : null;
  const confirmed =
    skipConfirm === true ||
    (confirmFn
      ? Boolean(
          confirmFn(
            pickTimetableLang(activeLang, {
              ja: "時間割\u30FB教員\u30FB教室\u30FB科目\u306E\u30C7\u30FC\u30BF\u3092\u3059\u3079\u3066\u30AF\u30EA\u30A2\u3057\u3066、白紙状態\u306B戻\u3057\u307E\u3059\u304B？",
              en: "Are you sure you want to clear all timetable data, professors, rooms, and courses to start fresh?",
              zh: "确定要清空全部课表、教师、教室和课程数据，恢复为空白吗？",
            })
          )
        )
      : false);
  if (!confirmed) return false;
  appState = createBlankTimetableState();
  currentTimetable = null;
  currentEvaluation = null;
  lastSolveOutcome = null;
  if (typeof document !== "undefined") {
    clearWorkspaceActionBanner();
    renderAll();
    showWorkspaceNotice(
      UI_TEXT_I18N[activeLang].noticeClearedBlank,
      { variant: "info" }
    );
  }
  return true;
}

function handleExportAllCsvs(): void {
  if (appState.courses.length === 0 && appState.professors.length === 0 && appState.rooms.length === 0) {
    alert(
      pickTimetableLang(activeLang, {
        ja: "\u30A8\u30AF\u30B9\u30DD\u30FC\u30C8\u3059\u308B\u30C7\u30FC\u30BF\u304C\u3042\u308A\u307E\u305B\u3093（白紙状態\u3067\u3059）。",
        en: "No data to export (currently blank).",
        zh: "暂无可导出的数据（当前为空）。",
      })
    );
    return;
  }
  downloadTextFile("professors.csv", exportProfessorsCsv(appState.professors));
  downloadTextFile("rooms.csv", exportRoomsCsv(appState.rooms));
  downloadTextFile("courses.csv", exportCoursesCsv(appState.courses));
}

function handleDownloadAllSamples(): void {
  downloadTextFile("professors_sample.csv", getSampleProfessorsCsv());
  downloadTextFile("rooms_sample.csv", getSampleRoomsCsv());
  downloadTextFile("courses_sample.csv", getSampleCoursesCsv());
}

function openCsvDialog(): void {
  pendingCsvProfs = null;
  pendingCsvRooms = null;
  pendingCsvCourses = null;
  $<HTMLInputElement>("file-input-profs").value = "";
  $<HTMLInputElement>("file-input-rooms").value = "";
  $<HTMLInputElement>("file-input-courses").value = "";
  setText("file-status-profs", "未選択");
  $("file-status-profs").className = "csv-file-status";
  setText("file-status-rooms", "未選択");
  $("file-status-rooms").className = "csv-file-status";
  setText("file-status-courses", "未選択");
  $("file-status-courses").className = "csv-file-status";
  $("csv-import-feedback").hidden = true;
  $<HTMLButtonElement>("btn-execute-csv-import").disabled = true;
  $<HTMLDialogElement>("csv-import-dialog").showModal();
}

function checkImportReadiness(): void {
  const ready = Boolean(pendingCsvProfs && pendingCsvRooms && pendingCsvCourses);
  const feedbackEl = $("csv-import-feedback");
  if (!ready) {
    $<HTMLButtonElement>("btn-execute-csv-import").disabled = true;
    feedbackEl.hidden = true;
    return;
  }

  const crossErrors = validateTimetableDataset(
    pendingCsvProfs!,
    pendingCsvRooms!,
    pendingCsvCourses!
  );
  if (crossErrors.length > 0) {
    feedbackEl.hidden = false;
    feedbackEl.className = "csv-feedback-box is-error";
    feedbackEl.textContent = `❌ 参照整合性\u30A8\u30E9\u30FC:\n` + crossErrors.join("\n");
    $<HTMLButtonElement>("btn-execute-csv-import").disabled = true;
    return;
  }

  $<HTMLButtonElement>("btn-execute-csv-import").disabled = false;
  feedbackEl.hidden = false;
  feedbackEl.className = "csv-feedback-box is-success";
  feedbackEl.textContent = pickTimetableLang(activeLang, {
    ja: `準備完了: 教員 ${pendingCsvProfs!.length}名、教室 ${pendingCsvRooms!.length}室、科目 ${pendingCsvCourses!.length}科目\u3092\u30A4\u30F3\u30DD\u30FC\u30C8可能\u3067\u3059。`,
    en: `Ready: Can import ${pendingCsvProfs!.length} profs, ${pendingCsvRooms!.length} rooms, and ${pendingCsvCourses!.length} courses.`,
    zh: `就绪: 可导入 ${pendingCsvProfs!.length}位教师、${pendingCsvRooms!.length}间教室、${pendingCsvCourses!.length}门课程。`,
  });
}

function executeCsvImport(): void {
  if (!pendingCsvProfs || !pendingCsvRooms || !pendingCsvCourses) return;
  const crossErrors = validateTimetableDataset(
    pendingCsvProfs,
    pendingCsvRooms,
    pendingCsvCourses
  );
  if (crossErrors.length > 0) {
    alert(crossErrors.join("\n"));
    return;
  }
  appState = {
    ...createBlankTimetableState(),
    professors: pendingCsvProfs,
    rooms: pendingCsvRooms,
    courses: pendingCsvCourses,
    customRules: [],
  };
  currentTimetable = null;
  currentEvaluation = null;
  lastSolveOutcome = null;
  $<HTMLDialogElement>("csv-import-dialog").close();
  clearWorkspaceActionBanner();
  renderAll();
  $<HTMLButtonElement>("tab-btn-catalog").click();
  showWorkspaceNotice(
    formatUiTemplate(UI_TEXT_I18N[activeLang].noticeCsvImported, {
      profs: appState.professors.length,
      rooms: appState.rooms.length,
      courses: appState.courses.length,
    }),
    { variant: "success" }
  );
}

function readValidatedConfigNumber(
  id: string,
  min: number,
  max: number,
  requireInteger: boolean
): number | null {
  const raw = $<HTMLInputElement>(id).value.trim();
  if (raw === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n) || (requireInteger && !Number.isInteger(n)) || n < min || n > max) {
    return null;
  }
  return n;
}

export function readConfigFromForm(): boolean {
  if (typeof document === "undefined") return false;
  const el = document.getElementById("cfg-enforceRoomCapacity");
  if (!el) return false;
  const c = appState.config;

  const maxConsec = readValidatedConfigNumber("cfg-maxProfessorConsecutivePeriods", 1, 5, true);
  const maxDaily = readValidatedConfigNumber("cfg-maxProfessorSessionsPerDay", 1, 5, true);
  const maxCohort = readValidatedConfigNumber("cfg-maxCohortCompulsoryPerDay", 1, 5, true);
  const weightGap = readValidatedConfigNumber("cfg-weightCohortIdleGaps", 0, 100, false);

  if (maxConsec === null || maxDaily === null || maxCohort === null || weightGap === null) {
    $<HTMLInputElement>("cfg-maxProfessorConsecutivePeriods").value = String(
      c.maxProfessorConsecutivePeriods
    );
    $<HTMLInputElement>("cfg-maxProfessorSessionsPerDay").value = String(
      c.maxProfessorSessionsPerDay
    );
    $<HTMLInputElement>("cfg-maxCohortCompulsoryPerDay").value = String(
      c.maxCohortCompulsoryPerDay
    );
    $<HTMLInputElement>("cfg-weightCohortIdleGaps").value = String(c.weightCohortIdleGaps);
    showWorkspaceNotice(UI_TEXT_I18N[activeLang].noticeInvalidConfigInput, {
      variant: "error",
    });
    return false;
  }

  c.enforceRoomCapacity = $<HTMLInputElement>("cfg-enforceRoomCapacity").checked;
  c.enforceRoomEquipment = $<HTMLInputElement>("cfg-enforceRoomEquipment").checked;
  c.enforceCohortNoOverlap = $<HTMLInputElement>("cfg-enforceCohortNoOverlap").checked;
  c.forbidSameCourseSameDay = $<HTMLInputElement>("cfg-forbidSameCourseSameDay").checked;
  c.enforceAdjunctDayRestrictions = $<HTMLInputElement>(
    "cfg-enforceAdjunctDayRestrictions"
  ).checked;
  c.enforceProfessorAvailability = $<HTMLInputElement>(
    "cfg-enforceProfessorAvailability"
  ).checked;
  c.enforceMaxConsecutivePeriods = $<HTMLInputElement>(
    "cfg-enforceMaxConsecutivePeriods"
  ).checked;
  c.maxProfessorConsecutivePeriods = maxConsec;
  c.maxProfessorSessionsPerDay = maxDaily;
  c.maxCohortCompulsoryPerDay = maxCohort;
  c.weightCohortIdleGaps = weightGap;
  return true;
}

export async function triggerSolve(
  solveOptions?: { movedSession?: MovedSessionHint }
): Promise<WashiTimetableSolveOutcome | null> {
  if (appState.courses.length === 0 || appState.rooms.length === 0) {
    if (typeof alert === "function") {
      alert(
        pickTimetableLang(activeLang, {
          ja: "科目\u307E\u305F\u306F教室\u304C登録\u3055\u308C\u3066\u3044\u307E\u305B\u3093。CSV\u3092読\u307F込\u3080\u304B、「\u30B5\u30F3\u30D7\u30EB生成」\u3067\u30C7\u30FC\u30BF\u3092作成\u3057\u3066\u304F\u3060\u3055\u3044。",
          en: "No courses or rooms registered. Please import CSVs or generate sample data first.",
          zh: "未注册课程或教室。请先导入CSV或生成示例数据。",
        })
      );
    }
    return null;
  }

  if (isSolving) {
    pendingSolveRequested = true;
    pendingSolveOptions = solveOptions;
    return new Promise<WashiTimetableSolveOutcome | null>((resolve, reject) => {
      pendingSolveWaiters.push({ resolve, reject });
    });
  }
  isSolving = true;
  pendingSolveRequested = false;
  pendingSolveOptions = undefined;
  clearWorkspaceActionBanner();

  const abortCtrl = new AbortController();
  activeSolveAbortController = abortCtrl;

  const badge = $("kpi-status-badge");
  badge.className = "status-pill status-solving";
  badge.textContent = UI_TEXT_I18N[activeLang].statusSolving;
  $("btn-abort-solve").hidden = false;
  updateToolbarButtonsState();

  let outcome: WashiTimetableSolveOutcome | null = null;
  const wasUnscheduled = !currentTimetable;
  try {
    outcome = await solveTimetableWithWashi(appState, {
      signal: abortCtrl.signal,
      useWorker: isBrowserWebWorkerAvailable(),
      referenceTimetable: currentTimetable,
      movedSession: solveOptions?.movedSession,
    });
    lastSolveOutcome = outcome;
    if (outcome.timetable) {
      currentTimetable = outcome.timetable;
      currentEvaluation = outcome.evaluation;
      if (wasUnscheduled) {
        $<HTMLButtonElement>("tab-btn-timetable").click();
        showWorkspaceNotice(
          formatUiTemplate(UI_TEXT_I18N[activeLang].noticeFirstScheduledTitle, {
            sessions: outcome.timetable.sessions.length,
            vars: outcome.numVariables,
            constrs: outcome.numConstraints,
          }),
          {
            variant: "success",
            detailLines: [UI_TEXT_I18N[activeLang].noticeFirstScheduledDetail],
            autoHideMs: 7500,
          }
        );
      }
    }
    updateStatusAndConflictsUI(outcome);
    renderTimetableBoard();
    renderCustomRulesAndSettings();
    renderCatalogTables();
    syncTrajectoryUI();
  } finally {
    isSolving = false;
    activeSolveAbortController = null;
    $("btn-abort-solve").hidden = true;
    updateToolbarButtonsState();
    if (pendingSolveRequested) {
      pendingSolveRequested = false;
      const queuedOptions = pendingSolveOptions;
      pendingSolveOptions = undefined;
      const waiters = pendingSolveWaiters.splice(0);
      void triggerSolve(queuedOptions).then(
        (queuedRes) => {
          for (const waiter of waiters) waiter.resolve(queuedRes);
        },
        (err) => {
          for (const waiter of waiters) waiter.reject(err);
        }
      );
    }
  }
  return outcome;
}

export async function applyDropMove(
  payload: TimetableDragPayload,
  toDay: TimetableDay,
  toPeriod: TimetablePeriod,
  toRoomId?: string
): Promise<void> {
  if (
    payload.fromDay === toDay &&
    payload.fromPeriod === toPeriod &&
    (!toRoomId || toRoomId === payload.fromRoomId)
  ) {
    return;
  }

  const course = appState.courses.find((c) => c.id === payload.courseId);
  if (!course) return;

  // Snapshot previous rules and outcome for clean rollback if target placement is infeasible
  const previousRules: CustomTimetableRule[] = appState.customRules.map((r) => ({
    ...r,
    days: r.days ? [...r.days] : undefined,
    periods: r.periods ? [...r.periods] : undefined,
  }));
  const previousOutcome = lastSolveOutcome;

  // Unpin previous rules matching the source slot or course
  const updatedRules: CustomTimetableRule[] = [];
  let unpinnedCount = 0;

  for (const r of appState.customRules) {
    if (r.kind !== "pin_slot" || r.courseId !== course.id) {
      updatedRules.push(r);
      continue;
    }

    if (course.sessionsPerWeek === 1) {
      // For single-session courses, unpin all prior slot pin rules for this course
      unpinnedCount++;
      continue;
    }

    // For multi-session courses, check if this rule covers the source slot
    const matchesSource =
      r.days?.includes(payload.fromDay) && r.periods?.includes(payload.fromPeriod);

    if (!matchesSource) {
      updatedRules.push(r);
      continue;
    }

    // Matches source slot: handle composite rules (multiple days or periods)
    const remainingDays = (r.days ?? []).filter((d) => d !== payload.fromDay);
    const remainingPeriods = (r.periods ?? []).filter((p) => p !== payload.fromPeriod);

    if ((r.days?.length ?? 0) > 1 && (r.periods?.length ?? 0) === 1) {
      // Multiple days with 1 period: keep pin on the other days
      unpinnedCount++;
      const p = r.periods![0];
      updatedRules.push({
        ...r,
        days: remainingDays,
        description: pickTimetableLang(activeLang, {
          ja: `「${course.title}(${course.id})」\u3092 ${remainingDays.map((d) => formatSlotI18n(d, p, "ja")).join("\u30FB")} \u306B固定`,
          en: `Pin "${course.title}(${course.id})" to ${remainingDays.map((d) => formatSlotI18n(d, p, "en")).join(", ")}`,
          zh: `将《${course.title}(${course.id})》固定在 ${remainingDays.map((d) => formatSlotI18n(d, p, "zh")).join("、")}`,
        }),
      });
    } else if ((r.periods?.length ?? 0) > 1 && (r.days?.length ?? 0) === 1) {
      // Multiple periods with 1 day: keep pin on the other periods
      unpinnedCount++;
      const d = r.days![0];
      updatedRules.push({
        ...r,
        periods: remainingPeriods,
        description: pickTimetableLang(activeLang, {
          ja: `「${course.title}(${course.id})」\u3092 ${remainingPeriods.map((p) => formatSlotI18n(d, p, "ja")).join("\u30FB")} \u306B固定`,
          en: `Pin "${course.title}(${course.id})" to ${remainingPeriods.map((p) => formatSlotI18n(d, p, "en")).join(", ")}`,
          zh: `将《${course.title}(${course.id})》固定在 ${remainingPeriods.map((p) => formatSlotI18n(d, p, "zh")).join("、")}`,
        }),
      });
    } else {
      // Single slot pin rule: completely unpin it
      unpinnedCount++;
    }
  }

  // Also remove any existing pin for this course at the exact target slot to prevent duplicates
  appState.customRules = updatedRules.filter(
    (r) =>
      !(
        r.kind === "pin_slot" &&
        r.courseId === course.id &&
        r.days?.length === 1 &&
        r.days[0] === toDay &&
        r.periods?.length === 1 &&
        r.periods[0] === toPeriod
      )
  );

  const targetRoom = toRoomId ? appState.rooms.find((r) => r.id === toRoomId) : undefined;
  const courseI18n = getCourseI18n(course, activeLang);
  const slotText = formatSlotI18n(toDay, toPeriod, activeLang);
  const roomText = targetRoom ? ` (${targetRoom.name})` : "";

  const desc = pickTimetableLang(activeLang, {
    ja: `「${course.title}(${course.id})」\u3092 ${slotText}${roomText} \u306B固定 (\u30C9\u30E9\u30C3\u30B0移動)`,
    en: `Pin "${course.title}(${course.id})" to ${slotText}${roomText} (Drag & Drop)`,
    zh: `将《${course.title}(${course.id})》固定在 ${slotText}${roomText} (拖拽移动)`,
  });

  const newRule: CustomTimetableRule = {
    id: `pin_${course.id}_${toDay}_P${toPeriod}_${Date.now()}`,
    kind: "pin_slot",
    enabled: true,
    isHard: true,
    courseId: course.id,
    days: [toDay],
    periods: [toPeriod],
    roomId: targetRoom?.id,
    description: desc,
  };
  appState.customRules.push(newRule);

  const unpinNotice =
    unpinnedCount > 0
      ? pickTimetableLang(activeLang, {
          ja: ` (移動元解除)`,
          en: ` (source unpinned)`,
          zh: ` (已解除原位置固定)`,
        })
      : "";

  const outcome = await triggerSolve({
    movedSession: {
      courseId: course.id,
      fromDay: payload.fromDay,
      fromPeriod: payload.fromPeriod,
      fromRoomId: payload.fromRoomId,
      toDay,
      toPeriod,
      toRoomId: targetRoom?.id,
    },
  });

  if (!outcome || outcome.status === "Infeasible" || !outcome.timetable) {
    // Target slot violated constraints: rollback customRules to previous state
    // so that added pin rule is removed and prior pin state is fully restored
    appState.customRules = previousRules;
    lastSolveOutcome = previousOutcome;
    if (previousOutcome) {
      updateStatusAndConflictsUI(previousOutcome);
    }
    renderTimetableBoard();
    renderCustomRulesAndSettings();
    renderCatalogTables();

    const ui = UI_TEXT_I18N[activeLang];
    const allConflicts = outcome?.conflicts ?? [];
    const opposingConflicts = allConflicts.filter((c) => c.relatedRuleId !== newRule.id);
    const chosenConflicts = opposingConflicts.length > 0 ? opposingConflicts : allConflicts;
    const reasonSet = new Set<string>();
    for (const c of chosenConflicts) {
      const label = formatConstraintMetaI18n(c, appState, activeLang).label.trim();
      if (label) reasonSet.add(label);
    }
    const rawReasons = Array.from(reasonSet).slice(0, 3);
    const detailLines =
      rawReasons.length === 1
        ? [`${ui.noticeReasonPrefix}${rawReasons[0]}`]
        : rawReasons.length > 1
          ? rawReasons
          : [
              outcome?.errorMessage?.trim()
                ? `${ui.noticeReasonPrefix}${outcome.errorMessage.trim()}`
                : `${ui.noticeReasonPrefix}${ui.noticeMoveRevertFallback}`,
            ];

    const revertTitle = formatUiTemplate(ui.noticeMoveReverted, {
      title: courseI18n.title,
      slot: slotText,
      room: roomText,
    });
    showWorkspaceNotice(revertTitle, {
      variant: "error",
      emphasizeRevert: true,
      showBanner: true,
      detailLines,
      autoHideMs: 8500,
    });
    flashRevertFeedback(course, payload.fromDay, payload.fromPeriod, toDay, toPeriod, toRoomId);
  } else if (outcome.diffFromPrevious && outcome.diffFromPrevious.changes.length > 0) {
    const ui = UI_TEXT_I18N[activeLang];
    const diff = outcome.diffFromPrevious;
    const cascadedChanges = diff.changes.filter(
      (ch) => !(ch.courseId === course.id && ch.nextDay === toDay && ch.nextPeriod === toPeriod)
    );
    if (cascadedChanges.length > 0) {
      const userMovedChange = diff.changes.find(
        (ch) => ch.courseId === course.id && ch.nextDay === toDay && ch.nextPeriod === toPeriod
      );
      const userPrevStr = formatSlotI18n(
        userMovedChange?.prevDay ?? payload.fromDay,
        userMovedChange?.prevPeriod ?? payload.fromPeriod,
        activeLang
      );
      const userNextStr = formatSlotI18n(toDay, toPeriod, activeLang);
      const cascadeSteps = [
        {
          courseId: course.id,
          stepLabel: ui.cascadeStepUser,
          courseLabel: courseI18n.title,
          transition: `${userPrevStr} → ${userNextStr}${roomText}`,
          reason: formatDiffReasonI18n({ kind: "user_pin" }, appState, activeLang),
          isUserMove: true,
        },
        ...cascadedChanges.map((ch, idx) => {
          const cProfile = appState.courses.find((c) => c.id === ch.courseId);
          const title = cProfile ? getCourseI18n(cProfile, activeLang).title : ch.courseTitle;
          const prevSlotStr = formatSlotI18n(ch.prevDay, ch.prevPeriod, activeLang);
          const nextSlotStr = formatSlotI18n(ch.nextDay, ch.nextPeriod, activeLang);
          const reasonStr = formatDiffReasonI18n(ch.reason, appState, activeLang);
          return {
            courseId: ch.courseId,
            stepLabel: formatUiTemplate(ui.cascadeStepAuto, { step: idx + 1 }),
            courseLabel: title,
            transition: `${prevSlotStr} → ${nextSlotStr}`,
            reason: reasonStr,
            isUserMove: false,
          };
        }),
      ];
      const diffLines = cascadedChanges.map((ch) => {
        const cProfile = appState.courses.find((c) => c.id === ch.courseId);
        const title = cProfile ? getCourseI18n(cProfile, activeLang).title : ch.courseTitle;
        const prevSlotStr = formatSlotI18n(ch.prevDay, ch.prevPeriod, activeLang);
        const nextSlotStr = formatSlotI18n(ch.nextDay, ch.nextPeriod, activeLang);
        const reasonStr = formatDiffReasonI18n(ch.reason, appState, activeLang);
        return reasonStr
          ? `${title}: ${prevSlotStr} → ${nextSlotStr}（${reasonStr}）`
          : `${title}: ${prevSlotStr} → ${nextSlotStr}`;
      });
      const reportTitle = formatUiTemplate(ui.noticeMoveCascaded, {
        title: courseI18n.title,
        slot: slotText,
        room: roomText,
        count: cascadedChanges.length,
        unpin: unpinNotice,
      });
      showWorkspaceNotice(reportTitle, {
        variant: "success",
        showBanner: true,
        detailLines: diffLines,
        cascadeSteps,
        autoHideMs: 7500,
      });
    } else {
      showWorkspaceNotice(
        formatUiTemplate(ui.noticeMoveNoCascade, {
          title: courseI18n.title,
          slot: slotText,
          room: roomText,
          unpin: unpinNotice,
        }),
        { variant: "success" }
      );
    }
  } else {
    showWorkspaceNotice(
      formatUiTemplate(UI_TEXT_I18N[activeLang].noticeMoveNoCascade, {
        title: courseI18n.title,
        slot: slotText,
        room: roomText,
        unpin: unpinNotice,
      }),
      { variant: "success" }
    );
  }
}

function openSlotInspectorDialog(
  day: TimetableDay,
  period: TimetablePeriod,
  session: AssignedSession | null
): void {
  const dialog = $<HTMLDialogElement>("slot-inspector-dialog");
  const body = $("slot-dialog-body");
  body.replaceChildren();

  const courseSel = $<HTMLSelectElement>("dialog-select-course");
  const daySel = $<HTMLSelectElement>("dialog-select-day");
  const periodSel = $<HTMLSelectElement>("dialog-select-period");
  const roomSel = $<HTMLSelectElement>("dialog-select-room");

  daySel.value = day;
  periodSel.value = String(period);

  if (session) {
    courseSel.value = session.courseId;
    roomSel.value = session.roomId;
    const course = appState.courses.find((c) => c.id === session.courseId);
    const prof = appState.professors.find((p) => p.id === course?.professorId);
    const room = appState.rooms.find((r) => r.id === session.roomId);
    const cI18n = course ? getCourseI18n(course, activeLang) : null;
    const pI18n = prof ? getProfessorI18n(prof, activeLang) : null;
    const rI18n = room ? getRoomI18n(room, activeLang) : null;
    const infoP = document.createElement("p");
    infoP.style.margin = "0";
    infoP.textContent = pickTimetableLang(activeLang, {
      ja: `現在\u306E割当: ${formatSlotI18n(day, period, "ja")} 「${cI18n?.title ?? session.courseId}」 (担当: ${pI18n?.name ?? ""} / 教室: ${rI18n?.name ?? session.roomId} / 履修: ${course?.enrollment ?? 0}名)`,
      en: `Current Assignment: ${formatSlotI18n(day, period, "en")} "${cI18n?.title ?? session.courseId}" (Prof: ${pI18n?.name ?? ""} / Room: ${rI18n?.name ?? session.roomId} / Enrollment: ${course?.enrollment ?? 0})`,
      zh: `当前已排: ${formatSlotI18n(day, period, "zh")} 《${cI18n?.title ?? session.courseId}》 (教师: ${pI18n?.name ?? ""} / 教室: ${rI18n?.name ?? session.roomId} / 选课: ${course?.enrollment ?? 0}人)`,
    });
    body.appendChild(infoP);
  } else {
    roomSel.value = "";
    const infoP = document.createElement("p");
    infoP.style.margin = "0";
    infoP.textContent = pickTimetableLang(activeLang, {
      ja: `${formatSlotI18n(day, period, "ja")} \u306B固定\u307E\u305F\u306F禁止\u3057\u305F\u3044科目\u3092選択\u3057\u3066\u304F\u3060\u3055\u3044。`,
      en: `Select a course to pin or forbid at ${formatSlotI18n(day, period, "en")}.`,
      zh: `请选择要在 ${formatSlotI18n(day, period, "zh")} 固定或禁排的课程。`,
    });
    body.appendChild(infoP);
  }

  dialog.showModal();
}

export function applyTimetableLang(lang: TimetableLang): void {
  activeLang = lang;
  setTimetableLang(lang);
  const ui = UI_TEXT_I18N[lang];

  document.title = ui.pageTitle;
  document.querySelectorAll<HTMLButtonElement>("[data-lang-btn]").forEach((btn) => {
    const isTarget = btn.dataset.langBtn === lang;
    btn.classList.toggle("is-active", isTarget);
    btn.setAttribute("aria-pressed", isTarget ? "true" : "false");
  });

  setText("header-app-title", ui.headerTitle);
  setText("btn-toggle-tutorial", ui.btnTutorial);
  $("btn-toggle-tutorial").title = pickTimetableLang(lang, {
    ja: "使\u3044方\u30C1\u30E5\u30FC\u30C8\u30EA\u30A2\u30EB\u306E表示/非表示\u3092切\u308A替\u3048",
    en: "Show or hide the 3-step quick guide",
    zh: "显示或隐藏 3 步快速指南",
  });
  for (const closeBtnId of [
    "btn-close-tutorial",
    "btn-close-slot-dialog",
    "btn-close-nano-dialog",
    "btn-close-trajectory-dialog",
    "btn-close-prompt-catalog",
    "btn-close-csv-import",
  ]) {
    const closeBtn = document.getElementById(closeBtnId);
    if (closeBtn) closeBtn.setAttribute("aria-label", ui.dialogCloseLabel);
  }
  const metaDesc = document.querySelector<HTMLMetaElement>('meta[name="description"]');
  if (metaDesc) {
    metaDesc.content = pickTimetableLang(lang, {
      ja: "\u30D6\u30E9\u30A6\u30B6内蔵 Gemini Nano \u3067教員\u30FB教務課\u306E複雑\u306A要望\u3092入力\u3057、WaSHI (HiGHS) \u3067大学時間割編成問題(UCTP: 30科目\u30FB36\u30B3\u30DE\u30FB7教室\u30FB10教員)\u3092最適化\u30FB矛盾診断\u3059\u308B\u30C7\u30E2。",
      en: "Interactive University Course Timetabling (UCTP) AI Copilot powered by Chrome Built-in AI (Gemini Nano) and WaSHI (HiGHS WASM MIP solver).",
      zh: "基于浏览器端侧 Gemini Nano 与 WaSHI (HiGHS) 求解器的大学排课问题 (UCTP: 30门课\u30FB36节课\u30FB7间教室\u30FB10位教师) 优化与冲突诊断演示。",
    });
  }
  setText("nav-link-theory", ui.btnTheory);
  setText("nav-link-theory-mobile", ui.btnTheory);
  const theoryHref = `../ai-timetable-theory/?lang=${lang}`;
  const theoryLink = document.getElementById("nav-link-theory") as HTMLAnchorElement | null;
  if (theoryLink) theoryLink.href = theoryHref;
  const theoryMobileLink = document.getElementById("nav-link-theory-mobile") as HTMLAnchorElement | null;
  if (theoryMobileLink) theoryMobileLink.href = theoryHref;

  setText("nav-link-apps", ui.navApps);
  setText("nav-link-apps-mobile", ui.navApps);
  const appsHref = lang === "ja" ? "../../ja/showcase/" : lang === "zh" ? "../../zh/showcase/" : "../../showcase/";
  const appsLink = document.getElementById("nav-link-apps") as HTMLAnchorElement | null;
  if (appsLink) appsLink.href = appsHref;
  const appsMobileLink = document.getElementById("nav-link-apps-mobile") as HTMLAnchorElement | null;
  if (appsMobileLink) appsMobileLink.href = appsHref;

  setText("nav-link-aishift", ui.navAiShift);
  setText("nav-link-aishift-mobile", ui.navAiShift);
  setText("btn-mobile-tutorial", ui.btnTutorial);
  $("ai-timetable-theme-btn").title = ui.themeToggleTitle;

  setText("btn-toggle-ai-drawer", ui.btnToggleAiDrawer);
  const btnCloseAiDrawer = document.getElementById("btn-close-ai-drawer");
  if (btnCloseAiDrawer) btnCloseAiDrawer.setAttribute("aria-label", ui.btnCloseAiDrawer);
  const btnMobileNav = document.getElementById("btn-mobile-nav-menu");
  if (btnMobileNav) btnMobileNav.setAttribute("aria-label", ui.btnMobileMenu);
  setText("btn-toggle-legend", ui.btnLegendToggle);

  const btnCloseBanner = document.getElementById("btn-close-workspace-banner");
  if (btnCloseBanner) btnCloseBanner.setAttribute("aria-label", ui.toastCloseLabel);

  // Unscheduled Hero CTA & Board Interaction Guide
  const totalSessions = appState.courses.reduce((acc, c) => acc + c.sessionsPerWeek, 0);
  setText(
    "hero-eyebrow",
    formatUiTemplate(ui.heroEyebrow, {
      sessions: totalSessions,
      profs: appState.professors.length,
      rooms: appState.rooms.length,
      courses: appState.courses.length,
    })
  );
  setText("hero-title", ui.heroTitle);
  setText("hero-desc", ui.heroDesc);
  setText("btn-hero-solve", ui.heroPrimaryBtn);
  setText("btn-hero-catalog", ui.heroDataBtn);
  setText("btn-hero-constraints", ui.heroRulesBtn);
  setText("board-guide-drag", ui.boardGuideDrag);
  setText("board-guide-optimize", ui.boardGuideOptimize);
  if (lastSolveOutcome) {
    updateStatusAndConflictsUI(lastSolveOutcome);
  }

  $("chat-pane-aside").setAttribute("aria-label", ui.chatPaneAria);
  setText("chat-header-title", ui.chatHeaderTitle);
  $("btn-open-trajectory").title = ui.trajectoryBtnTitle;
  $("btn-nano-setup-help").title = ui.nanoSetupBtnTitle;
  setText("nano-unavail-text", ui.nanoUnavailBannerText);
  setText("btn-open-nano-modal", ui.nanoSetupLink);
  setText("btn-retry-nano", ui.nanoRetryLink);
  $("chat-messages").setAttribute("aria-label", ui.chatLogAria);

  // Update existing chat sender labels and welcome message
  document.querySelectorAll<HTMLElement>("[data-chat-sender]").forEach((el) => {
    const role = el.dataset.chatSender;
    if (role === "user") el.textContent = ui.chatSenderUser;
    else if (role === "assistant") el.textContent = ui.chatSenderAssistant;
    else if (role === "system") el.textContent = ui.chatSenderSystem;
  });
  const welcomeMsg = document.querySelector<HTMLElement>(
    '[data-welcome-msg="true"] .chat-msg-body'
  );
  if (welcomeMsg) {
    renderSafeMarkdown(welcomeMsg, ui.chatWelcomeMarkdown);
  }

  // Prompt examples popover
  setText("popover-header-text", ui.popoverHeader);
  const popoverList = $("prompt-popover-list");
  popoverList.replaceChildren();
  for (const item of ui.promptChips) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "prompt-chip";
    chip.dataset.prompt = item.prompt;
    chip.textContent = item.label;
    chip.addEventListener("click", () => {
      $<HTMLTextAreaElement>("chat-input").value = item.prompt;
      const popover = document.getElementById("prompt-examples-popover") as HTMLElement & {
        hidePopover?: () => void;
      };
      popover?.hidePopover?.();
      $<HTMLTextAreaElement>("chat-input").focus();
    });
    popoverList.appendChild(chip);
  }

  setText("chat-input-label", ui.chatInputLabel);
  $<HTMLTextAreaElement>("chat-input").placeholder = ui.chatPlaceholder;
  setText("btn-examples-trigger", ui.btnExamples);
  setText("btn-open-prompt-catalog", ui.promptCatalogBtn);
  renderPromptCatalogDialog(lang);
  setText("txt-auto-solve", ui.autoSolveLabel);
  $("lbl-auto-solve").title = ui.autoSolveTitle;
  setText("btn-chat-abort", ui.btnChatAbort);
  setText("txt-chat-send", ui.btnChatSend);

  // Tutorial banner
  setText("tutorial-title-text", ui.tutorialTitle);
  setText("btn-close-tutorial", ui.tutorialClose);
  setText("step1-badge", ui.step1Badge);
  setText("step1-title", ui.step1Title);
  setHtml("step1-desc", ui.step1DescHtml);
  setText("btn-tut-step1", ui.step1Btn);
  setText("step2-badge", ui.step2Badge);
  setText("step2-title", ui.step2Title);
  setHtml("step2-desc", ui.step2DescHtml);
  setText("btn-tut-step2", ui.step2Btn);
  setText("step3-badge", ui.step3Badge);
  setText("step3-title", ui.step3Title);
  setHtml("step3-desc", ui.step3DescHtml);
  setText("btn-tut-step3", ui.step3Btn);
  setText("step4-badge", ui.step4Badge ?? "STEP 4");
  setText("step4-title", ui.step4Title ?? "");
  setHtml("step4-desc", ui.step4DescHtml ?? "");
  setText("btn-tut-step4", ui.step4Btn ?? "");
  const conflictSelect = document.getElementById("select-conflict-scenario");
  if (conflictSelect) {
    conflictSelect.setAttribute("aria-label", ui.step3SelectAria);
    setText("opt-conflict-1", ui.step3Opt1);
    setText("opt-conflict-2", ui.step3Opt2);
    setText("opt-conflict-3", ui.step3Opt3);
  }

  // Action bar
  setText("btn-abort-solve", ui.btnAbortSolve);
  setText("btn-solve-washi", ui.btnSolveWashi);
  setText("btn-check-current", ui.btnCheckCurrent);
  $("btn-check-current").title = ui.btnCheckCurrentTitle;
  setText("btn-reset-clean", ui.btnResetClean);
  $("btn-reset-clean").title = ui.btnResetCleanTitle;
  updateToolbarButtonsState();

  // Conflict banner
  setText("conflict-banner-title", ui.conflictBannerTitle);
  setText("btn-clear-custom-conflicts", ui.btnClearConflicts);
  setText("btn-ask-nano-conflict", ui.btnAskAiConflict);

  // Tabs
  setText("tab-txt-timetable", ui.tabTimetable);
  setText("tab-txt-constraints", ui.tabConstraints);
  setText("tab-txt-catalog", ui.tabCatalog);

  // Tab 1 controls & legend
  setText("btn-view-cohorts", ui.viewCohortsBtn);
  setText("btn-view-profs", ui.viewProfsBtn);
  setText("btn-view-rooms", ui.viewRoomsBtn);
  setText("opt-view-cohorts", ui.viewCohortsBtn);
  setText("opt-view-profs", ui.viewProfsBtn);
  setText("opt-view-rooms", ui.viewRoomsBtn);

  const cats = CATEGORY_I18N[lang];
  setText("leg-badge-comp", cats.compulsory.shortLabel);
  setText("leg-txt-comp", cats.compulsory.label);
  setText("leg-badge-core", cats.elective_core.shortLabel);
  setText("leg-txt-core", cats.elective_core.label);
  setText("leg-badge-lab", cats.lab_exercise.shortLabel);
  setText("leg-txt-lab", cats.lab_exercise.label);
  setText("leg-badge-elec", cats.elective.shortLabel);
  setText("leg-txt-elec", cats.elective.label);
  setText("leg-badge-sem", cats.seminar.shortLabel);
  setText("leg-txt-sem", cats.seminar.label);
  setText("leg-txt-pinned", ui.legendPinned);
  setText("leg-txt-changed", ui.legendChanged);

  setText("txt-preserve-toggle", ui.preserveToggleLabel);
  $("lbl-preserve-toggle").title = ui.preserveToggleTitle;
  setText("txt-diff-toggle", ui.diffToggleLabel);
  $("lbl-diff-toggle").title = ui.diffToggleTitle;

  // Tab 2 rules & config
  setText("custom-rules-title", ui.customRulesTitle);
  setText("custom-rules-desc", ui.customRulesDesc);
  setText("btn-apply-config-save", ui.btnApplyConfigSave);
  setText("txt-apply-config-save", ui.btnApplyConfigSave);
  setText("btn-apply-config-solve", ui.btnApplyConfigSave);
  setText("btn-reset-default-config", ui.btnResetDefaultConfig);
  setText("lbl-new-rule-kind", ui.newRuleKindLabel);
  setText("opt-rule-pin", ui.newRuleKindPin);
  setText("opt-rule-forbid", ui.newRuleKindForbid);
  setText("opt-rule-nooverlap", ui.newRuleKindNoOverlap);
  setText("opt-rule-consec", ui.newRuleKindConsec);
  setText("opt-rule-sameday", ui.newRuleKindSameDay);
  setText("lbl-new-rule-c1", ui.newRuleCourse1Label);
  setText("lbl-new-rule-c2", ui.newRuleCourse2Label);
  setText("lbl-new-rule-day", ui.newRuleDayLabel);
  setText("lbl-new-rule-period", ui.newRulePeriodLabel);
  setText("lbl-new-rule-room", ui.newRuleRoomLabel);
  setText("btn-add-custom-rule", ui.btnAddCustomRule);

  setText("card1-title", ui.card1Title);
  setText("card1-desc", ui.card1Desc);
  setHtml("lbl-cfg-roomcap", ui.cfgRoomCapHtml);
  setHtml("lbl-cfg-roomequip", ui.cfgRoomEquipHtml);
  setHtml("lbl-cfg-cohort", ui.cfgCohortNoOverlapHtml);
  setHtml("lbl-cfg-sameday", ui.cfgForbidSameDayHtml);

  setText("card2-title", ui.card2Title);
  setText("card2-desc", ui.card2Desc);
  setHtml("lbl-cfg-adjunct", ui.cfgAdjunctDaysHtml);
  setHtml("lbl-cfg-profavail", ui.cfgProfAvailHtml);
  setHtml("lbl-cfg-maxconsec", ui.cfgMaxConsecHtml);
  setText("lbl-num-maxconsec", ui.cfgNumMaxConsec);
  setText("lbl-num-maxdaily", ui.cfgNumMaxDaily);
  setText("lbl-num-maxcohort", ui.cfgNumMaxCohortDaily);
  setText("lbl-num-weightgap", ui.cfgNumWeightGap);

  setText("dev-inspector-summary", ui.devInspectorSummary);
  setText("btn-diagnose-conflict", ui.btnDiagnoseSingle);

  // Tab 3 catalog management & titles
  setText("cat-mgmt-badge", ui.catMgmtBadge);
  setText("cat-mgmt-title", ui.catMgmtTitle);
  setText("cat-mgmt-desc", ui.catMgmtDesc);
  setText("btn-cat-generate-sample", ui.btnCatGenerate);
  setText("btn-cat-import-csv", ui.btnCatImportCsv);
  setText("btn-export-csvs", ui.btnCatExportCsv);
  setText("btn-cat-download-samples", ui.btnCatDownloadSamples);
  setText("btn-cat-clear-blank", ui.btnCatClearBlank);
  setText("cat-empty-title", ui.catEmptyTitle);
  setText("cat-empty-desc", ui.catEmptyDesc);
  setText("cat-empty-gen-main", ui.catEmptyGenMain);
  setText("cat-empty-gen-sub", ui.catEmptyGenSub);
  setText("cat-empty-import-main", ui.catEmptyImportMain);
  setText("cat-empty-import-sub", ui.catEmptyImportSub);
  setText("btn-cat-empty-samples", ui.catEmptySamplesBtn);

  setText("cat-prof-title", ui.catProfTitle);
  setText("cat-prof-desc", ui.catProfDesc);
  setText("cat-room-title", ui.catRoomTitle);
  setText("cat-course-title", ui.catCourseTitle);

  // Modals
  setText("slot-dialog-title", ui.slotDialogTitle);
  setText("lbl-dlg-course", ui.newRuleCourse1Label);
  setText("lbl-dlg-day", ui.newRuleDayLabel);
  setText("lbl-dlg-period", ui.newRulePeriodLabel);
  setText("lbl-dlg-room", ui.newRuleRoomLabel);
  setText("btn-dialog-pin-course", ui.slotDialogPinBtn);
  setText("btn-dialog-forbid-course", ui.slotDialogForbidBtn);
  setText("btn-dialog-clear-course-rules", ui.slotDialogClearBtn);

  setText("nano-setup-dialog-title", ui.nanoDialogTitle);
  setHtml("nano-dlg-intro", ui.nanoDialogIntroHtml);
  setHtml("nano-dlg-step1", ui.nanoDialogStep1Html);
  setHtml("nano-dlg-step2", ui.nanoDialogStep2Html);
  setHtml("nano-dlg-step3", ui.nanoDialogStep3Html);
  setText("nano-dlg-note", ui.nanoDialogNote);
  setText("btn-dialog-recheck-nano", ui.nanoDialogRecheckBtn);
  setText("btn-dialog-close-ok", ui.nanoDialogCloseBtn);

  setText("trajectory-dialog-title", ui.trajDialogTitle);
  setText("traj-dlg-desc", ui.trajDialogDesc);
  setText("btn-copy-trajectory", ui.trajCopyBtn);
  setText("btn-download-trajectory", ui.trajDownloadBtn);
  setText("btn-clear-trajectory", ui.trajClearBtn);

  populateSelectOptions();
  updateNanoStatusUI(lastNanoStatus);
  if (lastSolveOutcome) {
    updateStatusAndConflictsUI(lastSolveOutcome);
  } else {
    updateStatusBlankUI();
  }
  renderTimetableBoard();
  renderCustomRulesAndSettings();
  renderCatalogTables();
}

async function handleChatSubmit(userMessage: string): Promise<void> {
  if (activeChatAbortController) return;
  const trimmed = userMessage.trim();
  if (!trimmed) return;

  appendChatMessage("user", trimmed);
  const inputEl = $<HTMLTextAreaElement>("chat-input");
  inputEl.value = "";
  inputEl.disabled = true;

  const sendBtn = $<HTMLButtonElement>("btn-chat-send");
  const abortBtn = $<HTMLButtonElement>("btn-chat-abort");
  sendBtn.disabled = true;
  abortBtn.hidden = false;

  const chatAbort = new AbortController();
  activeChatAbortController = chatAbort;

  const analyzingText = pickTimetableLang(activeLang, {
    ja: "⏳ 指示\u3092解析\u3057\u3066\u3044\u307E\u3059...",
    en: "⏳ Analyzing your request...",
    zh: "⏳ 正在解析您的排课指令...",
  });
  const assistantMsg = appendChatMessage("assistant", analyzingText);

  try {
    let nanoStatus = nanoManager.getStatus();
    if (nanoStatus !== "available") {
      nanoStatus = await nanoManager.initialize(undefined, activeLang);
      updateNanoStatusUI(nanoStatus);
    }
    if (nanoStatus !== "available") {
      renderSafeMarkdown(
        assistantMsg.bodyEl,
        pickTimetableLang(activeLang, {
          ja: "⚠️ Chrome Built-in AI (`LanguageModel` / Gemini Nano) \u304C有効\u306B\u306A\u3063\u3066\u3044\u307E\u305B\u3093。右上\u306E「⚙️」\u30DC\u30BF\u30F3\u304B\u3089有効化手順\u3092\u3054確認\u3044\u305F\u3060\u304F\u304B、右側\u306E時間割\u30DC\u30FC\u30C9\u30FB\u30EB\u30FC\u30EB設定\u30BF\u30D6\u304B\u3089直接条件\u3092操作\u3057\u3066\u304F\u3060\u3055\u3044。",
          en: "⚠️ Chrome Built-in AI (`LanguageModel` / Gemini Nano) is not enabled. Click the ⚙️ icon above for setup steps, or use the interactive Timetable Board and Rules tab on the right.",
          zh: "⚠️ Chrome 内置 AI (`LanguageModel` / Gemini Nano) 尚未启用。请点击右上角「⚙️」查看启用步骤，或直接在右侧课表看板与规则设置标签页中操作。",
        })
      );
      return;
    }

    const plan = await nanoManager.extractPlan(
      trimmed,
      appState,
      chatAbort.signal,
      (ev) => {
        renderSafeMarkdown(assistantMsg.bodyEl, ev.activeLabel);
      },
      activeLang
    );

    const { updatedState, appliedLogs, rejectedOperations } = applyTimetableChatOperationsToState(
      appState,
      plan.operations,
      activeLang
    );
    appState = updatedState;

    if (appliedLogs.length > 0) {
      const opsEl = document.createElement("div");
      opsEl.className = "chat-applied-ops";
      for (const log of appliedLogs) {
        const pill = document.createElement("div");
        pill.className = "chat-op-pill";
        pill.textContent = `✓ ${log}`;
        opsEl.appendChild(pill);
      }
      assistantMsg.msgEl.appendChild(opsEl);
    }

    if (plan.rejectedToolCalls.length > 0 || rejectedOperations.length > 0) {
      const rejectedEl = document.createElement("div");
      rejectedEl.className = "chat-applied-ops";
      for (const tc of plan.rejectedToolCalls) {
        const pill = document.createElement("div");
        pill.className = "chat-op-pill chat-op-pill-rejected";
        const label = pickTimetableLang(activeLang, {
          ja: "⚠ 引数\u304C不正\u306A\u305F\u3081未適用",
          en: "⚠ Not applied (invalid arguments)",
          zh: "⚠ 参数无效，未应用",
        });
        pill.textContent = `${label}: ${tc.tool_name} ${JSON.stringify(tc.args ?? {})}`;
        rejectedEl.appendChild(pill);
      }
      for (const rej of rejectedOperations) {
        const pill = document.createElement("div");
        pill.className = "chat-op-pill chat-op-pill-rejected";
        pill.textContent = `${UI_TEXT_I18N[activeLang].chatOpRejectedTarget}: ${rej.reason}`;
        rejectedEl.appendChild(pill);
      }
      assistantMsg.msgEl.appendChild(rejectedEl);
    }

    const autoSolve = $<HTMLInputElement>("chk-auto-solve-on-chat").checked;
    let outcome: WashiTimetableSolveOutcome | null = null;
    if (autoSolve && (appliedLogs.length > 0 || plan.intentType === "modify_and_solve")) {
      renderSafeMarkdown(
        assistantMsg.bodyEl,
        pickTimetableLang(activeLang, {
          ja: "⚡ WaSHI (HiGHS) \u3067時間割\u3092最適化\u3057\u3066\u3044\u307E\u3059...",
          en: "⚡ Optimizing timetable with WaSHI (HiGHS)...",
          zh: "⚡ 正在使用 WaSHI (HiGHS) 优化课表...",
        })
      );
      outcome = await triggerSolve();
    } else {
      renderCustomRulesAndSettings();
      renderCatalogTables();
    }

    let streamedText = "";
    for await (const delta of nanoManager.streamConsultationReply(
      trimmed,
      appliedLogs,
      appState,
      outcome,
      chatAbort.signal,
      activeLang
    )) {
      streamedText += delta;
      renderSafeMarkdown(assistantMsg.bodyEl, streamedText);
    }

    const consultTrace = nanoManager.getLastConsultTrace();
    if (consultTrace) {
      plan.llmTraces.push(consultTrace);
    }

    trajectoryTurns.push({
      turnIndex: trajectoryTurns.length + 1,
      timestamp: new Date().toISOString(),
      userMessage: trimmed,
      plan,
      appliedLogs,
      solveStatus: outcome?.status,
      solveTimeMs: outcome?.solveTimeMs,
      conflictNames: outcome?.rawConflictNames,
      finalAssistantReply: streamedText || plan.replyJa,
    });
    syncTrajectoryUI();
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const lowerMsg = msg.toLowerCase();
    const isTruncated =
      lowerMsg.includes("output limits") || lowerMsg.includes("truncated");
    const formattedError = isTruncated
      ? formatUiTemplate(UI_TEXT_I18N[activeLang].chatErrorOutputTruncated, { msg })
      : pickTimetableLang(activeLang, {
          ja: `⚠️ \u30A8\u30E9\u30FC\u304C発生\u3057\u307E\u3057\u305F: ${msg}`,
          en: `⚠️ Error: ${msg}`,
          zh: `⚠️ 发生错误: ${msg}`,
        });
    renderSafeMarkdown(assistantMsg.bodyEl, formattedError);
  } finally {
    inputEl.disabled = false;
    sendBtn.disabled = false;
    abortBtn.hidden = true;
    activeChatAbortController = null;
  }
}

/** Runs a HiGHS feasibility check against the current state and updates workspace notices. */
export async function runFeasibilityCheck(): Promise<void> {
  const diag = await diagnoseTimetableWithHiGHS(appState, {
    useWorker: isBrowserWebWorkerAvailable(),
  });
  if (diag.status === "Sat") {
    showWorkspaceNotice(
      UI_TEXT_I18N[activeLang].noticeCheckSat,
      { variant: "success", showBanner: false, clearBanner: true }
    );
  } else if (diag.status === "Unsat") {
    const detailLines = diag.conflicts.map(
      (c) => formatConstraintMetaI18n(c, appState, activeLang).label
    );
    showWorkspaceNotice(
      formatUiTemplate(UI_TEXT_I18N[activeLang].noticeCheckUnsat, {
        count: diag.conflicts.length,
      }),
      { variant: "error", showBanner: true, detailLines, autoHideMs: 8000 }
    );
  } else {
    showWorkspaceNotice(
      UI_TEXT_I18N[activeLang].noticeCheckTimeout,
      { variant: "warning", clearBanner: true }
    );
  }
}

function wireEvents(): void {
  // Language switcher buttons
  document.querySelectorAll<HTMLButtonElement>("[data-lang-btn]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const lang = btn.dataset.langBtn as TimetableLang | undefined;
      if (lang === "ja" || lang === "en" || lang === "zh") {
        applyTimetableLang(lang);
        void nanoManager
          .initialize((pct) => updateNanoStatusUI("downloading", pct), lang)
          .then((st) => updateNanoStatusUI(st));
      }
    });
  });

  // Theme toggle
  $("ai-timetable-theme-btn").addEventListener("click", () => {
    const cur = document.documentElement.getAttribute("data-theme");
    const next = cur === "dark" ? "light" : "dark";
    document.documentElement.setAttribute("data-theme", next);
    try {
      localStorage.setItem("washi-theme", next);
    } catch {
      // Ignore
    }
  });

  // Tutorial banner toggle
  $("btn-toggle-tutorial").addEventListener("click", () => {
    const b = $("tutorial-banner");
    b.hidden = !b.hidden;
  });
  $("btn-close-tutorial").addEventListener("click", () => {
    $("tutorial-banner").hidden = true;
  });

  // 4-Step Interactive Tutorial Workflow Buttons (Nurse Scheduling Parity)
  // Step 1: Master data inspection and editing (switches to catalog tab)
  $("btn-tut-step1")?.addEventListener("click", () => {
    switchTab("catalog");
  });

  // Step 2: Review and adjust constraints (switches to constraints tab)
  $("btn-tut-step2")?.addEventListener("click", () => {
    switchTab("constraints");
  });

  // Step 3: Auto-schedule timetable (switches to timetable and solves)
  $("btn-tut-step3")?.addEventListener("click", () => {
    if (appState.courses.length === 0) {
      handleGenerateSample(false);
    }
    switchTab("timetable");
    void triggerSolve();
  });

  // Step 4: AI consultation and drag-and-drop adjustment (switches to timetable & opens AI chat when usable)
  document.getElementById("btn-tut-step4")?.addEventListener("click", () => {
    switchTab("timetable");
    if (isGeminiNanoVisibleStatus(lastNanoStatus)) {
      setAiDrawerOpen(true);
    }
    const chatInput = document.getElementById("chat-input") as HTMLTextAreaElement | null;
    if (chatInput && isGeminiNanoVisibleStatus(lastNanoStatus)) {
      chatInput.value = pickTimetableLang(activeLang, {
        ja: "\u6570\u7406\u6700\u9069\u5316(C15)\u3092\u706b\u66dc2\u9650\u306e101\u5927\u8b1b\u7fa9\u5ba4(R101)\u306b\u56fa\u5b9a\u3057\u3066\u3001\u6642\u9593\u5272\u3092\u518d\u6700\u9069\u5316\u3057\u3066",
        en: "Pin Mathematical Optimization (C15) to Tue Period 2 in Hall 101 (R101) and re-optimize",
        zh: "将数学规划(C15)固定在周二第2节的101大阶梯教室(R101)，并重新优化课表",
      });
      chatInput.focus();
    }
  });

  // Unscheduled hero CTA buttons
  document.getElementById("btn-hero-solve")?.addEventListener("click", () => {
    void triggerSolve();
  });
  document.getElementById("btn-hero-catalog")?.addEventListener("click", () => {
    switchTab("catalog");
  });
  document.getElementById("btn-hero-constraints")?.addEventListener("click", () => {
    switchTab("constraints");
  });

  // Mobile AI chat drawer controls & workspace notification banner
  document.getElementById("btn-toggle-ai-drawer")?.addEventListener("click", () => {
    const workspace = document.getElementById("ai-timetable-workspace");
    const isOpen = workspace?.dataset.aiDrawerOpen === "true";
    setAiDrawerOpen(!isOpen);
  });
  document.getElementById("btn-close-ai-drawer")?.addEventListener("click", () => {
    setAiDrawerOpen(false);
  });
  document.getElementById("ai-drawer-backdrop")?.addEventListener("click", () => {
    setAiDrawerOpen(false);
  });
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    window.matchMedia("(max-width: 1100px)").addEventListener?.("change", (ev) => {
      if (!ev.matches) {
        setAiDrawerOpen(false);
      }
    });
  }
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const workspace = document.getElementById("ai-timetable-workspace");
      if (workspace?.dataset.aiDrawerOpen === "true") {
        setAiDrawerOpen(false);
      }
    }
  });
  document.getElementById("btn-mobile-tutorial")?.addEventListener("click", () => {
    const mobileMenu = document.getElementById("mobile-nav-popover") as
      | (HTMLElement & { hidePopover?: () => void })
      | null;
    try {
      mobileMenu?.hidePopover?.();
    } catch {
      // Ignore
    }
    const b = $("tutorial-banner");
    b.hidden = !b.hidden;
  });
  document.getElementById("btn-close-workspace-banner")?.addEventListener("click", () => {
    clearWorkspaceActionBanner();
  });

  // Action bar buttons (if present in toolbar)
  document.getElementById("btn-generate-sample")?.addEventListener("click", () => handleGenerateSample());
  document.getElementById("btn-open-csv-dialog")?.addEventListener("click", openCsvDialog);
  document.getElementById("btn-export-csvs")?.addEventListener("click", handleExportAllCsvs);
  document.getElementById("btn-clear-blank")?.addEventListener("click", () => handleClearToBlank());

  $("btn-solve-washi").addEventListener("click", () => {
    void triggerSolve();
  });
  $("btn-abort-solve").addEventListener("click", () => {
    activeSolveAbortController?.abort();
  });
  $("btn-check-current").addEventListener("click", () => {
    void runFeasibilityCheck();
  });
  $("btn-reset-clean").addEventListener("click", () => {
    appState = generateTimetableState();
    currentTimetable = null;
    currentEvaluation = null;
    clearWorkspaceActionBanner();
    showWorkspaceNotice(
      UI_TEXT_I18N[activeLang].noticeResetDefaults,
      { variant: "info" }
    );
    void triggerSolve();
  });

  // Conflict banner buttons
  $("btn-clear-custom-conflicts").addEventListener("click", () => {
    // Remove only the custom rules that the solver actually reported as conflicting.
    const conflictingRuleIds = new Set(
      (lastSolveOutcome?.conflicts ?? [])
        .map((c) => c.relatedRuleId)
        .filter((id): id is string => typeof id === "string")
    );
    if (conflictingRuleIds.size === 0) {
      showWorkspaceNotice(
        UI_TEXT_I18N[activeLang].noticeConflictCheckBaseRules,
        { variant: "info", showBanner: true }
      );
      return;
    }
    appState.customRules = appState.customRules.filter((r) => !conflictingRuleIds.has(r.id));
    showWorkspaceNotice(
      formatUiTemplate(UI_TEXT_I18N[activeLang].noticeConflictCleared, {
        count: conflictingRuleIds.size,
      }),
      { variant: "success" }
    );
    void triggerSolve();
  });
  $("btn-ask-nano-conflict").addEventListener("click", () => {
    setAiDrawerOpen(true);
    void handleChatSubmit(UI_TEXT_I18N[activeLang].conflictAskPrompt);
  });

  // Tabs
  document.querySelectorAll<HTMLButtonElement>(".results-tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab as "timetable" | "constraints" | "catalog";
      if (tab) switchTab(tab);
    });
  });

  // View mode switcher & toggles on Tab 1
  $<HTMLSelectElement>("select-view-mode")?.addEventListener("change", (e) => {
    const mode = (e.target as HTMLSelectElement).value as TimetableBoardViewMode;
    if (mode) {
      activeViewMode = mode;
      renderTimetableBoard();
    }
  });

  document.querySelectorAll<HTMLButtonElement>(".view-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.dataset.viewMode as TimetableBoardViewMode | undefined;
      if (!mode) return;
      activeViewMode = mode;
      document.querySelectorAll<HTMLButtonElement>(".view-mode-btn").forEach((b) => {
        b.classList.toggle("active", b.dataset.viewMode === mode);
      });
      renderTimetableBoard();
    });
  });
  $("chk-highlight-diff").addEventListener("change", () => {
    renderTimetableBoard();
  });
  $("chk-preserve-timetable").addEventListener("change", (e) => {
    appState.config.preserveCurrentTimetable = (e.target as HTMLInputElement).checked;
  });

  // Drag and drop global cancellation & cleanup
  window.addEventListener("dragend", () => {
    cleanupDragTargets();
    activeDragPayload = null;
  });

  // Tab 2 Config checkboxes & inputs: sync into appState.config immediately on change
  [
    "cfg-enforceRoomCapacity",
    "cfg-enforceRoomEquipment",
    "cfg-enforceCohortNoOverlap",
    "cfg-forbidSameCourseSameDay",
    "cfg-enforceAdjunctDayRestrictions",
    "cfg-enforceProfessorAvailability",
    "cfg-enforceMaxConsecutivePeriods",
    "cfg-maxProfessorConsecutivePeriods",
    "cfg-maxProfessorSessionsPerDay",
    "cfg-maxCohortCompulsoryPerDay",
    "cfg-weightCohortIdleGaps",
  ].forEach((id) => {
    document.getElementById(id)?.addEventListener("change", () => {
      readConfigFromForm();
    });
  });

  const handleSaveConfig = () => {
    if (!readConfigFromForm()) return;
    renderCustomRulesAndSettings();
    updateDeveloperModelInspector();
    if (currentTimetable && shouldAutoSolveOnUpdate()) {
      void triggerSolve();
    }
  };
  document.getElementById("btn-apply-config-save")?.addEventListener("click", handleSaveConfig);
  document.getElementById("btn-apply-config-solve")?.addEventListener("click", handleSaveConfig);

  $("btn-reset-default-config").addEventListener("click", () => {
    appState = {
      ...appState,
      config: generateTimetableState({ seed: appState.config.seed }).config,
    };
    renderCustomRulesAndSettings();
    updateDeveloperModelInspector();
    if (currentTimetable && shouldAutoSolveOnUpdate()) {
      void triggerSolve();
    }
  });
  $("btn-diagnose-conflict").addEventListener("click", () => {
    $("btn-check-current").click();
  });

  document.querySelector(".dev-inspector-details")?.addEventListener("toggle", (e) => {
    if ((e.target as HTMLDetailsElement).open) {
      updateDeveloperModelInspector();
    }
  });

  // Custom rule builder on Tab 2
  $("btn-add-custom-rule").addEventListener("click", () => {
    const kind = $<HTMLSelectElement>("select-new-rule-kind").value as CustomRuleKind;
    const c1Id = $<HTMLSelectElement>("select-new-rule-course1").value;
    const c2Id = $<HTMLSelectElement>("select-new-rule-course2").value;
    const day = $<HTMLSelectElement>("select-new-rule-day").value as TimetableDay;
    const period = Number($<HTMLSelectElement>("select-new-rule-period").value) as TimetablePeriod;
    const roomId = $<HTMLSelectElement>("select-new-rule-room").value || undefined;

    if (kind === "course_no_overlap" && (!c2Id || c2Id === c1Id)) {
      showWorkspaceNotice(UI_TEXT_I18N[activeLang].noticeRuleNeedDistinctCourses, {
        variant: "warning",
      });
      return;
    }

    let opResult: ReturnType<typeof applyTimetableChatOperationsToState> | null = null;
    if (kind === "pin_slot") {
      opResult = applyTimetableChatOperationsToState(appState, [
        { op: "pin_course_slot", courseId: c1Id, days: [day], periods: [period], roomId, isHard: true },
      ]);
    } else if (kind === "forbid_slot") {
      opResult = applyTimetableChatOperationsToState(appState, [
        { op: "forbid_course_slot", courseId: c1Id, days: [day], periods: [period], isHard: true },
      ]);
    } else if (
      kind === "course_no_overlap" ||
      kind === "course_consecutive" ||
      kind === "course_same_day"
    ) {
      opResult = applyTimetableChatOperationsToState(appState, [
        {
          op: "add_course_relation_rule",
          kind,
          courseId: c1Id,
          secondCourseId:
            (kind === "course_no_overlap" ||
              kind === "course_consecutive" ||
              kind === "course_same_day") &&
            c2Id &&
            c2Id !== c1Id
              ? c2Id
              : undefined,
          isHard: true,
        },
      ]);
    }
    if (opResult) {
      if (opResult.rejectedOperations.length > 0) {
        showWorkspaceNotice(
          opResult.rejectedOperations.map((r) => r.reason).join("; "),
          { variant: "warning" }
        );
        return;
      }
      appState = opResult.updatedState;
    }
    renderCustomRulesAndSettings();
    if (currentTimetable && shouldAutoSolveOnUpdate()) {
      void triggerSolve();
    }
  });

  // Slot Inspector Dialog actions
  $("btn-close-slot-dialog").addEventListener("click", () => {
    $<HTMLDialogElement>("slot-inspector-dialog").close();
  });
  $("btn-dialog-pin-course").addEventListener("click", () => {
    const courseId = $<HTMLSelectElement>("dialog-select-course").value;
    const day = $<HTMLSelectElement>("dialog-select-day").value as TimetableDay;
    const period = Number($<HTMLSelectElement>("dialog-select-period").value) as TimetablePeriod;
    const roomId = $<HTMLSelectElement>("dialog-select-room").value || undefined;
    const res = applyTimetableChatOperationsToState(appState, [
      { op: "pin_course_slot", courseId, days: [day], periods: [period], roomId, isHard: true },
    ]);
    if (res.rejectedOperations.length > 0) {
      showWorkspaceNotice(
        res.rejectedOperations.map((r) => r.reason).join("; "),
        { variant: "warning" }
      );
      return;
    }
    appState = res.updatedState;
    $<HTMLDialogElement>("slot-inspector-dialog").close();
    renderCustomRulesAndSettings();
    renderAll();
    if (currentTimetable && shouldAutoSolveOnUpdate()) {
      void triggerSolve();
    }
  });
  $("btn-dialog-forbid-course").addEventListener("click", () => {
    const courseId = $<HTMLSelectElement>("dialog-select-course").value;
    const day = $<HTMLSelectElement>("dialog-select-day").value as TimetableDay;
    const period = Number($<HTMLSelectElement>("dialog-select-period").value) as TimetablePeriod;
    const res = applyTimetableChatOperationsToState(appState, [
      { op: "forbid_course_slot", courseId, days: [day], periods: [period], isHard: true },
    ]);
    if (res.rejectedOperations.length > 0) {
      showWorkspaceNotice(
        res.rejectedOperations.map((r) => r.reason).join("; "),
        { variant: "warning" }
      );
      return;
    }
    appState = res.updatedState;
    $<HTMLDialogElement>("slot-inspector-dialog").close();
    renderCustomRulesAndSettings();
    renderAll();
    if (currentTimetable && shouldAutoSolveOnUpdate()) {
      void triggerSolve();
    }
  });
  $("btn-dialog-clear-course-rules").addEventListener("click", () => {
    const courseId = $<HTMLSelectElement>("dialog-select-course").value;
    appState.customRules = appState.customRules.filter((r) => r.courseId !== courseId);
    $<HTMLDialogElement>("slot-inspector-dialog").close();
    renderCustomRulesAndSettings();
    renderAll();
    if (currentTimetable && shouldAutoSolveOnUpdate()) {
      void triggerSolve();
    }
  });

  // Chat events
  $("chat-form").addEventListener("submit", (e) => {
    e.preventDefault();
    const text = $<HTMLTextAreaElement>("chat-input").value;
    void handleChatSubmit(text);
  });
  $("chat-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      const text = $<HTMLTextAreaElement>("chat-input").value;
      void handleChatSubmit(text);
    }
  });
  $("btn-chat-abort").addEventListener("click", () => {
    activeChatAbortController?.abort();
  });

  // Nano setup modal
  const openNanoModal = () => $<HTMLDialogElement>("nano-setup-dialog").showModal();
  $("btn-nano-setup-help").addEventListener("click", openNanoModal);
  $("btn-open-nano-modal").addEventListener("click", openNanoModal);
  $("btn-close-nano-dialog").addEventListener("click", () =>
    $<HTMLDialogElement>("nano-setup-dialog").close()
  );
  $("btn-dialog-close-ok").addEventListener("click", () =>
    $<HTMLDialogElement>("nano-setup-dialog").close()
  );
  const recheckNano = async () => {
    updateNanoStatusUI("downloading", 0);
    const st = await nanoManager.initialize(
      (pct) => updateNanoStatusUI("downloading", pct),
      activeLang
    );
    updateNanoStatusUI(st);
  };
  $("btn-retry-nano").addEventListener("click", () => void recheckNano());
  $("btn-dialog-recheck-nano").addEventListener("click", () => void recheckNano());

  // Trajectory modal
  $("btn-open-trajectory").addEventListener("click", () => {
    syncTrajectoryUI();
    $<HTMLDialogElement>("trajectory-dialog").showModal();
  });
  $("btn-close-trajectory-dialog").addEventListener("click", () => {
    $<HTMLDialogElement>("trajectory-dialog").close();
  });
  $("btn-copy-trajectory").addEventListener("click", async () => {
    const json = JSON.stringify(buildTrajectoryExport(), null, 2);
    await navigator.clipboard.writeText(json);
  });
  $("btn-download-trajectory").addEventListener("click", () => {
    const json = JSON.stringify(buildTrajectoryExport(), null, 2);
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `washi-ai-timetable-trajectory-${Date.now()}.json`;
    a.click();
    URL.revokeObjectURL(url);
  });
  $("btn-clear-trajectory").addEventListener("click", () => {
    trajectoryTurns.length = 0;
    syncTrajectoryUI();
  });

  // CSV Dialog events
  $("btn-close-csv-dialog").addEventListener("click", () => {
    $<HTMLDialogElement>("csv-import-dialog").close();
  });
  $("btn-close-csv-dialog-cancel").addEventListener("click", () => {
    $<HTMLDialogElement>("csv-import-dialog").close();
  });
  $("btn-dl-sample-profs").addEventListener("click", () => {
    downloadTextFile("professors_sample.csv", getSampleProfessorsCsv());
  });
  $("btn-dl-sample-rooms").addEventListener("click", () => {
    downloadTextFile("rooms_sample.csv", getSampleRoomsCsv());
  });
  $("btn-dl-sample-courses").addEventListener("click", () => {
    downloadTextFile("courses_sample.csv", getSampleCoursesCsv());
  });
  $("btn-dl-all-samples").addEventListener("click", handleDownloadAllSamples);

  const wireCsvInput = (
    inputId: string,
    statusId: string,
    onText: (text: string, stEl: HTMLElement) => void,
    onReadError: () => void
  ) => {
    $(inputId).addEventListener("change", (e) => {
      const input = e.target as HTMLInputElement;
      const file = input.files?.[0];
      if (!file) return;
      file
        .text()
        .then((text) => {
          onText(text, $(statusId));
          checkImportReadiness();
        })
        .catch((err: unknown) => {
          const stEl = $(statusId);
          const errMsg = err instanceof Error ? err.message : String(err);
          stEl.textContent = `❌ ${errMsg}`;
          stEl.className = "csv-file-status is-error";
          onReadError();
          checkImportReadiness();
        });
    });
  };

  wireCsvInput(
    "file-input-profs",
    "file-status-profs",
    (text, stEl) => {
      const res = parseProfessorsCsv(text);
      if (res.errors.length > 0 || res.professors.length === 0) {
        stEl.textContent = `❌ ${res.errors.join(", ") || "有効\u306A教員\u30C7\u30FC\u30BF\u304C\u3042\u308A\u307E\u305B\u3093"}`;
        stEl.className = "csv-file-status is-error";
        pendingCsvProfs = null;
      } else {
        stEl.textContent = `✅ ${res.professors.length}名\u306E教員\u30C7\u30FC\u30BF\u3092読\u307F込\u307F`;
        stEl.className = "csv-file-status is-ready";
        pendingCsvProfs = res.professors;
      }
    },
    () => {
      pendingCsvProfs = null;
    }
  );

  wireCsvInput(
    "file-input-rooms",
    "file-status-rooms",
    (text, stEl) => {
      const res = parseRoomsCsv(text);
      if (res.errors.length > 0 || res.rooms.length === 0) {
        stEl.textContent = `❌ ${res.errors.join(", ") || "有効\u306A教室\u30C7\u30FC\u30BF\u304C\u3042\u308A\u307E\u305B\u3093"}`;
        stEl.className = "csv-file-status is-error";
        pendingCsvRooms = null;
      } else {
        stEl.textContent = `✅ ${res.rooms.length}室\u306E教室\u30C7\u30FC\u30BF\u3092読\u307F込\u307F`;
        stEl.className = "csv-file-status is-ready";
        pendingCsvRooms = res.rooms;
      }
    },
    () => {
      pendingCsvRooms = null;
    }
  );

  wireCsvInput(
    "file-input-courses",
    "file-status-courses",
    (text, stEl) => {
      const knownIds = pendingCsvProfs
        ? new Set(pendingCsvProfs.map((p) => p.id))
        : undefined;
      const res = parseCoursesCsv(text, knownIds);
      if (res.errors.length > 0 || res.courses.length === 0) {
        stEl.textContent = `❌ ${res.errors.join(", ") || "有効\u306A科目\u30C7\u30FC\u30BF\u304C\u3042\u308A\u307E\u305B\u3093"}`;
        stEl.className = "csv-file-status is-error";
        pendingCsvCourses = null;
      } else {
        stEl.textContent = `✅ ${res.courses.length}科目\u306E\u30C7\u30FC\u30BF\u3092読\u307F込\u307F`;
        stEl.className = "csv-file-status is-ready";
        pendingCsvCourses = res.courses;
      }
    },
    () => {
      pendingCsvCourses = null;
    }
  );

  $("btn-execute-csv-import").addEventListener("click", executeCsvImport);
  // Prompt catalog modal
  const openPromptCatalog = () => {
    $<HTMLDialogElement>("prompt-catalog-dialog").showModal();
  };
  $("btn-open-prompt-catalog")?.addEventListener("click", openPromptCatalog);
  $("btn-close-prompt-catalog")?.addEventListener("click", () => {
    $<HTMLDialogElement>("prompt-catalog-dialog").close();
  });
  $("btn-close-prompt-catalog-bottom")?.addEventListener("click", () => {
    $<HTMLDialogElement>("prompt-catalog-dialog").close();
  });

  // Master Data (Catalog) management & navigation buttons
  $("btn-cat-generate-sample")?.addEventListener("click", () => handleGenerateSample(false));
  $("btn-cat-import-csv")?.addEventListener("click", openCsvDialog);
  $("btn-cat-download-samples")?.addEventListener("click", handleDownloadAllSamples);
  $("btn-cat-clear-blank")?.addEventListener("click", () => handleClearToBlank());
}

async function initApp(): Promise<void> {
  wireEvents();

  appendChatMessage(
    "assistant",
    UI_TEXT_I18N[activeLang].chatWelcomeMarkdown,
    undefined,
    true
  );

  applyTimetableLang(activeLang);

  void nanoManager
    .initialize((pct) => updateNanoStatusUI("downloading", pct), activeLang)
    .then((status) => updateNanoStatusUI(status));

  renderAll();

  switchTab("timetable");
}

if (typeof document !== "undefined") {
  void initApp();
}

export function getAppState(): TimetableState {
  return appState;
}

export function setAppState(s: TimetableState): void {
  appState = s;
}

export function getCurrentTimetable(): WeeklyTimetableSolution | null {
  return currentTimetable;
}

export function setCurrentTimetable(t: WeeklyTimetableSolution | null): void {
  currentTimetable = t;
}
