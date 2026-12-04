# 运行时环境与部署配置

WaSHI 无需本地原生编译，即可跨多种 JavaScript / TypeScript 运行时与部署形态工作。支持范围涵盖 Node.js、Bun、Deno、现代打包工具、静态托管、传统 `<script>` 标签以及离线 WebView 应用。

| 目标环境 | 入口点 | Worker 与响应头要点 |
| --- | --- | --- |
| **Node.js（v18+）、Bun、Deno** | `@ohtaman/washi`（Deno 使用 `npm:@ohtaman/washi`） | 直接从本地包加载 `.wasm`，无需 HTTP 响应头。 |
| **Vite、Next.js、Webpack、Rollup** | `@ohtaman/washi` | HiGHS 与 Pumpkin 默认在调用线程（`useWorker: false`）执行；如需放入 Web Worker 后台求解，请传入 `{ useWorker: true }`。 |
| **Tauri、Capacitor、PWA** | `@ohtaman/washi`（标准 Vite 构建） | 支持离线运行；在内容安全策略（`CSP`）的 `script-src` 中加入 `'wasm-unsafe-eval'`（若启用 `{ useWorker: true }`，还需加上 `worker-src 'self' blob:`）。 |
| **浏览器 ESM（`<script type="module">`）** | `dist/browser/washi.js` | 自托管时请完整保留 `dist/browser/` 目录下的全部文件。 |
| **单文件 HTML / CDN（`<script>`）** | `dist/browser/washi.min.js` | 暴露全局 `window.Washi`；CDN 版可直接通过 `file://` 打开。 |

---

## 🟢 Node.js / Bun / Deno

### Node.js

WaSHI 原生支持 Node.js 18+ 的标准 ECMAScript Modules（`ESM`）。内置的 HiGHS（默认）与 Pumpkin（`{ solver: "pumpkin" }`）WebAssembly 二进制文件均位于包内 `solvers/` 下，无需额外导入即可直接加载：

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

包根导出（`@ohtaman/washi`）将 `import` 与 `default` 条件解析到 `./dist/lib/washi.js`（`types` 解析到 `./dist/types/index.d.ts`）。该统一 ESM 产物会在运行时自动识别 Node.js 与浏览器环境：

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

如需在交互式浏览器 UI 中将耗时求解放入专用 Web Worker 以避免阻塞界面渲染、支持 `onProgress` 实时重绘以及允许 `AbortSignal` 立即强制终止正在运行的求解，可显式传入 `{ useWorker: true }`（在 Node.js 或不支持浏览器 Web Worker 的环境中传入会报错）：

```typescript
await m.solve({ useWorker: true });
```

#### 自定义 WASM 资源 URL

默认情况下，WaSHI 通过 `import.meta.url` 相对打包产物解析 `solvers/highs.wasm` 与 `solvers/pumpkin.wasm`。它**绝不会**隐式回退到外部公共 CDN（如 `jsDelivr`、`unpkg` 等）。

如果浏览器端从自定义路径托管 `.wasm` 文件，可在全局或每次调用时覆写 URL。对于 HiGHS，`setHighsWasmUrl()`（位于 `@ohtaman/washi/solvers/highs`）与 `{ wasmUrl }` 仅在浏览器中生效（Node.js 下会被忽略）；Pumpkin（`@ohtaman/washi/solvers/pumpkin` 的 `setPumpkinWasmUrl()`）在 Node.js 中还支持 `file://` URL，而 Z3 则使用 `setZ3Assets()` 或 `{ z3JsUrl, z3WasmUrl }`：

```typescript
import { setHighsWasmUrl } from "@ohtaman/washi/solvers/highs";
import { setPumpkinWasmUrl } from "@ohtaman/washi/solvers/pumpkin";
import { setZ3Assets } from "@ohtaman/washi/solvers/z3"; // 可选 Z3 插件

// 方式 A：在求解前全局配置
setHighsWasmUrl("/assets/wasm/highs.wasm");
setPumpkinWasmUrl("/assets/wasm/pumpkin.wasm");
setZ3Assets({ jsUrl: "/assets/z3/z3-built.js", wasmUrl: "/assets/z3/z3-built.wasm" });

// 方式 B：在每次调用 solve / check 时单独配置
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
      "csp": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:"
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
  // 从 npm CDN 加载（自托管时可使用 "./dist/browser/washi.js"，内置 HiGHS 与 Pumpkin）：
  import { Model, expr, maximize } from "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/washi.js";
  // 可选求解器插件：
  // import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/solvers/glpk.js";
  // import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/solvers/z3.js";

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

    <!-- 通过 CDN 加载 WaSHI 核心 + 内置 HiGHS 与 Pumpkin（MIT）（自托管时可使用 "./dist/browser/washi.min.js"） -->
    <script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/washi.min.js"></script>
    <!-- 可选插件（若已加载 window.Washi 则自动注册求解器）： -->
    <!-- <script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/solvers/glpk.min.js"></script> -->
    <!-- <script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/solvers/z3.min.js"></script> -->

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

### 跨源 CDN Worker 引导

在标准的 `http://` 与 `https://` 源下，浏览器会拦截直接调用 `new Worker("https://cdn...")`。WaSHI 会通过轻量级 ES 模块 `Blob` 引导脚本自动桥接跨源 CDN Worker。

### 直接打开本地 `.html` 文件（`file://`）

| 场景 | 行为与前提条件 |
| --- | --- |
| **CDN 脚本** | 从 HTTPS CDN 加载的 `washi.min.js` 已同时包含 HiGHS 与 Pumpkin，双击本地 `.html` 文件（`file://`）即可直接运行，无需本地服务器。 |
| **默认调用线程（`useWorker: false`）** | 在所有来源下（包括 `file://` 页面以及未设置 `allow-same-origin` 的沙箱 `<iframe>`，即 `window.origin === "null"`），WaSHI 默认都在调用线程直接运行 HiGHS 与 Pumpkin。 |
| **自托管 `.wasm` 与 Z3** | 浏览器会拦截 `file://` 下本地 `.wasm` 的 `fetch()` 请求，因此需通过 `http://` 或 `https://` 托管。使用 Z3 还需满足下文的跨源隔离要求。 |
| **单文件离线 HTML + npm 库** | 如需将 `@ohtaman/washi`（HiGHS 与 Pumpkin）及第三方 npm 库打包为可直接在 `file://` 运行、零网络请求的单个 `index.html`，请参考 `washi` 技能中的 [`skills/washi/references/single-html.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/references/single-html.md)。 |

---

## 🔒 离线、内网与严格 CSP 环境部署

WaSHI 绝不会主动联网或回退到公共 CDN。在物理隔离的内网或严格 `CSP` 环境下自托管时，请完成以下三项配置：

### 1. 完整部署 `dist/browser/` 目录

请将 `node_modules/@ohtaman/washi/dist/browser/` 整个目录原样复制到您的静态服务器。当显式传入 `{ useWorker: true }` 时，ESM 模块与传统 `<script>` 版的 `washi.min.js` 均会将 `solvers/highs-worker.js` 与 `solvers/pumpkin-worker.js` 作为 Web Worker 启动。ESM 入口文件与这些 Worker 脚本均会通过相对路径引用 `dist/browser/` 下的带哈希 `*.js` 分块。

| 产物 | `dist/browser/` 下的必需文件 |
| --- | --- |
| **核心** | `washi.js` / `washi.min.js` |
| **内置 HiGHS** | `solvers/highs.js`、`solvers/highs.wasm`、`solvers/highs-worker.js` 及 `solvers/highs-*.js` 分块 |
| **内置 Pumpkin** | `solvers/pumpkin.js`、`solvers/pumpkin.wasm`、`solvers/pumpkin-worker.js` 及 `solvers/pumpkin-*.js` 分块 |
| **可选 GLPK** | `solvers/glpk.js` / `solvers/glpk.min.js` |
| **可选 Z3** | `solvers/z3.js` / `solvers/z3.min.js`、`solvers/z3-built.js`、`solvers/z3-built.wasm` |

### 2. 配置 CSP 指令

| 指令 | 所需配置值 | 作用 |
| --- | --- | --- |
| `script-src` | `'wasm-unsafe-eval'` | 允许编译 WebAssembly 模块。 |
| `worker-src` *（仅 `{ useWorker: true }` 时）* | `'self' blob:` | 可选：仅当显式开启 Web Worker 时需要（同源部署仅 `'self'` 即可；默认的 `useWorker: false` 下可省略或设为 `'none'`）。 |

### 3. 禁用 `fetch()` 的严格 CSP 环境（`connect-src 'none'`） {#csp-fetch-free}

在 **Claude.ai Artifacts**（编辑界面与公开分享链接）、**ChatGPT 内联可视化** 与 **Codex 内联可视化** 等托管 AI 沙箱中，环境允许加载 CDN 脚本（`script-src`），但会通过 `connect-src 'none'` 拦截 `.wasm` 的 `fetch()`，同时通过 `worker-src` 禁止 Web Worker。在此类环境下，默认的 HiGHS 与 Pumpkin 加载器会因尝试 `fetch()` `.wasm` 文件而启动失败（由于默认就在调用线程运行，本身不触发 Web Worker 限制）。

此时只需在首次调用 `solve()`、`check()` 或 `warmup*()` **之前**加载自注册内联 WASM 包（`solvers/highs-inline.js` / `@ohtaman/washi/browser/solvers/highs-inline` 与 `solvers/pumpkin-inline.js` / `@ohtaman/washi/browser/solvers/pumpkin-inline`），无需手写 base64 解码或 binary setter。由于内联包不包含 `import` / `export` 语句，同一文件可同时用于 ESM 与传统 `<script>` 标签，且默认加载器不会引用它们，因此常规打包工具与 Node.js 用户不会承担额外体积：

```html
<!-- 方式 A（推荐）：ESM (<script type="module">) + 默认调用线程执行 -->
<script type="module">
  import { Model, expr, maximize } from "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/washi.js";
  import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/solvers/highs-inline.js";
  import "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/solvers/pumpkin-inline.js";

  const m = new Model("CspFreeExample");
  const x = m.integer("x", { lb: 0 });
  const y = m.integer("y", { lb: 0 });
  m.objective(maximize(expr`30 * ${x} + 50 * ${y}`));
  m.constraint(expr`${x} + 2 * ${y} <= 40`);
  m.constraint(expr`2 * ${x} + ${y} <= 50`);
  await m.solve({ timeLimit: 5 }); // 默认 useWorker: false，在所有受支持的 AI 沙箱中均可稳定运行
</script>

<!-- 方式 B：传统 <script> 标签（动态注入沙箱下请优先使用方式 A） -->
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/washi.min.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/solvers/highs-inline.js"></script>
<script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/solvers/pumpkin-inline.js"></script>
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

| 环境 | `fetch(.wasm)` | `*-inline.js`（默认调用线程） | `{ useWorker: true }` | 推荐方案 |
| --- | :---: | :---: | :---: | --- |
| **Claude.ai Artifacts**（编辑与公开分享链接） | 被拦截 | 可用（ESM 与传统脚本） | 被拦截 | 方式 A（ESM + `*-inline.js`，默认调用线程） |
| **ChatGPT 内联可视化**（`codex-inline-visualization-*`） | 被拦截 | 可用（ESM 稳定；传统脚本冷加载可能竞态） | 被拦截 | 方式 A（ESM + `*-inline.js`，默认调用线程） |
| **Codex 内联可视化**（`codex-sandbox://...`） | 被拦截 | 可用（ESM 与传统脚本） | 被拦截 | 方式 A（ESM + `*-inline.js`，默认调用线程） |
| **Gemini Canvas 与 Google Sites**（一键发布） | 可用 | 可用（ESM 与传统脚本） | 可用 | 方式 A 通用，也支持 `{ useWorker: true }` |
| **Antigravity HTML 工件预览** | 被拦截（屏蔽外部 CDN） | 被拦截（CSP 缺少 `'wasm-unsafe-eval'`） | 被拦截 | 通过本地服务器 + 内置浏览器预览，或在 Chrome/Safari 中打开 `.html` |
| **本地浏览器 `file://`**（Chrome / Safari） | 通过 HTTPS CDN 可用 | 可用（CDN 版或 Vite 离线单文件） | 默认调用线程 | CDN 方式 A，或 [`skills/washi/references/single-html.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/references/single-html.md) |

- **为何优先推荐方式 A（ESM）而非方式 B（传统 `<script>`）**：在会将 HTML 动态注入 DOM 的沙箱（如 ChatGPT 内联可视化）中，传统 `<script src>` 尚未下载完成时后续内联脚本就可能先执行，或错过 `window` 的 `load` 事件；而 ESM `import` 会严格等待所有依赖模块加载完毕后再执行。
- **初始化语义**：请在首次求解器初始化（`solve()`、`check()` 或 `warmup*()`）之前加载 `*-inline.js`。在首次初始化之前，核心包（`washi.js` / `washi.min.js`）与 `*-inline.js` 的加载顺序无关紧要。一旦首次初始化选定了默认 WASM 来源，WaSHI 会锁定该选择并在后续忽略延迟加载的内联包，以确保主线程与 Worker 行为一致。
- **Web Worker 模式**：当开启 `{ useWorker: true }` 时，WaSHI 会在每个 Worker 实例启动时通过 `postMessage` 传递一次内嵌字节，因此 Worker 内也不会调用 `fetch()`（需要允许 `worker-src blob:` 或同源 Worker）。
- **GLPK 与 Z3**：**GLPK**（`solvers/glpk.js`）已内置 WASM，无需 `fetch()`。**Z3** 依赖 `SharedArrayBuffer` 与跨源隔离响应头（见下文）。

> [!TIP]
> **如何在默认调用线程执行与 `{ useWorker: true }` 之间选择**：
> - **保持默认的调用线程执行（`useWorker: false`）**：适用于轻量求解、Node.js CLI/服务端脚本、严格 CSP（`worker-src 'none'`）、托管 AI 沙箱（Claude.ai Artifacts、ChatGPT/Codex 内联可视化）以及 `file://` 页面。主线程求解期间会占用界面线程，且仅支持协作式取消（开始前检查 `signal.aborted` 或在 `onProgress`/Pumpkin 检查点检查），因此请设置合理的 `timeLimit`（例如 `timeLimit: 5`）并在显示加载提示后让出一帧再开始求解。
> - **显式传入 `{ useWorker: true }`**：适用于常规 `http(s):` 交互式 Web 应用、Vite/Next.js、Gemini Canvas 与 Google Sites 中的中长耗时求解。Web Worker 可防止界面卡顿、支持通过 `AbortSignal` 立即终止求解、支持 `onProgress` 实时重绘并隔离求解器崩溃。

### 4. 开启跨源隔离（仅限使用 Z3 时）

HiGHS、Pumpkin 与 GLPK 在普通浏览器上下文中即可运行，无需隔离响应头。Z3 使用基于 `SharedArrayBuffer` 的多线程机制，因此浏览器要求**安全上下文**（`https://` 或 `http://localhost`）。同时还需配置 `Cross-Origin-Opener-Policy` 与 `Cross-Origin-Embedder-Policy` 响应头（`COOP`/`COEP`），详见[跨源隔离配置指南](./cross-origin.md)。
