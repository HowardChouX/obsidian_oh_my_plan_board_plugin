# AGENTS.md

Obsidian 插件「Oh My Plan Board」：侧边栏按天展示计划清单，支持多份计划、日历视图、进度环，数据是一份普通 JSON，插件与 `cli.mjs` 共用。

## 常用命令

```bash
npm install                 # 首次
npm run check               # tsc --noEmit，唯一的静态检查
npm run build               # check + esbuild production → main.js（根目录，勿手改）
node esbuild.config.mjs     # 开发期 watch（带 inline sourcemap，不压缩）
./install-to-vault.sh [vault]   # 先 build，再复制 main.js/manifest.json/styles.css 到 <vault>/.obsidian/plugins/oh-my-plan-board
```

`install-to-vault.sh` 默认 vault 为 `/Users/chou/obsidian_study_notes`。安装后需在 Obsidian「第三方插件」中启用（id `oh-my-plan-board`）。

CLI（无依赖，Node ESM）：

```bash
node cli.mjs --vault <vault> [--plan .plan-board/plan.json] <命令>
node cli.mjs --vault <vault> summary --json
```

命令：`summary` `show` `plans` `init` `add-day` `add-item` `update-item` `update-day` `move-item` `toggle` `check` `uncheck` `defer` `undefer` `delete-item` `delete-day` `set-title` `reflow --start` `import --file [--merge]` `export` `refresh` `version` `help`。`--vault` 也可用环境变量 `OBSIDIAN_VAULT`；`--plan` 必须是 Vault 相对路径且不能跳出 Vault。`--day` 接受 id、1 起的序号或 `Day 1` 标签；`--item` 只接受 id 或 1 起的序号。`--json` 返回机器可读回执，`--dry-run` 只预览；除 `--vault` / `--plan` 外，参数按命令白名单校验，拼错会报错。

## 目录

| 路径 | 作用 |
| --- | --- |
| `src/main.ts` | 插件入口：注册视图/命令/设置页、`window.planBoard` API、多计划 store 缓存、Vault 文件监听、CLI `.refresh` 信号监听（含桌面端 `fs.watch` 兜底） |
| `src/view.ts` | 唯一视图（`plan-board-view`），手写 DOM 渲染：头部、进度卡、月历、当日清单、保存链、外部改动冲突提示 |
| `src/model.ts` | 数据模型、进度计算、`normalisePlan`（容错入口）、日期/ID 工具 |
| `src/plans.ts` | 计划文件发现（legacy + `plans/` 目录）、标题转文件名、新建计划骨架、`.refresh` 信号路径常量 |
| `src/store.ts` | 单个计划文件的读写与缓存、自动建目录、串行化写入、mtime/size 冲突检测 |
| `src/calendar.ts` | 42 格月历（周一开头）、ISO 日期解析与增减，无 Svelte/moment |
| `src/new-plan-modal.ts` | 新建计划弹窗（标题 + 起止日期日历选择器） |
| `src/settings.ts` | 设置项只有 `planPath`；设置页含「初始化计划文件」 |
| `cli.mjs` | 独立 CLI，自带一份与 `model.ts` 平行的规范化逻辑（见「坑」） |
| `styles.css` | 全部样式，`pb-` 前缀，只用 Obsidian CSS 变量 |
| `main.js` | esbuild 产物，Obsidian 实际加载的文件，禁止手改 |
| `_ref/` | 上游参考项目完整 checkout（calendar-ui / checklist-plugin / progress-bar），只读，不参与构建或类型检查 |
| `_preview/` | 设计预览（HTML/PNG），不参与构建或类型检查 |
| `seed-20day.json` | 导入用示例数据（`required`/`optional` 简写数组） |

## 数据契约

- 目录固定为 Vault 下的 `.plan-board/`。默认/legacy：`.plan-board/plan.json`；新计划：`.plan-board/plans/<标题>.json`（标题中的 `\ / : * ? " < > |` 替换为 `-`，截断 60 字符，重名加 `(2)` 后缀）。
- `.plan-board/.backups/` 存 CLI 写前自动备份（`<rel>.<timestamp>.bak`，每个计划保留 20 份）。它不是计划文件：插件监听计划只认 `.json`（另单独监听 `.refresh` 信号），`plans` 命令也只扫 `plans/`；不要把它当计划导入或手动改名塞进 `plans/`。
- `.plan-board/.refresh` 是 CLI 写成功后的刷新信号（内容为时间戳 + pid），不是计划文件；插件只把它当触发事件，`plans` / `listPlanOptions` 都不会列出它。不要删除它来「关闭自动刷新」——删了下次写命令还会生成。
- `settings.planPath` 指向「当前计划」；视图下拉框可在「全部计划」与单份计划间筛选，但列表始终来自 `listPlanOptions()`（legacy 文件 + `plans/` 下所有 `*.json` + 当前路径）。
- Plan：`{ version: 1, title, subtitle?, startDate?, createdAt, updatedAt, days[] }`；Day：`{ id, label, date?, title?, items[] }`；Item：`{ id, text, kind: "required"|"optional", done, doneAt?, deferred?, deferredAt? }`。UI 文案：`required`=必做，`optional`=选做，`deferred: true`=暂缓。
- `date` 为本地 `YYYY-MM-DD`（不是 UTC）；缺失时按 `startDate` 顺延；`doneAt`/`createdAt`/`deferredAt` 为 ISO 时间戳。
- `normalisePlan` 是容错层：补 id（重复则加后缀）、补 label、把字符串 item 升级为对象、`kind` 非 `optional` 一律 `required`、保留 `deferred`/`deferredAt`（也接受 `kind: "deferred"`）。插件侧与 CLI 侧各有一份，改动时必须同步。
- 进度分两套：`dayProgress` 只算活动任务（暂缓单列 `deferred` 计数），用于当日清单与日历状态；`planProgress` 的分母包含暂缓，用于总进度环和计划行。`daysDone` 只统计「有活动任务且活动任务全完成」的 day。暂缓不参与过期红黄判定，但会留在总进度分母里；顶栏「暂缓」环只显示暂缓总数，不设分母/占比。
- 新建计划天数 = 起止日期含首尾，`buildPlan` 夹在 1–366 天。

## 运行时机制

- `PlanStore` 按路径缓存；`load(force)` 决定是否重读。`main.ts` 用 `stores: Map` 为每份计划复用 store。
- 保存：`view.save()` 先 `plugin.markWrite()` 再走 `saveChain` 串行写入，失败弹 `Notice`；`store.save()` 统一写 2 空格缩进 + 末尾换行，并刷新 `updatedAt`。
- 冲突检测：`PlanStore` 在 `load` 时记录文件 `mtime + size`，`save` 前重新 stat；不一致时抛 `ExternalModificationError`、清空缓存，视图捕获后提示「已被外部修改」并 `reload(true)`。`mutate()` 先 `load(true)` 再写，天然通过检查。改保存逻辑时不要绕过 `loadedSignature`。
- CLI 刷新信号：CLI 每次成功写入（`finish` → `writePlan`）后更新 `.plan-board/.refresh`；`refresh` 命令可单独补发。插件同时用 vault 事件和桌面端 `fs.watch(.plan-board)` 监听该文件名，命中后置 `pendingForceRefresh`，经同一个 180ms 防抖走 `flushPendingRefresh`，**跳过 mtime/size 比对**直接 `refreshViews(true)`。`fs.watch` 兜底是因为 Obsidian 不保证为隐藏目录发 vault 事件。
- 外部改动：监听 vault `modify|create|delete`，只认 `.plan-board/` 下的 `.json`；事件只记路径，180ms 防抖；若距本插件上次写入不足 800ms 则推迟到窗口结束后再判断。到点后逐个比对 store 的 `loadedSignature`（mtime + size）：自身写入会匹配、不重复刷新；外部改动不匹配才 `refreshViews(true)`。`flushPendingRefresh` 优先处理 force 信号，再走签名比对。
- `fs.watch` 在 `Platform.isDesktopApp` 下通过惰性 `require("fs")` 启用，移动端跳过；`.plan-board` 不存在时先不 arm，后续 `refreshViews()` / 目录 `create` 事件会补 arm，watcher 出错或卸载时关闭。
- `window.planBoard = { load, save, refresh, open, path }`，供 Templater / Advanced URI / 控制台调用；卸载时删除。`save` 同样受冲突检测保护，冲突时抛错。
- `render()` 每次整体重建 DOM；选中日期、计划筛选、折叠集合都存在实例字段里，重建时据此还原，`pendingFocus` 通过 `data-day`/`data-path` 把焦点放回新增任务输入框。异步 `reload()` 用 `reloadToken` 丢弃过期结果，避免旧数据覆盖新状态。

## 风格与交互约定（改 UI 前必读 README「设计约定」）

- 用户可见文案一律中文；代码注释/标识符英文。
- 颜色只走 Obsidian 变量（`--interactive-accent`、`--text-normal`、`--color-yellow`、`--background-primary`…）；accent 仅用于进度/选中/主操作，绿=全部完成，黄=必做已清但选做未清，红=必做未清，灰=暂缓，其余中性。
- 不用 emoji、彩色图标、等级符号或装饰符号；对号、箭头、圆环、暂停线都是 CSS/SVG 几何。日历里状态角标占右上角，暂缓暂停线固定右下角，两者不互斥。
- 日历状态只对过期日期判红黄绿；今天只有「全部完成」转绿，其余保持进行中的蓝色；全部暂缓用灰色虚线环。跨天由视图内的零点定时器触发重绘。
- 动效克制：中性 hover、按下位移、焦点描边、对号描边、圆环/进度条缓动；`prefers-reduced-motion` 下全部关闭（`scrollIntoView` 也按此切换 `behavior`）。
- 删除「计划」和「某一天」需二次点击确认（2.5s 内再次点击才执行）；删除单条任务单击即删，交互保持一致时注意这个差异。

## 坑

1. **`required`/`optional` 简写只有 CLI 认识**。`cli.mjs` 的 `normalisePlan` 会把它们合并进 `items`；`src/model.ts` 只读 `items`。直接把简写 JSON 放进 `.plan-board/` 会被插件读成空 day，且下次保存就永久丢失。走 `node cli.mjs import` 转换。
2. `main.js` 是构建产物，改 `src/` 后不重新 build 就不会生效；也不要提交手改的 `main.js`。
3. 版本号要同时改 `manifest.json` 和 `package.json`（Obsidian 读 manifest）。
4. 无测试、无 lint；`npm run check` 是唯一门禁，`strict` + `noUncheckedIndexedAccess` 已开。
5. 当前工作区是 git 仓库；`main.js`、`_preview/` 属于构建产物/设计稿，提交前自行判断是否纳入。
6. 日期一律按本地时区处理，不要引入 `toISOString()` 去格式化日期（CLI/模型里都是手写 pad）。
7. 删计划会 `adapter.remove` 文件；若删的是当前计划，回落到剩余第一份或 `.plan-board/plan.json`。
8. `esbuild.config.mjs` 顶部 banner 仍写着旧的 `obsidian_study_notes` 仓库地址，仅注释用途，不要据此找源码。
9. **CLI 写路径有安全约束**：写命令先拿 `<plan>.lock`（5s 超时、30s 视为过期锁），再 `read → 改 → 备份 → 临时文件 + rename`。不要绕过 `withLock` / `writePlan` 直接 `writeFileSync`，否则并发和半截文件问题会回来。
10. **缺失计划不再静默创建**：读和写命令都会报「计划文件不存在」，只有 `init` / `import` 新建。`import --merge` 要求目标已存在，且同 `id` 或 `label` 的 day 是**整天替换**，不是合并任务。
11. **CLI 参数按命令白名单校验**：拼错（`--defered`）会报错；日期必须是真实日历日期（`2026-13-45` 会被拒）；`update-item --text` 不能为空。`--json` / `--dry-run` 只对白名单命令生效。
12. **CLI 与插件各有一份 normalise**，CLI 写回会丢弃不认识的字段。给 Plan/Day/Item 加字段时必须同时改 `src/model.ts` 和 `cli.mjs`，否则 CLI 改一次就把新字段抹掉。
13. **`.refresh` 只覆盖 CLI 路径**：信号在 `finish()` 里写完计划后才 touch；手工用编辑器改 JSON 仍靠 vault 事件 + mtime/size。`fs.watch` 只认 `.plan-board` 下的文件名 `.refresh`，别改名或挪位置；Obsidian 关闭时信号留在磁盘，下次打开由 `onOpen` 的 `reload(true)` 兜底。
