# references 索引：先读哪篇

`SKILL.md` 只做路由，正文在这里。**按顺序读，不要一次全读**——每篇都是独立主题，
全读等于把上下文预算一次花光。

## 查找顺序

1. 先读 `rules.md`（不可跳过）：编号规则、术语人话对照、拒绝理由怎么读。
2. 再按路由读一篇：
   - 审计 / 图谱 / 架构 → `probe.md`
   - 治理立项 → `governance.md`
   - 创新沉淀 → `asset.md`
3. 只有确实要动状态（立项、签字、复刻、落盘草稿）时才读 `governance.md` 或
   `asset.md` 的「谁有权」段。

## 文件职责

| 文件 | 回答什么 | 不该用它回答 |
|---|---|---|
| `rules.md` | 编号含义（`CHANGE-0n` / `L0-*` / `PARAM-*` / `CROSS-*`）、术语对照 | 具体怎么审计 |
| `probe.md` | 三个只读诊断路由的入口、出口、常见误判 | 怎么推进治理阶段 |
| `governance.md` | 五阶段、确认门、谁能推进 | 架构诊断口径 |
| `asset.md` | 资产门槛（≥2 处采用 + 证据）、复刻签名 | 单文件代码风格 |

## 维护纪律

- 改编号含义只能改 `rules.md` 一处，其它文件按编号引用，不复制解释。
- 新增一篇 reference 会进 `skills/manifest.json`；改了内容必须运行
  `node scripts/install-skills.mjs --write-manifest` 重算 sha256。
