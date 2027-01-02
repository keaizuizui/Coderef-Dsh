# 6.7.5 A/B 对照：trustgraph 借鉴四块（规则本体 / PROV / 门三态 / 上下文包）

> 目的：回答「引入 trustgraph 的四块东西，到底值不值、有没有破坏原有行为」。
> 纪律：A、B 用**同一台机器、同一组输入**实跑对比；只报测得到的数字，测不到的（真实模型答对率）明说没测。
> **结论：四块全保留**——注入文本与 6.7.4 逐字一致（0 字节差），事件只增 53 字节/条且回放 0 漂移，扫描候选 0 差异，新增包体积极小、构建 <0.1ms。

## 一、A / B 是什么

| 组 | 版本 | 来源 |
|---|---|---|
| **A（基线）** | 6.7.4（`v6.7.4` tag） | `gh api repos/keaizuizui/Coderef-Dsh/tarball/v6.7.4` 解压出的原样源码 |
| **B（候选）** | 6.7.5 工作副本 | 新增 `rules/ontology.js`、`report/prov.js`、`context/policy-tri.js`、`report/context-bundle.js`、两个脚本与三个测试；`context/index.js` 事件只增两字段；`falsy-scan` 读取本体 |

四块分别对应：

1. **规则本体 v0**（`src/rules/ontology.js`）：版本化登记册（17 条：PARAM/CROSS 5、CHANGE 6、HINT 5、observation 1）+ 与真源交叉校验（防漂移）+ `observed` 观察态门禁。
2. **门三态**（`src/context/policy-tri.js`）：统一 `allowed / filtered / violation`；pre-step 事件只增 `policy` + `determination` 字段。
3. **PROV 映射**（`src/report/prov.js`）：artifacts 的 `provenance` 翻译成 `prov:Entity → wasGeneratedBy(prov:Activity{atTime, wasAssociatedWith(Agent)}) → wasDerivedFrom(源文件+指纹)`。
4. **可携带上下文包**（`src/report/context-bundle.js` + `scripts/context-bundle.mjs`）：`coderef.context-bundle/1`，8 条产物（含 `prov`）+ 规则本体摘要 + `digest`（规范 JSON 的 sha256，可校验篡改）。

## 二、量什么、判据是什么

| 维度 | 指标 | 通过判据 |
|---|---|---|
| 零回归 | 同一输入下 A/B 注入文本是否逐字一致 | 字节差 = 0 |
| 事件成本 | 同一条事件 payload 的 JSON 字节增量 | 可忽略（< 100 B/条）且 replay 0 漂移 |
| falsy 扫描 | 候选数是否一致；直接函数调用耗时差 | 候选完全一致；耗时差在噪声内 |
| 新增能力 | 本体校验耗时、漂移能否检出；bundle 体积/构建耗时/确定性/篡改检出 | 能检出、digest 确定、篡改必失败 |
| 全量回归 | 宿主测试文件/断言数与 6.7.4 基线一致 | 既有失败集合不变，无新增失败 |

## 三、实测结果（单机，Windows + Node 24.22.3）

### 3.1 pre-step 注入文本（6 个场景，A vs B）

场景：相关+证据门槛 none / 相关+sufficient / 相关+insufficient(stale) / 相关+partial / 闲聊无关 / 无用户消息。

| 场景 | A 注入字节 | B 注入字节 | 差 | 文本逐字一致 |
|---|---|---|---|---|
| related-gate-none | 711 | 711 | 0 | ✅ |
| related-gate-sufficient | 597 | 597 | 0 | ✅ |
| related-gate-insufficient-stale | 696 | 696 | 0 | ✅ |
| related-gate-partial | 488 | 488 | 0 | ✅ |
| irrelevant-chat | 0 | 0 | 0 | ✅ |
| no-user-message | 587 | 587 | 0 | ✅ |

**结论：注入文本 0 字节差。** 三态字段、规则本体、PROV、bundle 都不进入模型看到的注入文本。

### 3.2 事件 payload 三态字段与回放

- 6 个场景共 11 条事件（`inject_relevance` + `evidence_gate`）：A 事件合计字节 vs B 事件合计字节，**条均 +53 字节，最大 +55 字节**（如一个 159 B 的 `inject_relevance` 事件 → 214 B）。
- 多出的字段只有两个：`policy`（`"inject_relevance"` / `"evidence_gate"`）+ `determination`（`allowed` / `filtered`）。
- 回放（B 版 `replayEvents`）：
  - A 事件回放：`checked=11, mismatched=0, skipped=0`
  - B 事件回放：`checked=11, mismatched=0, skipped=0`
  - A+B 混合 22 条回放：`checked=22, mismatched=0, skipped=0`

**结论：只增字段，既有字段语义不变；旧事件与新事件均可回放且 0 漂移。**

### 3.3 falsy-scan：A 直扫 vs B 读规则本体

- 夹具（3 个 JS/TS 文件，1 条正例 `opts.limit || 100`、1 条反例 `??`、1 条字符串默认值）：A 候选 1 条、B 候选 1 条，**候选列表逐字一致**；`disabled=false`，B 附 `rule={id:'FALSY-01', status:'observed', kind:'observation'}`。
- 直接函数调用耗时（30 次中位）：A `0.864ms` / B `0.835ms`（差 −0.028ms，噪声内）。
- 工作副本仓库（上限 300 文件，截断）：A 300 文件 / 0 候选，B 300 文件 / 0 候选，**一致**；中位耗时 A `403.9ms` / B `404.4ms`（滚动在噪声内）。
- CLI 文本输出：A 515 B → B 579 B（多一行「规则本体：FALSY-01（kind=observation，status=observed）」）；`--json` 带 `rule` 字段；本体里改成 `deprecated` 时自动停用（`disabled:true`，不扫描）。

**结论：行为等价，多了一个「本体里没登记 / 已弃用就不扫」的治理入口，开销在噪声内。**

### 3.4 规则本体校验（B 新增能力；A 无 `src/rules/ontology.js`）

- 登记 17 条：active 16、observed 1（`FALSY-01`）。
- 与真源交叉校验：通过（`ok:true, count:17, errors:0`）。
- 漂移检出：删掉 `PARAM-EXEC-01` → 报「真源 param-rules.json 有 PARAM-EXEC-01，本体未登记」；把 `FALSY-01` 的 status 写成 `active` → 报「observation 规则不能是 active」。
- 性能：纯函数校验 **0.0101 ms/次**（200 次均值）；CLI `node scripts/rules-ontology.mjs --json` 中位 **68.7ms**（绝大部分是 Node 启动）。
- `isFindingRule('FALSY-01') === false`（观察态不得进 findings/报告/指标）。

### 3.5 上下文包 + PROV（B 新增能力；A 无 `src/report/context-bundle.js`）

- 夹具：`.coderef/report/plain/index.html` + `.coderef/audit_findings_20261230.json`。
- `collectArtifacts` A/B 输出逐字一致（**收集层零回归**）。
- bundle：8 条产物全部带 `prov`（`prov:Entity`）；其中 2 条（`report-plain`、`audit`）有完整 `wasGeneratedBy`（Activity + Agent）与 `wasDerivedFrom`（源文件 + `sha256` 短指纹）；其余 6 条 missing 无血统 → 只有基础 Entity（不编）。
- 体积：`coderef.context-bundle/1` **4986 B**，同一项目的裸 `collectArtifacts` JSON 5273 B → bundle 挑字段后**反而小 287 B**（不是膨胀）。
- 性能：`buildContextBundle` 中位 **0.0906ms**；collect 3.6ms；CLI `context-bundle.mjs` 中位 **90.1ms**（含 Node 启动）。
- 确定性与校验：同输入两次构建 digest 完全相同；`sha256:<64hex>`；`verifyBundleDigest` 通过；篡改任一字段后校验失败（`false`）。
- CLI：默认只打 stdout（不写盘）；`--out <file>` 才写文件；根缺失 exit 2；`--out` 后仍做自校验并打印 `digest=...（自校验=通过）`。

### 3.6 全量回归

宿主侧全量 `node test/run-all.mjs`（6.7.5）：**202 个文件、3267 项断言**（PASS 197 / FAIL 4 项 Windows 既有失败，与 6.7.4 基线一致 / SKIP 1）。相对 6.7.4 基线（199 文件 / 3247 断言）：新增测试文件 3 个（`rules-ontology` 6、`policy-tri` 4、`context-bundle` 5 项）；`falsy-scan` 6→7（规则本体门禁）；`docs-claims` 18→19（第 18 条 claim）；`python-resolver` 210→213（环境项，非本版改动）。既有失败集合不变。

## 四、逐块判读：「效果好的保留」保留了什么

| 块 | 判读 | 理由 |
|---|---|---|
| 门三态（事件增 `policy`/`determination`） | **保留** | 注入文本 0 字节差；事件条均 +53 B；replay 全 0 漂移；不改变任何门既有判定 |
| 规则本体 + falsy-scan 读本体 | **保留** | 候选 0 差异、耗时在噪声内；新增漂移检出（真源一边改了本体没跟就红）与 deprecated 自动停用；校验 0.01ms |
| PROV 映射 + 上下文包（opt-in） | **保留** | 不进注入 / UI / 判定路径；bundle 比裸 JSON 还小 287 B；构建 0.09ms；digest 确定、篡改必败 |
| 观察态 `FALSY-01` 绑定本体 | **保留** | 仍在观察态（不 active、不进 findings）；本体校验强制正/反例 + scanner |

**没有需要回退的块。** 所有新增都停留在「只读 / 可校验 / opt-in」一侧：不改变模型看到的上下文，不改变任何判定与工具面。

## 五、复跑方式与边界

```bash
# A 基线（6.7.4 源码）
gh api repos/keaizuizui/Coderef-Dsh/tarball/v6.7.4 | tar -xz -C <目录>
# B：当前工作副本

# 单元测试（B）
cd coderef-dsh
node test/rules-ontology.mjs   # 6 项
node test/policy-tri.mjs       # 4 项
node test/context-bundle.mjs   # 5 项
node test/falsy-scan.mjs       # 6 项
```

边界与诚实说明：

- 本次 A/B 是**确定性对比**（固定输入、固定快照），不是真实模型答对率实验；真实模型端到端成本/正确率本轮未测。
- 数字来自单机单次（耗时项取多次中位）；毫秒级 CPU 数字随机器/负载波动，重点看「量级」与「0 差异/0 漂移」。
- 上下文包目前是**导出工具（CLI 函数）**，未接 UI、未入注入、未做自动落盘；是否成为常驻 feed 由后续版本按需决定。
