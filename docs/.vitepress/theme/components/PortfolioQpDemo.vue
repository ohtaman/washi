<script setup lang="ts">
import { ref, computed, onMounted } from "vue";
import { useData } from "vitepress";
import { getWashiClient } from "./washiClient";
import { useComponentTranslations } from "../locales/index";
import type { SolverStatus } from "../../../../src/modeler/types.js";

const { lang } = useData();
const isJa = computed(() => lang.value.startsWith("ja"));
const isZh = computed(() => lang.value.startsWith("zh"));
const i18n = computed(() => useComponentTranslations(lang.value).dict.portfolioQp);

const minReturnPct = ref(7.5);
const isSolving = ref(false);
const isDirty = ref(false);
const status = ref<SolverStatus>("NotSolved");
const solveError = ref<string | null>(null);
const solveTimeMs = ref(0);
const varianceVal = ref<number | null>(null);

const assets = [
  { id: "Tech", ret: 0.12, color: "#c23b22" },
  { id: "Global", ret: 0.085, color: "#1e3a5f" },
  { id: "REIT", ret: 0.07, color: "#237a4b" },
  { id: "Gold", ret: 0.055, color: "#b45309" },
  { id: "Bonds", ret: 0.035, color: "#64748b" },
];

const cov = [
  [0.045, 0.020, 0.010, -0.004, 0.002],
  [0.020, 0.024, 0.012, -0.002, 0.002],
  [0.010, 0.012, 0.020,  0.002, 0.002],
  [-0.004, -0.002, 0.002, 0.016, 0.001],
  [0.002, 0.002, 0.002,  0.001, 0.004],
];

const weights = ref<Record<string, number>>({});
let editVersion = 0;

function markDirty() {
  editVersion++;
  isDirty.value = true;
}

async function solvePortfolio() {
  if (typeof window === "undefined" || isSolving.value) return;
  isSolving.value = true;
  let versionAtBuild = editVersion;
  try {
    const t0 = performance.now();
    const { Model, sum, dot, expr, minimize, QuadExpr } = await getWashiClient(false);

    versionAtBuild = editVersion;
    const m = new Model("PortfolioQP5");
    const assetIds = assets.map((a) => a.id);
    const w = m.continuous(assetIds, { lb: 0, ub: 0.6 });

    m.constraint(expr`${sum(assetIds, (id) => w[id])} == 1.0`, "full_invest");

    const targetRet = minReturnPct.value / 100;
    const retMap = Object.fromEntries(assets.map((a) => [a.id, a.ret]));
    m.constraint(expr`${dot(retMap, w)} >= ${targetRet}`, "target_return");

    let risk = new QuadExpr();
    for (let i = 0; i < assets.length; i++) {
      for (let j = 0; j < assets.length; j++) {
        if (cov[i][j] !== 0) {
          risk = risk.add(w[assets[i].id].mul(w[assets[j].id]).mul(cov[i][j]));
        }
      }
    }

    m.objective(minimize(risk));
    const solveStatus = await m.solve({ useWorker: true });
    solveTimeMs.value = performance.now() - t0;
    status.value = solveStatus;
    solveError.value = null;

    if (solveStatus === "Optimal") {
      varianceVal.value = m.objectiveValue ?? 0;
      const nextW: Record<string, number> = {};
      assets.forEach((a) => {
        nextW[a.id] = w[a.id].value ?? 0;
      });
      weights.value = nextW;
    } else {
      varianceVal.value = null;
      weights.value = {};
    }
    isDirty.value = editVersion !== versionAtBuild;
  } catch (err) {
    status.value = "Error";
    solveError.value = err instanceof Error ? err.message : String(err);
    varianceVal.value = null;
    weights.value = {};
    isDirty.value = editVersion !== versionAtBuild;
  } finally {
    isSolving.value = false;
  }
}

onMounted(() => {
  solvePortfolio();
});
</script>

<template>
  <div class="washi-app-card">
    <div class="washi-app-header">
      <div class="washi-header-top">
        <div>
          <span class="washi-app-eyebrow">
            {{ i18n.eyebrow }}
          </span>
          <h4 class="washi-app-title">
            {{ i18n.title }}
          </h4>
          <p class="washi-app-subtitle">
            {{ i18n.subtitle }}
          </p>
        </div>

        <button
          class="washi-solve-btn"
          :class="{ dirty: isDirty, solving: isSolving }"
          :disabled="isSolving"
          @click="solvePortfolio"
        >
          <span v-if="isSolving">⏳ {{ i18n.solving }}</span>
          <span v-else>▶ {{ i18n.run }}</span>
          <span v-if="isDirty && !isSolving" class="dirty-dot"></span>
        </button>
      </div>
    </div>

    <div class="washi-controls-bar" style="justify-content: space-between;">
      <label class="washi-control-item" style="flex: 1; max-width: 460px;">
        <span style="min-width: 175px;">
          {{ i18n.targetReturn }}
          <strong>{{ minReturnPct.toFixed(1) }}%</strong>
        </span>
        <input
          type="range"
          min="5.0"
          max="9.8"
          step="0.1"
          v-model.number="minReturnPct"
          @input="markDirty"
          style="flex: 1; accent-color: #c23b22;"
        />
      </label>
      <div class="solve-meta">
        HiGHS QP · {{ solveTimeMs.toFixed(1) }} ms ·
        {{ i18n.minVariance }}
        <strong>{{ varianceVal !== null ? varianceVal.toFixed(5) : "—" }}</strong>
      </div>
    </div>

    <!-- Allocation Stacked Bar & Cards -->
    <div style="padding: 16px 20px;" :class="{ 'is-stale': isDirty }">
      <div v-if="isDirty" class="dirty-banner" style="margin-bottom: 12px;">
        {{ i18n.dirtyBanner }}
      </div>

      <div style="display: flex; height: 22px; border-radius: 6px; overflow: hidden; margin-bottom: 14px; border: 1px solid var(--vp-c-divider);">
        <div
          v-for="a in assets"
          :key="a.id"
          :style="{ width: `${status === 'Optimal' ? (weights[a.id] || 0) * 100 : 0}%`, background: a.color }"
          :title="i18n.assets[a.id]"
        ></div>
      </div>

      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(135px, 1fr)); gap: 10px;">
        <div v-for="a in assets" :key="a.id" class="qp-asset-card">
          <div class="qp-asset-top">
            <span class="qp-dot" :style="{ background: a.color }"></span>
            <strong>{{ i18n.assets[a.id] }}</strong>
          </div>
          <div style="display: flex; justify-content: space-between; align-items: baseline; margin-top: 6px;">
            <span class="qp-pct" :style="{ color: a.color, marginTop: 0 }">
              {{ status === 'Optimal' && weights[a.id] !== undefined ? `${(weights[a.id] * 100).toFixed(1)}%` : "—" }}
            </span>
            <span class="qp-ret">E[R]={{ (a.ret * 100).toFixed(1) }}%</span>
          </div>
        </div>
      </div>
    </div>

    <div
      v-if="status !== 'Optimal' && status !== 'NotSolved'"
      role="alert"
      class="washi-result-bar conflict"
    >
      <div class="conflict-header">
        <span class="status-dot conflict"></span>
        <strong>{{ i18n.nonOptimalTitle }} ({{ status }})</strong>
      </div>
      <div v-if="solveError" class="conflict-diag-notice">
        {{ solveError }}
      </div>
      <div v-else class="conflict-hint">
        {{ i18n.nonOptimalHint }}
      </div>
    </div>

    <div class="washi-app-footer">
      <a href="/demo/?preset=portfolio_qp" target="_self" class="playground-link">
        {{ i18n.openPlayground }}
      </a>
    </div>
  </div>
</template>
