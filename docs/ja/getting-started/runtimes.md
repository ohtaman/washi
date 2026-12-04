# ランタイム環境とデプロイ構成

WaSHI は WebAssembly ソルバーを同梱しており、JavaScript / TypeScript の多様なランタイムや配信形態でそのまま動作します。Node.js・Bun・Deno からモダンバンドラー、静的ホスティング、クラシック `<script>` タグ、オフライン WebView アプリまで幅広く対応します。

| 対象環境 | エントリーポイント | Worker・ヘッダーの要点 |
| --- | --- | --- |
| **Node.js（v18+）・Bun・Deno** | `@ohtaman/washi`（Deno は `npm:@ohtaman/washi`） | パッケージ内の `.wasm` を直接読み込みます。HTTP ヘッダー不要。 |
| **Vite・Next.js・Webpack・Rollup** | `@ohtaman/washi` | HiGHS と Pumpkin は標準で呼び出し元スレッド（`useWorker: false`）上で実行されます。バックグラウンド実行には `{ useWorker: true }` を指定してください。 |
| **Tauri・Capacitor・PWA** | `@ohtaman/washi`（標準の Vite ビルド） | オフライン動作。Content Security Policy（`CSP`）の `script-src` に `'wasm-unsafe-eval'` を指定します（`{ useWorker: true }` を使う場合は `worker-src 'self' blob:` も必要）。 |
| **ブラウザ ESM（`<script type="module">`）** | `dist/browser/washi.js` | セルフホスト時は `dist/browser/` 配下のファイル一式をそのまま配置します。 |
| **単一 HTML / CDN（`<script>`）** | `dist/browser/washi.min.js` | `window.Washi` を公開します。CDN 版は `file://` でも直接実行できます。 |

---

## 🟢 Node.js / Bun / Deno

### Node.js

WaSHI は Node.js 18+ の標準 ECMAScript Modules（`ESM`）に対応しています。同梱されている HiGHS（デフォルト）と Pumpkin（`{ solver: "pumpkin" }`）の WebAssembly バイナリは、追加インポートなしでパッケージ内（`solvers/` 配下）から直接読み込まれます：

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

TypeScript ファイルは `tsx`（ビルド後の `.js` は `node`）で実行できます：

```bash
npx tsx app.ts
```

### Bun & Deno

```bash
# Bun
bun add @ohtaman/washi
bun run app.ts
```

Deno（v1.30+）では `npm:` 指定子を使って読み込めます：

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

## 🌐 バンドラーと静的ホスティング（Vite・Next.js・Webpack・Rollup）

### モダンバンドラーと静的サイト配信

パッケージのルートエクスポート（`@ohtaman/washi`）は、`import`・`default` 条件で `./dist/lib/washi.js` に、`types` 条件で `./dist/types/index.d.ts` に解決されます。この統一 ESM バンドルが、実行時に Node.js とブラウザ環境を自動判別します：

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

モデラー（JS/TS）と同梱ソルバー（WebAssembly）がすべてクライアント内で完結するため、`vite build` の静的成果物をバックエンド不要で GitHub Pages・Cloudflare Pages・Vercel・Netlify へそのまま配信できます。HiGHS・Pumpkin・GLPK は特別な HTTP ヘッダー不要です（Z3 の要件は後述の「オフライン・イントラネット・厳格な CSP 環境での運用」を参照）。

#### 既定の呼び出し元スレッド実行と Web Worker のオプトイン

ブラウザ・Node.js の双方で、**HiGHS** と **Pumpkin** は既定で呼び出し元スレッド上（`useWorker: false`）で実行されます。そのため、厳格な CSP（`worker-src 'none'`）、`file://`、サンドボックス化された iframe でも設定なしで `LP`・`MIP`・`QP`・`CP` をそのまま解けます。

インタラクティブな Web UI で長時間の求解による画面フリーズを防ぎたい場合や、求解途中の `AbortSignal` 即時強制終了・`onProgress` リアルタイム描画を有効にしたい場合は `{ useWorker: true }` を指定してブラウザ Web Worker を有効化します（Node.js や Web Worker 非対応環境で指定するとエラーになります）：

```typescript
await m.solve({ useWorker: true });
```

#### WASM アセット URL のカスタマイズ

デフォルトでは、`import.meta.url` を使ってバンドルからの相対パスで `solvers/highs.wasm` と `solvers/pumpkin.wasm` を解決します。外部 CDN（`jsDelivr` や `unpkg` など）へ暗黙的にフォールバックすることは一切ありません。

ブラウザ配信でカスタムパスから `.wasm` を読み込む場合は、グローバルまたは呼び出しごとに URL を上書きできます。HiGHS の `setHighsWasmUrl()`（`@ohtaman/washi/solvers/highs`）と `{ wasmUrl }` はブラウザ専用で Node.js では無視されます。Pumpkin（`@ohtaman/washi/solvers/pumpkin` の `setPumpkinWasmUrl()`）は Node.js で `file://` URL にも対応し、Z3 では `setZ3Assets()` または `{ z3JsUrl, z3WasmUrl }` を使います：

```typescript
import { setHighsWasmUrl } from "@ohtaman/washi/solvers/highs";
import { setPumpkinWasmUrl } from "@ohtaman/washi/solvers/pumpkin";
import { setZ3Assets } from "@ohtaman/washi/solvers/z3"; // オプションの Z3 プラグイン

// 方法 A: 求解前にグローバル設定
setHighsWasmUrl("/assets/wasm/highs.wasm");
setPumpkinWasmUrl("/assets/wasm/pumpkin.wasm");
setZ3Assets({ jsUrl: "/assets/z3/z3-built.js", wasmUrl: "/assets/z3/z3-built.wasm" });

// 方法 B: solve / check 呼び出しごとに指定
await m.solve({ wasmUrl: "/assets/wasm/highs.wasm" });
// Z3 の場合: await m.check({ solver: "z3", z3JsUrl: "...", z3WasmUrl: "..." });
```

### Next.js & サーバーサイドレンダリング（SSR）

Next.js の App Router / Pages Router では、サーバー側（Server Actions・API Routes）とクライアント側（`"use client"` コンポーネント）の両方で WaSHI を実行できます。以下はクライアントコンポーネントの例です：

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

### デスクトップ・モバイル WebView アプリ（Tauri / Capacitor / PWA）

標準の Vite フロントエンド構成のまま、**HiGHS** と **Pumpkin** を静的アセットとして同梱し、オフラインで実行できます。Tauri（`tauri://localhost` / `http://tauri.localhost`）、Capacitor のモバイル WebView、オフライン PWA でそのまま動作します。

`tauri.conf.json` では、既定のメインスレッド実行なら `script-src` に `'wasm-unsafe-eval'` を含めるだけでよく、`worker-src` は不要です。`{ useWorker: true }` を有効にする場合は `worker-src 'self' blob:` を追加してください（各ディレクティブの詳細は後述の CSP 表を参照）：

```json
{
  "app": {
    "security": {
      "csp": "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:"
    }
  }
}
```

WebView 環境では、Z3 の [Cross-Origin Isolation](./cross-origin.md) 要件を避けられる同梱の HiGHS・Pumpkin の利用を推奨します。

---

## 📦 ブラウザ ESM（`<script type="module">`）

ビルドツールを使わずに、セルフホストの静的サーバーや npm CDN からブラウザ向け ESM バンドルを直接インポートできます：

```html
<script type="module">
  // npm CDN からの読み込み（セルフホスト時は "./dist/browser/washi.js" 等。HiGHS・Pumpkin を同梱）:
  import { Model, expr, maximize } from "https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/washi.js";
  // オプションのソルバープラグイン:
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

## 🟨 クラシック `<script>` タグ（IIFE / 単一 HTML / CDN）

単一 HTML ファイルや CodePen・JSFiddle では、クラシック `<script>` タグで `washi.min.js` を読み込みます。この即時実行関数式（`IIFE`）バンドルは、コア API をグローバルオブジェクト `window.Washi` として公開します：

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

    <!-- CDN からの WaSHI コア + 同梱 HiGHS・Pumpkin（MIT）読み込み（セルフホスト時は "./dist/browser/washi.min.js" 等） -->
    <script src="https://cdn.jsdelivr.net/npm/@ohtaman/washi/dist/browser/washi.min.js"></script>
    <!-- オプションプラグイン（window.Washi が読み込み済みならソルバーを自動登録）: -->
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

### クロスオリジン CDN での Worker 起動

通常の `http://`・`https://` オリジンでは、クロスオリジン URL を直接指定した `new Worker("https://cdn...")` はブロックされます。WaSHI は ES モジュールを読み込む軽量な `Blob` URL を仲介して、クロスオリジン CDN の Worker を自動起動します。

### ローカル `.html` ファイルの直接起動（`file://`）

| シナリオ | 動作と前提条件 |
| --- | --- |
| **CDN スクリプト** | HTTPS CDN から読み込む `washi.min.js` には HiGHS と Pumpkin の両方が含まれており、ローカル `.html` ファイルをダブルクリックして `file://` で開くだけで、サーバーなしに動作します。 |
| **呼び出し元スレッドが既定（`useWorker: false`）** | `file://` ページや `allow-same-origin` なしのサンドボックス `<iframe>`（`window.origin === "null"`）を含むすべてのオリジンで、HiGHS と Pumpkin は既定でメインスレッド実行されます。 |
| **セルフホスト `.wasm` と Z3** | ローカル `.wasm` をセルフホストする場合、`file://` では `fetch()` がブロックされるため `http://` または `https://` で配信する必要があります。Z3 には後述の Cross-Origin Isolation 要件も必要です。 |
| **単一オフライン HTML + npm ライブラリ** | `@ohtaman/washi`（HiGHS・Pumpkin）とサードパーティ npm ライブラリを 1 つのゼロネットワーク `index.html`（`file://` 対応）にまとめる場合は、`washi` スキル内の [`skills/washi/references/single-html.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/references/single-html.md) を参照してください。 |

---

## 🔒 オフライン・イントラネット・厳格な CSP 環境での運用

WaSHI は外部 CDN への暗黙的な通信を行いません。閉域網や厳格な `CSP` 環境でセルフホストする場合は、次の 3 点を設定します：

### 1. `dist/browser/` ディレクトリをそのまま配置する

`node_modules/@ohtaman/washi/dist/browser/` をディレクトリ構造ごと同一オリジンへ配置してください。`{ useWorker: true }` を指定した場合、ESM バンドルとクラシック `<script>` 向け `washi.min.js` のいずれも `solvers/highs-worker.js`・`solvers/pumpkin-worker.js` を Web Worker として起動します。ESM エントリーポイントとこれらの Worker スクリプトは、`dist/browser/` 配下のハッシュ付き `*.js` チャンクを相対パスで参照します。

| バンドル | `dist/browser/` 配下の必要ファイル |
| --- | --- |
| **コア** | `washi.js` / `washi.min.js` |
| **同梱 HiGHS** | `solvers/highs.js`、`solvers/highs.wasm`、`solvers/highs-worker.js`、`solvers/highs-*.js` チャンク |
| **同梱 Pumpkin** | `solvers/pumpkin.js`、`solvers/pumpkin.wasm`、`solvers/pumpkin-worker.js`、`solvers/pumpkin-*.js` チャンク |
| **オプション GLPK** | `solvers/glpk.js` / `solvers/glpk.min.js` |
| **オプション Z3** | `solvers/z3.js` / `solvers/z3.min.js`、`solvers/z3-built.js`、`solvers/z3-built.wasm` |

### 2. CSP ディレクティブを設定する

| ディレクティブ | 必要な設定値 | 用途 |
| --- | --- | --- |
| `script-src` | `'wasm-unsafe-eval'` | WebAssembly モジュールのコンパイルを許可する。 |
| `worker-src` *(`{ useWorker: true }` 指定時のみ)* | `'self' blob:` | オプション：Web Worker を有効化する場合に必要（同一オリジン配信時は `'self'` のみで動作。既定の `useWorker: false` では不要／`'none'` でも可）。 |

### 3. `fetch()` がブロックされる厳格な CSP 環境（`connect-src 'none'`） {#csp-fetch-free}

**Claude.ai Artifacts**（編集画面および公開共有リンク）、**ChatGPT インライン可視化**、**Codex インライン可視化**などのホスト型 AI サンドボックスでは、CDN からのスクリプト読み込み（`script-src`）は許可される一方、`.wasm` の `fetch()`（`connect-src 'none'`）と Web Worker（`worker-src`）がブロックされます。この環境では、デフォルトの HiGHS / Pumpkin ローダーが `.wasm` の取得に `fetch()` を使うため初期化に失敗します（実行自体は既定でメインスレッドのため Worker 制限には抵触しません）。

この場合は、自己登録型のインライン WASM パック（`solvers/highs-inline.js` / `@ohtaman/washi/browser/solvers/highs-inline`、および `solvers/pumpkin-inline.js` / `@ohtaman/washi/browser/solvers/pumpkin-inline`）を最初の `solve()`・`check()`・`warmup*()` の**前に**読み込んでください。手動の base64 デコードや setter 呼び出しは不要です。各インラインパックには `import` / `export` が含まれないため、同一ファイルを ESM と通常の `<script>` タグの両方でそのまま利用でき、通常のバンドラーや Node.js 利用者のバンドルサイズも増えません：

```html
<!-- 方法 A（推奨）: ESM (<script type="module">) + 既定のメインスレッド実行 -->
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
  await m.solve({ timeLimit: 5 }); // 対応する全 AI サンドボックスで動作（既定で useWorker: false）
</script>

<!-- 方法 B: 通常の <script> タグ（動的注入されるサンドボックスでは方法 A を優先） -->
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
    await m.solve({ timeLimit: 5 }); // fetch() なし・Blob URL なし・Worker なし
  })();
</script>
```

#### ホスト型 AI サンドボックス互換性（実機確認済み）

| 環境 | `fetch(.wasm)` | `*-inline.js`（既定のメインスレッド） | `{ useWorker: true }` | 推奨構成 |
| --- | :---: | :---: | :---: | --- |
| **Claude.ai Artifacts**（編集・公開リンク） | 不可 | 動作（ESM・Classic 両対応） | 不可 | 方法 A（ESM + `*-inline.js`、既定のメインスレッド） |
| **ChatGPT インライン可視化**（`codex-inline-visualization-*`） | 不可 | 動作（ESM 安定・Classic は初回競合あり） | 不可 | 方法 A（ESM + `*-inline.js`、既定のメインスレッド） |
| **Codex インライン可視化**（`codex-sandbox://...`） | 不可 | 動作（ESM・Classic 両対応） | 不可 | 方法 A（ESM + `*-inline.js`、既定のメインスレッド） |
| **Gemini Canvas / Google Sites**（ワンクリック公開） | 動作 | 動作（ESM・Classic 両対応） | 動作 | 方法 A は共通動作・`{ useWorker: true }` も利用可 |
| **Antigravity HTML アーティファクトプレビュー** | 不可（CDN 遮断） | 不可（CSP に `'wasm-unsafe-eval'` なし） | 不可 | ローカルサーバー＋内蔵ブラウザ、または Chrome/Safari で `.html` を開く |
| **ローカルブラウザ `file://`**（Chrome / Safari） | HTTPS CDN 経由で動作 | 動作（CDN 版 / Vite オフライン版） | 既定メインスレッド | CDN 方法 A、または [`skills/washi/references/single-html.md`](https://github.com/ohtaman/washi/blob/main/skills/washi/references/single-html.md) |

- **方法 A（ESM）を方法 B（通常 `<script>`）より推奨する理由**: HTML を動的に DOM へ注入するサンドボックス（ChatGPT インライン可視化など）では、外部 `<script src>` のダウンロード完了前に後続のインライン `<script>` が実行されたり、`window` の `load` イベントを逃したりすることがあります。ESM の `import` はすべての依存モジュールの読み込み完了を待ってから実行されるため安定します。
- **初期化セマンティクス**: 最初のソルバー初期化（`solve()`・`check()`・`warmup*()`）より前に `*-inline.js` を読み込んでください。初回初期化前であれば、コア（`washi.js` / `washi.min.js`）と `*-inline.js` の読み込み順序は問いません。一度既定の WASM ソースが確定するとその選択が固定され、後から読み込んだパックへの動的切り替えは行われません（メインスレッドと Worker の挙動を一致させるため）。
- **Web Worker モードの動作**: `{ useWorker: true }` を有効にした場合、埋め込み済みバイト列は Worker インスタンスごとに 1 回だけ `postMessage` で渡されるため、Worker 側でも `fetch()` は発生しません（`worker-src blob:` または同一オリジン Worker が必要）。
- **GLPK と Z3**: **GLPK**（`solvers/glpk.js`）はすでに WASM を内蔵しており `fetch()` 不要で動作します。**Z3** は `SharedArrayBuffer` と Cross-Origin Isolation ヘッダー（次項）が必要です。

> [!TIP]
> **既定のメインスレッド実行と `{ useWorker: true }` の使い分け**:
> - **既定の呼び出し元スレッド実行（`useWorker: false`）をそのまま使う場面**: 軽量な求解、Node.js の CLI・サーバー処理、厳格な CSP（`worker-src 'none'`）、ホスト型 AI サンドボックス（Claude.ai Artifacts、ChatGPT/Codex インライン可視化）、`file://` 直開き。メインスレッド実行中は画面描画やクリックがブロックされ、途中キャンセルは協調的（開始前の `signal.aborted` または `onProgress` / Pumpkin チェックポイント）に限られるため、妥当な `timeLimit`（例：`timeLimit: 5`）を指定し、スピナー表示後に 1 フレーム譲ってから求解を開始してください。
> - **`{ useWorker: true }` をオプトインする場面**: 通常の `http(s):` Web アプリ・Vite/Next.js・Gemini Canvas・Google Sites で比較的重い最適化を扱うとき。Worker 実行により UI フリーズを防ぎ、`AbortSignal` による即時強制終了、`onProgress` のリアルタイム再描画、クラッシュ隔離が有効になります。

### 4. Cross-Origin Isolation を有効化する（Z3 利用時のみ）

HiGHS・Pumpkin・GLPK は通常のブラウザ環境で Cross-Origin Isolation ヘッダーなしに動作します。Z3 は `SharedArrayBuffer` を用いたマルチスレッド実行を行うため、**セキュアコンテキスト**（`https://` または `http://localhost`）が必要です。あわせて `Cross-Origin-Opener-Policy` と `Cross-Origin-Embedder-Policy` ヘッダー（`COOP`/`COEP`）も設定してください。詳細は [Cross-Origin Isolation 設定](./cross-origin.md) を参照してください。
