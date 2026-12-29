# 运行时环境与部署配置

WaSHI 无需本地原生编译，即可跨多种 JavaScript / TypeScript 运行时与部署形态工作。支持范围涵盖 Node.js、Bun、Deno、现代打包工具、静态托管、传统 `<script>` 标签以及离线 WebView 应用。

| 目标环境 | 入口点 | Worker 与响应头要点 |
| --- | --- | --- |
| **Node.js、Bun、Deno** | `@ohtaman/washi`（Deno 使用 `npm:@ohtaman/washi`） | 直接从本地包加载 `.wasm`，无需 HTTP 响应头。 |
| **Vite、Next.js、Webpack、Rollup** | `@ohtaman/washi` | HiGHS 与 Pumpkin 默认在调用线程（`useWorker: false`）执行；如需放入 Web Worker 后台求解，请传入 `{ useWorker: true }`。 |
| **Tauri、Capacitor、PWA** | `@ohtaman/washi`（标准 Vite 构建） | 支持离线运行；在内容安全策略（`CSP`）的 `script-src` 中加入 `'wasm-unsafe-eval'`（若启用 `{ useWorker: true }`，还需加上 `worker-src 'self' blob:`）。 |
| **浏览器 ESM（`<script type="module">`）** | `dist/washi.js` | 自托管时请保持 `dist/` 文件结构完整；跨源 CDN 加载时使用默认的 `useWorker: false`。 |
| **单文件 HTML / CDN（`<script>`）** | `dist/washi.min.js` | 暴露全局 `window.Washi`；支持跨源 `{ useWorker: true }`，并可直接通过 `file://` 打开。 |

---

## 🟢 Node.js / Bun / Deno

### Node.js

WaSHI 原生支持 Node.js 的标准 ECMAScript Modules（`ESM`）。内置的 HiGHS（默认）与 Pumpkin（`{ solver: "pumpkin" }`）WebAssembly 二进制文件均位于包内 `solvers/` 下，无需额外导入即可直接加载：

```typescript
import { Model, expr, maximize } from "@ohtaman/washi";

const m = new Model("NodeExample");
const x = m.continuous("x", { lb: 0, ub: 10 });
const y = m.continuous("y", { lb: 0, ub: 20 });

m.objective(maximize(expr`2 * ${x} + 3 * ${y}`));
m.constraint(expr`${x} + ${y} <= 15`, "capacity");

await m.solve();
if (m.hasPrimalSolution) {
  console.log(`Status: ${m.status}, Objective: ${m.objectiveValue}`);
  console.log(`x = ${x.value}, y = ${y.value}`);
}
```

TypeScript 文件可直接使用 `tsx` 运行（编译后的 `.js` 可用 `node` 运行）：

```bash
npx tsx app.ts
```

### Bun & Deno

```bash
# Bun
bun add @ohtaman/washi
bun run app.ts
```

在 Deno（v1.30+，支持 `npm:` 标识符）中：

```typescript
import { Model, maximize } from "npm:@ohtaman/washi";

const m = new Model();
const x = m.continuous("x", { lb: 0, ub: 10 });
m.objective(maximize(x));
await m.solve();
if (m.hasPrimalSolution) {
  console.log("x =", x.value);
}
```

---

## 🌐 打包工具与静态托管（Vite、Next.js、Webpack、Rollup）

### 现代打包工具与静态站点发布

包根导出（`@ohtaman/washi`）将 `node` 条件解析到 `./dist/washi.node.js`、`default` 条件（浏览器与打包工具）解析到 `./dist/washi.js`、`types` 解析到 `./dist/types/index.d.ts`，并共用去重后的单一核心分块（`dist/core-*.js`）与单份 `.wasm` 资产：

```typescript
import { Model, maximize } from "@ohtaman/washi";

export async function runOptimization() {
  const m = new Model({ solver: "highs" });
  const x = m.continuous("x", { lb: 0, ub: 100 });
  m.objective(maximize(x));
  await m.solve();
  return m.hasPrimalSolution ? x.value : null;
}
```

由于建模器（JS/TS）与内置求解器（WebAssembly）全部在客户端本地运行，`vite build` 生成的静态产物无需后端服务，可直接部署到 GitHub Pages、Cloudflare Pages、Vercel 或 Netlify。HiGHS、Pumpkin 与 GLPK 均无需特殊 HTTP 响应头（Z3 的要求见下文“离线、内网与严格 CSP 环境部署”）。

#### 默认调用线程执行与按需启用 Web Worker

在浏览器与 Node.js 中，**HiGHS** 与 **Pumpkin** 默认均在调用线程运行（`useWorker: false`）。因此，在严格 CSP（`worker-src 'none'`）、`file://` 或无源沙箱 iframe 中，无需任何额外配置即可运行 `LP`、`MIP`、`QP` 与 `CP` 求解。

如需在交互式浏览器 UI 中将耗时求解放入专用 Web Worker 以避免阻塞界面渲染、支持 `onProgress` 实时重绘以及允许 `AbortSignal` 立即强制终止正在运行的求解，可显式传入 `{ useWorker: true }`（在 Node.js 或不支持浏览器 Web Worker 的环境中传入会报错）。在跨源 CDN 场景下启用 `{ useWorker: true }` 时，WaSHI 也会自动通过轻量级 ES 模块 `Blob` 引导跨源 Worker：

```typescript
await m.solve({ useWorker: true });
```

#### 自定义 WASM 资源 URL

默认情况下，WaSHI 通过 `import.meta.url` 相对打包产物解析 `solvers/highs.wasm` 与 `solvers/pumpkin.wasm`。它**绝不会**隐式回退到外部公共 CDN（如 `jsDelivr`、`unpkg` 等）。

如果浏览器端从自定义路径托管 `.wasm` 文件，可在全局或每次调用时覆写 URL。对于 HiGHS，`setHighsWasmUrl()`（位于 `@ohtaman/washi/solvers/highs`）与 `{ wasmUrl }` 仅在浏览器中生效（Node.js 下会被忽略）；Pumpkin（`@ohtaman/washi/solvers/pumpkin` 的 `setPumpkinWasmUrl()`）在 Node.js 中还支持 `file://` URL。对于未随包捆绑的可选 **Z3**（`z3-solver`），在浏览器中请使用 `registerZ3Solver({ z3JsUrl, z3WasmUrl })` 或在每次调用中传入 `{ z3JsUrl, z3WasmUrl }`：

```typescript
import { Model } from "@ohtaman/washi";
import { setHighsWasmUrl } from "@ohtaman/washi/solvers/highs";
import { setPumpkinWasmUrl } from "@ohtaman/washi/solvers/pumpkin";
import { registerZ3Solver } from "@ohtaman/washi/solvers/z3"; // 可选 Z3 插件

// 方式 A：在求解前全局配置
setHighsWasmUrl("/assets/wasm/highs.wasm");
setPumpkinWasmUrl("/assets/wasm/pumpkin.wasm");
registerZ3Solver({
  z3JsUrl: new URL("z3-solver/build/z3-built.js", import.meta.url).href,
  z3WasmUrl: new URL("z3-solver/build/z3-built.wasm", import.meta.url).href,
});

// 方式 B：在每次调用 solve / check 时单独配置
const m = new Model();
await m.solve({ wasmUrl: "/assets/wasm/highs.wasm" });
// Z3：await m.check({ solver: "z3", z3JsUrl: "...", z3WasmUrl: "..." });
```

### Next.js 与服务端渲染（SSR）

在 Next.js App Router 或 Pages Router 中，既可在服务端（Server Actions / API Routes）运行 WaSHI，也可在客户端 `"use client"` 组件内运行。以下为客户端组件示例：

```tsx
"use client";

import { useState } from "react";
import { Model, maximize } from "@ohtaman/washi";

export default function OptimizerComponent() {
  const [val, setVal] = useState<number | null>(null);

  const handleSolve = async () => {
    const m = new Model();
    const x = m.continuous("x", { lb: 0, ub: 50 });
    m.objective(maximize(x));
    await m.solve();
    if (m.hasPrimalSolution) {
      setVal(x.value);
    }
  };

  return (
    <div>
      <button onClick={handleSolve}>Run Optimization</button>
      {val !== null && <p>Result: {val}</p>}
    </div>
  );
}
```

### 桌面端与移动端 WebView 应用（Tauri / Capacitor / PWA）

标准 Vite 前端会将 **HiGHS** 与 **Pumpkin** 打包为静态资源以供离线运行。它们无需本地原生编译，即可运行于 Tauri（`tauri://localhost` / `http://tauri.localhost`）、Capacitor 移动 WebView 与离线 PWA。

在 `tauri.conf.json` 中，默认调用线程模式下只需在 `CSP` 的 `script-src` 加入 `'wasm-unsafe-eval'` 即可（无需 `worker-src`）；如显式启用 `{ useWorker: true }`，再补充 `worker-src 'self' blob:`（完整指令说明见下文 CSP 表格）：

```json
{
  "app": {
    "security": {
      "csp": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'"
    }
  }
}
```

在 WebView 环境中，推荐优先使用内置的 HiGHS 与 Pumpkin，从而避开 Z3 的[跨源隔离](./cross-origin.md)要求。

---

## 📦 浏览器 ESM（`<script type="module">`）

无需打包工具，即可直接从自托管静态服务器或 npm CDN 导入预构建的浏览器 ESM 模块：

```html
<script type="module">
  // 从 npm CDN 加载（自托管时可使用 "./dist/washi.js"，内置 HiGHS 与 Pumpkin）：
  import { Model, expr, maximize } from "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.js";
  // 可选求解器插件：
  // import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/glpk.js";
  // import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/z3.js";

  const m = new Model("BrowserESM");
  const x = m.integer("x", { lb: 0, ub: 100 });
  const y = m.integer("y", { lb: 0, ub: 100 });

  m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
  m.constraint(expr`${x} + 2 * ${y} <= 40`, "wood");
  m.constraint(expr`2 * ${x} + ${y} <= 50`, "labor");

  await m.solve();
  if (m.hasPrimalSolution) {
    console.log("Optimal Objective:", m.objectiveValue);
  }
</script>
```

---

## 🟨 传统 `<script>` 标签（IIFE / 单文件 HTML / CDN）

对于单文件 HTML 页面、CodePen 或 JSFiddle，可通过传统 `<script>` 标签加载 `washi.min.js`。该立即调用函数表达式（`IIFE`）产物会将核心 API 挂载到全局对象 `window.Washi`：

```html
<!DOCTYPE html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>WaSHI Browser Demo</title>
  </head>
  <body>
    <h1>WaSHI Browser Optimization</h1>
    <pre id="output">Solving...</pre>

    <!-- 通过 CDN 加载 WaSHI 核心 + 内置 HiGHS 与 Pumpkin（MIT）（自托管时可使用 "./dist/washi.min.js"） -->
    <script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.min.js"></script>

    <script>
      (async () => {
        const { Model, expr, maximize } = Washi;

        const m = new Model("BrowserDemo");
        const x = m.continuous("x", { lb: 0, ub: 10 });
        const y = m.continuous("y", { lb: 0, ub: 20 });

        m.objective(maximize(expr`2 * ${x} + 3 * ${y}`));
        m.constraint(expr`${x} + ${y} <= 15`);

        await m.solve();

        if (m.hasPrimalSolution) {
          document.getElementById("output").textContent =
            `Status: ${m.status}\n` +
            `Objective: ${m.objectiveValue}\n` +
            `x = ${x.value}, y = ${y.value}`;
        }
      })();
    </script>
  </body>
</html>
```

### 直接打开本地 `.html` 文件（`file://`）

| 场景 | 行为与前提条件 |
| --- | --- |
| **CDN 脚本** | 从 HTTPS CDN 加载的 `washi.min.js` 已同时包含 HiGHS 与 Pumpkin，双击本地 `.html` 文件（`file://`）即可直接运行，无需本地服务器。 |
| **自托管 `.wasm` 与 Z3** | 浏览器会拦截 `file://` 下本地 `.wasm` 的 `fetch()` 请求，因此需通过 `http://` 或 `https://` 托管。使用 Z3 还需满足下文的跨源隔离要求。 |
| **单文件离线 HTML + npm 库** | 如需将 `@ohtaman/washi`（HiGHS 与 Pumpkin）及第三方 npm 库打包为可直接在 `file://` 运行、零网络请求的单个 `index.html`，请参考 `washi` 技能中的 [`skills/washi/references/single-html.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/references/single-html.md)。 |

---

## 🔒 离线、内网与严格 CSP 环境部署

WaSHI 绝不会主动联网或回退到公共 CDN。在物理隔离的内网或严格 `CSP` 环境下自托管时，请完成以下三项配置：

### 1. 完整部署 `dist/` 目录

请将 `node_modules/@ohtaman/washi/dist/`（包含 `.js` 分块与 `solvers/` 子目录）原样复制到您的静态服务器。在同源部署下显式传入 `{ useWorker: true }` 时（或跨源场景使用经典 `<script>` 版 `washi.min.js` 时），ESM 模块与 `washi.min.js` 均会将 `solvers/highs-worker.js` 与 `solvers/pumpkin-worker.js` 作为 Web Worker 启动，并通过相对路径引用 `dist/` 与 `dist/solvers/` 下的共享分块（浏览器规范禁止跨源启动 `dist/washi.js` 的模块 Worker，因此在跨源 CDN ESM 下请使用默认的 `useWorker: false`，或改用 `washi.min.js`）。

| 产物 | `dist/` 下的必需文件 |
| --- | --- |
| **核心** | `washi.js`、`core-*.js` / `washi.min.js` |
| **内置 HiGHS** | `solvers/highs.js`、`solvers/highs.wasm`、`solvers/highs-worker.js`、`solvers/highs-*.js`、`core-*.js` |
| **内置 Pumpkin** | `solvers/pumpkin.js`、`solvers/pumpkin.wasm`、`solvers/pumpkin-worker.js`、`solvers/pumpkin-*.js`、`core-*.js` |
| **可选 GLPK** *（外部对等依赖）* | `solvers/glpk.js`（需通过打包工具或 `<script type="importmap">` 解析 `glpk.js`） |
| **可选 Z3** *（外部对等依赖）* | `solvers/z3.js`（需安装 `z3-solver` 并通过 `registerZ3Solver()` 配置 `z3-built.js` 与 `z3-built.wasm`） |

### 2. 配置 CSP 指令

| 指令 | 所需配置值 | 作用 |
| --- | --- | --- |
| `script-src` | `'wasm-unsafe-eval'` | 允许编译 WebAssembly 模块。 |
| `worker-src` *（仅 `{ useWorker: true }` 时）* | `'self' blob:` | 可选：仅当显式开启 Web Worker 时需要（同源部署仅 `'self'` 即可；默认的 `useWorker: false` 下可省略或设为 `'none'`）。 |

### 3. 禁用 `fetch()` 的严格 CSP 环境（`connect-src 'none'`） {#csp-fetch-free}

在 **Claude.ai Artifacts**（编辑界面与公开分享链接）、**ChatGPT 内联可视化** 与 **Codex 内联可视化** 等托管 AI 沙箱中，环境允许加载 CDN 脚本（`script-src`），但会通过 `connect-src 'none'` 拦截 `.wasm` 的 `fetch()`。在此类环境下，默认的 HiGHS 与 Pumpkin 加载器会因尝试 `fetch()` `.wasm` 文件而启动失败。

此时只需在首次调用 `solve()`、`check()` 或 `warmup*()` **之前**加载自注册内联 WASM 包（`solvers/highs-inline.js` / `@ohtaman/washi/solvers/highs-inline` 与 `solvers/pumpkin-inline.js` / `@ohtaman/washi/solvers/pumpkin-inline`），无需手写 base64 解码或 binary setter。由于内联包不包含 `import` / `export` 语句，同一文件可同时用于 ESM 与传统 `<script>` 标签，且默认加载器不会引用它们，因此常规打包工具与 Node.js 用户不会承担额外体积：

```html
<!-- 方式 A（推荐）：ESM (<script type="module">) -->
<script type="module">
  import { Model, expr, maximize } from "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.js";
  import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/highs-inline.js";
  import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/pumpkin-inline.js";

  const m = new Model("CspFreeExample");
  const x = m.integer("x", { lb: 0 });
  const y = m.integer("y", { lb: 0 });
  m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
  m.constraint(expr`${x} + 2 * ${y} <= 40`);
  m.constraint(expr`2 * ${x} + ${y} <= 50`);
  await m.solve({ timeLimit: 5 }); // 在所有受支持的 AI 沙箱中均可稳定运行
</script>

<!-- 方式 B：传统 <script> 标签（动态注入沙箱下请优先使用方式 A） -->
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/washi.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/highs-inline.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/solvers/pumpkin-inline.js"></script>
<script>
  (async () => {
    const { Model, expr, maximize } = Washi;
    const m = new Model("CspFreeClassic");
    const x = m.integer("x", { lb: 0 });
    const y = m.integer("y", { lb: 0 });
    m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
    m.constraint(expr`${x} + 2 * ${y} <= 40`);
    m.constraint(expr`2 * ${x} + ${y} <= 50`);
    await m.solve({ timeLimit: 5 }); // 无 fetch()、无 Blob URL、无 Worker
  })();
</script>
```

#### 托管 AI 沙箱兼容性（实测验证）

| 环境 | `fetch(.wasm)` | `*-inline.js` | `{ useWorker: true }` | 推荐方案 |
| --- | :---: | :---: | :---: | --- |
| **Claude.ai Artifacts**（编辑与公开分享链接） | 被拦截 | 可用（ESM 与传统脚本） | 被拦截 | 方式 A（ESM + `*-inline.js`） |
| **ChatGPT 内联可视化**（`codex-inline-visualization-*`） | 被拦截 | 可用（ESM 稳定；传统脚本冷加载可能竞态） | 被拦截 | 方式 A（ESM + `*-inline.js`） |
| **Codex 内联可视化**（`codex-sandbox://...`） | 被拦截 | 可用（ESM 与传统脚本） | 被拦截 | 方式 A（ESM + `*-inline.js`） |
| **Gemini Canvas 与 Google Sites**（一键发布） | 可用 | 可用（ESM 与传统脚本） | 可用（经典 `washi.min.js`） | 方式 A（默认 `useWorker: false`）通用；需 `{ useWorker: true }` 时请用方式 B（`washi.min.js`） |
| **Antigravity HTML 工件预览** | 被拦截（屏蔽外部 CDN） | 被拦截（CSP 缺少 `'wasm-unsafe-eval'`） | 被拦截 | 通过本地服务器 + 内置浏览器预览，或在 Chrome/Safari 中打开 `.html` |
| **本地浏览器 `file://`**（Chrome / Safari） | 通过 HTTPS CDN 可用 | 可用（CDN 版或 Vite 离线单文件） | 被拦截 | CDN 方式 A，或 [`skills/washi/references/single-html.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/references/single-html.md) |

- **为何优先推荐方式 A（ESM）而非方式 B（传统 `<script>`）**：在会将 HTML 动态注入 DOM 的沙箱（如 ChatGPT 内联可视化）中，传统 `<script src>` 尚未下载完成时后续内联脚本就可能先执行，或错过 `window` 的 `load` 事件；而 ESM `import` 会严格等待所有依赖模块加载完毕后再执行。
- **初始化语义**：请在首次求解器初始化（`solve()`、`check()` 或 `warmup*()`）之前加载 `*-inline.js`。在首次初始化之前，核心包（`washi.js` / `washi.min.js`）与 `*-inline.js` 的加载顺序无关紧要。一旦首次初始化选定了默认 WASM 来源，WaSHI 会锁定该选择并在后续忽略延迟加载的内联包，以确保主线程与 Worker 行为一致。
- **Web Worker 模式**：当开启 `{ useWorker: true }` 时，WaSHI 会在每个 Worker 实例启动时通过 `postMessage` 传递一次内嵌字节，因此 Worker 内也不会调用 `fetch()`（需要允许 `worker-src blob:` 或同源 Worker）。
- **GLPK 与 Z3**：**GLPK**（`solvers/glpk.js`）已内置 WASM，无需 `fetch()`。**Z3** 依赖 `SharedArrayBuffer` 与跨源隔离响应头（见下文）。
- **主线程响应性**：在主线程运行较复杂的求解时，请设置合理的 `timeLimit`（例如 `timeLimit: 5`）并在显示加载提示后让出一帧再开始求解；在常规 `http(s):` 交互式 Web 应用中可传入 `{ useWorker: true }` 以避免阻塞界面。

### 4. 开启跨源隔离（仅限使用 Z3 时）

HiGHS、Pumpkin 与 GLPK 在普通浏览器上下文中即可运行，无需隔离响应头。Z3 使用基于 `SharedArrayBuffer` 的多线程机制，因此浏览器要求**安全上下文**（`https://` 或 `http://localhost`）。同时还需配置 `Cross-Origin-Opener-Policy` 与 `Cross-Origin-Embedder-Policy` 响应头（`COOP`/`COEP`），详见[跨源隔离配置指南](./cross-origin.md)。
