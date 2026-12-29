# 分解法 (`solveColumnGeneration` & `solveBenders`)

単一の LP / MIP モデルでは変数（列）の候補が多すぎて最初から列挙できない場合や、問題を 2 段階の意思決定に分割できる場合、WaSHI の 2 つの分解メソッドを使えます。

| 手法 | WaSHI API | 向いている問題 |
| :--- | :--- | :--- |
| **列生成法** | [`master.solveColumnGeneration()`](#列生成法-solvecolumngeneration) | パターン・配送ルート・シフト案が多すぎて列挙できない問題（カッティングストック問題、配送計画問題 (VRP)、乗務員スケジューリング）。 |
| **Benders 分解** | [`master.solveBenders()`](#benders-分解-solvebenders) | 2 段階の意思決定（施設配置＋輸送計画）や、候補解が制約に違反したときだけ遅延制約を追加する問題（TSP の部分巡回路除去など）。 |

これら 2 つの機能は `Model` メソッドのほか、スタンドアロン関数 `solveColumnGeneration({ master, ... })` および `solveBenders({ master, ... })` としてもエクスポートされています。

---

## 列生成法 (`solveColumnGeneration`)

列生成法は、変数（列）の数が膨大で、すべての変数を最初から列挙できない線形計画・整数計画を解く手法です。
問題を次の 2 つの部分問題に分けて交互に解きます。

- **制限主問題（RMP）**: 少数の初期列から始めて、反復ごとに列を追加していく主問題 `Model`。
- **価格付け子問題（Pricing Subproblem）**: RMP の LP 双対値を受け取り、目的関数を改善する新しい列を探索する部分問題（WaSHI では `pricing` コールバックとして実装）。

`master.solveColumnGeneration()` は次の手順を繰り返します。

1. RMP の LP 緩和（`master.relax()`）を解き、各制約の **双対値（潜在価格）** を取得します。
2. 取得した双対値（`duals`, `getDual`）を `pricing` コールバックに渡します。
3. 返された各 `ColumnProposal` について、**被約費用**（`reducedCost` 省略時は $\bar{c} = \text{cost} - \sum_i \pi_i a_i$ を自動計算）が `reducedCostTolerance` を超えて目的関数を改善するかを自動で判定します。
4. 許容誤差 $\varepsilon$（`reducedCostTolerance`）に対し、最小化で $\bar{c} < -\varepsilon$（最大化で $\bar{c} > \varepsilon$）となる改善列があれば RMP に追加します。`pricing` が `null` / `[]` を返すか、改善列がなくなるか、`maxIterations` に達するまで反復します。
5. 最後に、`finalizeAsMIP: true`（デフォルト）の場合は集まった全列を含む RMP を整数計画（MIP）として解き直します。

> [!IMPORTANT]
> **前提条件と性質**:
> - **自動 Phase-I 起動**: 初期 RMP が空または実行不能であっても、`solveColumnGeneration()` は一時的なペナルティ付き人工スラック列を自動注入して開始します（`autoPhaseI: true`、`artificialPenalty` で調整可能）。実行可能解へ収束後に人工変数は自動削除され、終了時に人工変数が正のまま残る場合は `"Infeasible"` を返します。初期実行不能で即停止したい場合は `autoPhaseI: false` を指定します。
> - **LP の双対値を返せるソルバーが必須**: HiGHS または GLPK が必要です（Pumpkin・Z3 は非対応）。
> - **Price-and-Branch ヒューリスティック**: `finalizeAsMIP: true` はルートノードの LP 緩和で生成した列プールだけで MIP を解きます。高速で実用的ですが、厳密な Branch-and-Price ではありません。

### 例: 子問題 `Model` で `pricing` を書く

以下のカッティングストック問題では、RMP を 3 つの単純パターンで初期化しています（自動 Phase-I により初期パターン無しで開始することもできます）。価格付け子問題でナップサック問題を解いて有利な切り出しパターンを探します。
被約費用の判定は `solveColumnGeneration()` が自動で行うため、`pricing` 側は子問題の最適パターンをそのまま返すだけで構いません。

```typescript
import { Model, expr, minimize, maximize } from "@ohtaman/washi";

const rollWidth = 100;

// 1. 主問題: 最初は 1 種類だけを切り出す単純なパターンで始める
const master = new Model("CuttingStockMaster");
const pA = master.integer("init_A", { lb: 0 }); // 1 ロールから幅 45 の A を 2 本切り出す
const pB = master.integer("init_B", { lb: 0 }); // 1 ロールから幅 36 の B を 2 本切り出す
const pC = master.integer("init_C", { lb: 0 }); // 1 ロールから幅 16 の C を 6 本切り出す

master.objective(minimize(expr`${pA} + ${pB} + ${pC}`));
const demandA = master.constraint(expr`2 * ${pA} >= 10`, "demand_A");
const demandB = master.constraint(expr`2 * ${pB} >= 14`, "demand_B");
const demandC = master.constraint(expr`6 * ${pC} >= 20`, "demand_C");

// 2. 列生成法を実行
const result = await master.solveColumnGeneration({
  finalizeAsMIP: true,
  pricing: async ({ getDual }) => {
    // 子問題: 双対値の合計が最大になる切り出しパターンを探す
    const sub = new Model("KnapsackPricing");
    const aA = sub.integer("a_A", { lb: 0, ub: 2 });
    const aB = sub.integer("a_B", { lb: 0, ub: 2 });
    const aC = sub.integer("a_C", { lb: 0, ub: 6 });

    const dualA = getDual(demandA);
    const dualB = getDual(demandB);
    const dualC = getDual(demandC);
    sub.objective(maximize(expr`${dualA} * ${aA} + ${dualB} * ${aB} + ${dualC} * ${aC}`));
    sub.constraint(expr`45 * ${aA} + 36 * ${aB} + 16 * ${aC} <= ${rollWidth}`);

    await sub.solve();

    return {
      cost: 1,
      type: "Integer",
      coefficients: {
        demand_A: Math.round(aA.value ?? 0),
        demand_B: Math.round(aB.value ?? 0),
        demand_C: Math.round(aC.value ?? 0),
      },
    };
  },
});

console.log("最小ロール本数:", result.objectiveValue); // 14
console.log("反復回数:", result.iterations);
console.log("追加された列数:", result.columnsAdded);
```

### 例: TypeScript の独自ロジックで `pricing` を書く (`getDual`)

`pricing` の中で必ずしも子問題 `Model` を組む必要はありません。
制約名を渡す `getDual(constraintName)` を使って、動的計画法やループなど任意の TypeScript アルゴリズムで改善列を探索できます。

```typescript
const customResult = await master.solveColumnGeneration({
  maxIterations: 100,
  reducedCostTolerance: 1e-6,
  pricing: ({ getDual }) => {
    const dA = getDual("demand_A");
    const dB = getDual("demand_B");
    const dC = getDual("demand_C");

    // 1 - dualSum < -1e-6 となる有利なパターンを探索
    let bestDualSum = 1 + 1e-6;
    let best: { demand_A: number; demand_B: number; demand_C: number } | null = null;
    for (let aA = 0; 45 * aA <= rollWidth; aA++) {
      for (let aB = 0; 45 * aA + 36 * aB <= rollWidth; aB++) {
        for (let aC = 0; 45 * aA + 36 * aB + 16 * aC <= rollWidth; aC++) {
          const dualSum = dA * aA + dB * aB + dC * aC;
          if (dualSum > bestDualSum) {
            bestDualSum = dualSum;
            best = { demand_A: aA, demand_B: aB, demand_C: aC };
          }
        }
      }
    }
    return best ? { cost: 1, type: "Integer", coefficients: best } : null;
  },
});
```

---

## Benders 分解 (`solveBenders`)

`master.solveBenders(options)` は、第 1 段階の意思決定（主に整数決定）を担う**主問題**と、第 2 段階の運用計画・コスト評価を担う**子問題**に分割したモデルを反復求解します。
各反復で子問題が主問題の候補解を評価し、必要に応じて `solveBenders()` が線形制約（**カット**）を主問題へ追加します。

- **最適性カット（`kind: "optimality"`）**: 子問題は実行可能だが、実際の第 2 段階コストが主問題の補助変数 `theta`（見積もり値）を上回る場合に `theta` の下界を引き締めます（最小化の場合。最大化では上界を引き締めます）。
- **実行可能性カット（`kind: "feasibility"`）**: 子問題が実行不能になる候補解や、部分巡回路など遅延制約に違反する候補解を主問題から除外します。

### 自動カット生成 (`sub.link()`)

`subproblem` から連続 LP の `Model` を返し、子問題の制約を `sub.link(...)` で主問題の変数と結び付けます。
WaSHI が見積もり変数 `theta` の管理・主問題変数の代入・双対値からの**最適性カット**および（子問題が実行不能時の）**自動 Phase-I 実行可能性カット**生成を行い、上下界のギャップが `gapTolerance` 以下になるまで繰り返します。

```typescript
import { Model, expr, minimize } from "@ohtaman/washi";

// 1. 主問題: 工場を開くかどうかの 0-1 決定
const master = new Model("FacilityMaster");
const y1 = master.binary("open_F1");
const y2 = master.binary("open_F2");

// 固定開設コスト（運用コスト見積もり変数 theta と実行可能性カットは自動で追加される）
master.objective(minimize(expr`100 * ${y1} + 120 * ${y2}`));

// 2. 自動 Benders カットで求解
const result = await master.solveBenders({
  gapTolerance: 1e-4,
  subproblem: () => {
    const sub = new Model("DispatchSubproblem");
    const x11 = sub.continuous("x_11", { lb: 0 });
    const x12 = sub.continuous("x_12", { lb: 0 });
    const x13 = sub.continuous("x_13", { lb: 0 });
    const x21 = sub.continuous("x_21", { lb: 0 });
    const x22 = sub.continuous("x_22", { lb: 0 });
    const x23 = sub.continuous("x_23", { lb: 0 });

    sub.objective(
      minimize(
        expr`3 * ${x11} + 4 * ${x12} + 2 * ${x13} + 4 * ${x21} + 2 * ${x22} + 3 * ${x23}`
      )
    );

    sub.constraint(expr`${x11} + ${x21} >= 20`, "demand_C1");
    sub.constraint(expr`${x12} + ${x22} >= 25`, "demand_C2");
    sub.constraint(expr`${x13} + ${x23} >= 30`, "demand_C3");

    // 子問題の輸送量を主問題の y1, y2 にリンク
    sub.link(expr`${x11} + ${x12} + ${x13} <= 50 * ${y1}`);
    sub.link(expr`${x21} + ${x22} + ${x23} <= 60 * ${y2}`);

    return sub;
  },
});

console.log("最小総コスト:", result.objectiveValue); // 390
console.log("追加カット数:", result.cutsAdded);
console.log("主問題の解:", result.values);
```

> [!IMPORTANT]
> **自動 `sub.link()` モードの前提条件**:
> - **最適性カット・Phase-I 実行可能性カットに自動対応**: 主問題の候補解で連続 LP 子問題が実行不能になると、WaSHI は補助 Phase-I 弾性 LP（$\min \sum s_i$）を解いて有効な Benders 実行可能性カットを自動生成します（手動の容量下限ガードは不要です。どの主問題解でも実行不能な場合は正直に `"Infeasible"` を返します）。
> - **`Maximize` や負の子問題コストでは `theta` を明示**: 自動 `theta` は `Minimize`・`lb: 0` 専用です。該当する場合は `master` に適切な上下界の `theta` を追加して目的関数に含め、`{ theta }` を渡してください。主問題と子問題の目的方向（`Minimize` / `Maximize`）は一致させる必要があります。
> - **LP の双対値を返せるソルバーが必須**: 連続 LP 子問題の双対値取得には HiGHS または GLPK が必要です。

### 手動カット生成 (`BendersCut` / 遅延制約)

独自のカット、実行可能性カット、または遅延制約（TSP の部分巡回路除去など）を扱う場合は、`subproblem` コールバックから `BendersCut` オブジェクトまたはその配列を返し、カットが不要（収束）になったら `null` を返します。
最適性カットでは次のいずれかを指定できます：
- `stage2Objective`: **第 2 段階（子問題単体）の目的値** — `solveBenders()` が `context.masterDirectObjective`（`theta` を除いた第 1 段階の目的値）を自動加算して暫定上界／下界を更新します。
- `totalObjective`: **`theta` を除いた第 1 段階の目的値と子問題の実際の目的値の合計**。（後方互換のため従来の `subproblemObjective` も `totalObjective` のエイリアスとして引き続き利用できます。）

```typescript
import { Model, expr, minimize } from "@ohtaman/washi";

const master = new Model("ManualBenders");
const y = master.binary("y");
const theta = master.continuous("theta", { lb: 0 });
master.objective(minimize(expr`40 * ${y} + ${theta}`));

const result = await master.solveBenders({
  theta,
  gapTolerance: 1e-4,
  subproblem: ({ getMasterValue }) => {
    const yVal = getMasterValue(y);
    const estTheta = getMasterValue(theta);

    // y = 0 なら運用コスト 100、y = 1 なら 30
    const actualSubCost = 100 - 70 * yVal;
    if (estTheta < actualSubCost - 1e-4) {
      return {
        kind: "optimality", // 実行可能性カットなら "feasibility"
        constraint: expr`${theta} >= 100 - 70 * ${y}`,
        stage2Objective: actualSubCost,
      };
    }
    return null; // 収束
  },
});

console.log(result.objectiveValue); // 70 (y = 1, theta = 30)
```

---

## 低レベルプリミティブ（自作ループ用）

独自の列生成ループや切除平面（カッティングプレーン）ループを組みたい場合は、次の 4 つのプリミティブを直接使えます。

### 1. 制約の双対値 (`c.dual`)

連続 LP を解いたあと、各制約の双対値（潜在価格）を取得します。

```typescript
import { Model, expr, maximize } from "@ohtaman/washi";

const m = new Model();
const x = m.continuous("x", { lb: 0 });
const y = m.continuous("y", { lb: 0 });

m.objective(maximize(expr`3 * ${x} + 2 * ${y}`));
const c = m.constraint(expr`${x} + ${y} <= 10`, "capacity");
await m.solve();

console.log(c.dual);                     // 双対値 / 潜在価格
console.log(m.solution?.duals.capacity); // 制約名での参照
```

### 2. 連続 LP 緩和 (`m.relax()`)

すべての `Integer` 変数を `[lb, ub]`、`Binary` 変数を `[0, 1]` の連続変数へ一時的に緩和して LP として解き、双対値を取得できるようにします。

```typescript
const status = await m.relax();
console.log("LP 緩和値:", m.objectiveValue);
```

### 3. 変数の動的な追加 (`m.column()`)

新しい変数を作成し、目的関数の係数と既存の名前付き制約への係数を 1 回の呼び出しで登録します。

```typescript
const col = m.column({
  name: "pattern_1",
  type: "Integer", // または "Continuous" / "Binary"
  lb: 0,
  cost: 1, // 目的関数の係数
  coefficients: {
    capacity: 2,
  },
});
```

### 4. 既存制約の係数更新 (`c.addTerm()` / `c.setTerm()`)

既存の線形制約における変数の係数を加算（未登録の変数なら新規追加）または上書きします。

```typescript
const extra = m.continuous("extra", { lb: 0 });
const budget = m.constraint(expr`${x} + ${y} <= 20`, "budget");

budget.addTerm(extra, 5); // 左辺に +5 * extra を追加
budget.setTerm(extra, 0); // 0 を設定すると extra を制約から削除
```

---

## 関連する例題・Tips

- [配送計画問題 (`solveColumnGeneration`)](../examples/vehicle-routing.md)
- [巡回セールスマン問題 (`solveBenders` 遅延部分巡回路除去)](../examples/traveling-salesperson.md)
- [定式化パターン・Tips](./formulation-tips.md#decomposition-tips)
