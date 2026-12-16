# 治理：阶段机与签字

## 什么时候进

只有用户明确说要「成批修 / 立个项」才进 `coderef_gov_start`。单步推进不需要额外
确认（默认 `confirm=auto` 本就不拦单步）。

## 五阶段（不可跳级）

1. 捋管线
2. 定标
3. 照管线治理
4. 验通推进
5. 周期体检

两条不变量：**不可跳级**、**未确认不得进下一阶段**。状态由宿主持有，问进度用
`coderef_gov_workspace`，别凭记忆复述。

## 谁能推进

- 状态变更必须人签字：`coderef_gov_transition` 需要 `coderef_gov_confirm` 的确认记录；
  拿不到就停下来说清缺什么。
- `confirm=cutoff`（默认 auto）下 AI 可以自己推进，但每次推进都留记录；
  `confirm=review` / `strict` 下必须人签。
- `coderef_gov_pipeline` 不暴露给模型：批量自动化超出模型可见工具的职责。

## 不要做的事

- 不要替用户解释「为什么必须签字」——那是制度不是障碍，照实说缺什么即可。
- 不要在没立项的情况下连续改多个文件：那正是 `CHANGE-0n` 会拦的形状。
- 不要把 `quarantine` / `degraded` 说成「已完成」。
