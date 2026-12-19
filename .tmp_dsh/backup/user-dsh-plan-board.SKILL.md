---
name: plan-board
description: 读写 Obsidian「Oh My Plan Board」计划面板里的每日学习计划（.plan-board/plan.json 与 .plan-board/plans/*.json）。用于：查看或汇报学习计划进度、列出/切换计划、勾选或取消打卡、新增/修改/删除任务、改期、把任务移到另一天、标记暂缓、重排日期、导入导出计划。触发词示例：计划清单、打卡、Day 1、每天任务、今天做什么、学习计划、进度多少、加一条任务、勾选完成、换一份计划、把任务挪到明天。
whenToUse: 用户提到学习计划、打卡、每日任务、Day N 的任务明细，或要求查看/修改计划面板数据时。
---

# Plan Board 计划面板

Obsidian 侧边栏计划插件（id `oh-my-plan-board`）的数据是一份普通 JSON，插件与 CLI 共用。**所有自动化操作走 CLI，不要手改 JSON，也不要把计划写成 Markdown 笔记。**

## 路径

| 项目 | 路径 |
|---|---|
| CLI | `/Users/chou/obsidian_oh_my_plan_board_plugin/cli.mjs`（无依赖，Node ESM） |
| Vault | `/Users/chou/obsidian_study_notes` |
| 默认计划 | `.plan-board/plan.json`（legacy，兼容） |
| 多份计划 | `.plan-board/plans/<计划名>.json`，用 `--plan` 指定 |
| 自动备份 | `.plan-board/.backups/*.bak`（写前生成，保留最近 20 份） |
| 完整命令参考 | `/Users/chou/obsidian_study_notes/tools/plan-board.md` |
| 源码与构建 | `/Users/chou/obsidian_oh_my_plan_board_plugin`（改代码前读 `AGENTS.md`） |

## 硬规则

1. **只走 CLI**。直接改 `.plan-board/*.json` 会和 Obsidian 的写入互相覆盖；CLI 带锁、原子写和自动备份，手改没有。
2. **改前先读**：先 `summary` 或 `show --day N`，确认天数、任务序号和当前完成状态。要精确解析就加 `--json`。
3. **不写 `.obsidian/`**；只读 `.obsidian/plugins/oh-my-plan-board/data.json` 的 `planPath` 用来判断侧边栏当前计划。不新建 Markdown 计划笔记，不混淆 `plan-board-md`（另一个插件，数据不共享）。
4. 文案口径：`required` = 必做，`optional` = 选做/学有余力，`deferred` = 暂缓（单列，不计入当天）。
5. **CLI 不读插件设置**：不写 `--plan` 时固定用 `.plan-board/plan.json`，不是侧边栏下拉框里选中的那份计划。先跑 `plans` 看 `*`，或只读 `data.json` 的 `planPath`，再显式传 `--plan`。
6. **缺失计划会报错**，不会静默新建；只有 `init` / `import` 会创建文件。`--plan` 拼错时修路径，不要靠命令“自动建一份”。
7. **参数是严格的**：拼错（如 `--defered`）会直接报错；日期必须是真实日历日期；`update-item --text` 不能为空。写完用 `show` / `summary --json` 复核实际状态。
8. **写操作已带锁和备份**：同一份计划并行写会被串行化，但仍建议对同一条任务的连续操作串行执行；`delete-day` / `delete-item` / `import` 覆盖前可用 `--dry-run` 预览，误删可从 `.backups` 找回。

## 找计划

```bash
node "$CLI" --vault "$VAULT" plans                 # * 为侧边栏当前计划
node "$CLI" --vault "$VAULT" plans --json
cat "$VAULT/.obsidian/plugins/oh-my-plan-board/data.json"   # 只读，别改
```

## 常用命令

```bash
CLI=/Users/chou/obsidian_oh_my_plan_board_plugin/cli.mjs
VAULT=/Users/chou/obsidian_study_notes

node "$CLI" --vault "$VAULT" summary                 # 总进度 + 每天进度
node "$CLI" --vault "$VAULT" summary --json          # 结构化输出
node "$CLI" --vault "$VAULT" show --day 1            # 某天明细
node "$CLI" --vault "$VAULT" show --day 1 --json
node "$CLI" --vault "$VAULT" --plan .plan-board/plans/cet6.json summary
node "$CLI" --vault "$VAULT" export                  # 完整 JSON
```

`--day` 接受 id、1 起的序号或 `Day 1` 标签；`--item` 只接受 id 或 1 起的序号。`--vault` 也可用环境变量 `OBSIDIAN_VAULT`；`--plan` 必须是 Vault 相对路径且不能跳出 Vault。

## 任务操作（都可加 `--dry-run` 预览、`--json` 拿回执）

| 目的 | 命令 |
|---|---|
| 勾选完成 | `check --day 1 --item 3` |
| 取消勾选 | `uncheck --day 1 --item 3` |
| 切换完成态 | `toggle --day 1 --item 3 [--on\|--off]` |
| 新增任务（必做） | `add-item --day 1 --text "做 3 道极限题"` |
| 新增任务（选做） | `add-item --day 1 --text "整理错题" --kind optional` |
| 新增任务（直接暂缓） | `add-item --day 1 --text "..." --deferred` |
| 改文案/等级/暂缓 | `update-item --day 1 --item 3 --text "..." --kind optional --deferred on` |
| 暂缓 / 恢复 | `defer --day 1 --item 3` / `undefer --day 1 --item 3` |
| 移到另一天 | `move-item --from-day 1 --item 3 --to-day 2` |
| 同一天内调顺序 | `move-item --from-day 1 --item 3 --to-day 1 --position 2` |
| 删除单条任务 | `delete-item --day 1 --item 3` |
| 新增一天 | `add-day --label "Day 21" --date 2026-11-21 --title "回顾"` |
| 改一天（标签/日期/标题） | `update-day --day 2 --date 2026-11-05 --title "改期"` |
| 删除一天 | `delete-day --day 3`（**不可撤销**；侧边栏才二次确认，CLI 直接删） |
| 改计划标题 | `set-title --title "新标题"` |
| 从某天起重排日期 | `reflow --start 2026-11-01` |
| 初始化空计划 | `init --title "标题" --start 2026-11-01 --subtitle "副标题"` |

## 新建 / 导入计划

手写 JSON，然后 `import` 转换（`required` / `optional` 简写**只有 CLI 认识**，直接放进 `.plan-board/` 会被插件读成空 day，下次保存就永久丢失）：

```json
{
  "title": "新计划",
  "startDate": "2026-11-01",
  "days": [
    { "label": "Day 1", "date": "2026-11-01", "required": ["任务 A"], "optional": ["任务 B"] }
  ]
}
```

```bash
node "$CLI" --vault "$VAULT" import --file /path/to/plan.json            # 新建/整份覆盖
node "$CLI" --vault "$VAULT" import --file /path/to/plan.json --merge    # 合并：同 id/label 的整天替换
```

`--merge` 要求目标计划已存在，并且是按天替换、不是追加任务。导入前先 `--dry-run` 看一眼。

## 数据契约（读 `--json` 时用）

```text
Plan { version: 1, title, subtitle?, startDate?, createdAt, updatedAt, days[] }
Day  { id, label, date?, title?, items[] }
Item { id, text, kind: "required"|"optional", done, doneAt?, deferred?, deferredAt? }
```

- `date` 是本地 `YYYY-MM-DD`（不是 UTC）；缺失时按 `startDate` 顺延。有 `startDate` 时不要试图用空日期“移除”某天日期，会被自动补回。
- 进度有两套：`dayProgress` 只算活动任务（暂缓单列），用于当日清单与日历；`planProgress` 的分母包含暂缓，用于总进度环和计划行。
- `daysDone` 只统计「有活动任务且活动任务全部完成」的天。暂缓不参与过期红黄判定，但留在总进度分母里。
- 汇报进度时给两个数字：**全部任务** 和 **仅必做**；有暂缓再单列一条。
- 写命令的 `--json` 回执形如 `{ ok, dryRun, path, message, ... }`，可用于确认实际落盘结果。

## 操作后

- 告诉用户去看侧边栏；如果没刷新，让用户从命令面板执行「重新载入计划文件」。
- Obsidian 没运行时 CLI 照样能改文件，下次打开会读到最新数据。
- 如果 Obsidian 面板拿的是旧数据，保存前会检测到文件已被外部修改，自动重新载入并提示，不会覆盖 CLI 的改动。
- 给用户的回执保持简短：改了什么、第几天第几条、当前两个进度数字。中文用户可见文案，不要 emoji。

## 回滚

```bash
ls -t "$VAULT/.plan-board/.backups" | head          # 最近备份
cp "$VAULT/.plan-board/.backups/<file>.bak" "$VAULT/.plan-board/plan.json"
```

`.` 开头的是真实备份目录，不要把 `.bak` 改名塞进 `plans/` 当计划。

## 排错

| 现象 | 处理 |
|---|---|
| `计划文件不存在` | 路径写错或还没建；先 `plans` 确认，再决定 `init` / `import`，不要猜路径 |
| `未知参数 --xxx` | 参数拼错或该命令不支持；对照本文，别指望 CLI 忽略 |
| `--date 不是合法日期` | 必须是真实存在的 `YYYY-MM-DD`，不是 `2026-13-45` |
| `计划正被另一个进程写入` | 有别的 CLI 在写；等 1–2 秒重试。确认无进程后可删对应 `.lock` |
| 侧边栏没变化 | 等 1–2 秒（外部改动有防抖），不行就「重新载入计划文件」 |
| 面板显示空 day | 大概是把 `required`/`optional` 简写直接写进了 `.plan-board/`，走 `import` 重新导入 |
