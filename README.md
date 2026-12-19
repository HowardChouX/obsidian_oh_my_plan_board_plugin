# Oh My Plan Board

Obsidian 侧边栏计划清单。按天展示任务，勾选完成，显示每天进度与总进度；数据是一份普通 JSON，插件和命令行工具共用。

## 数据文件

默认路径：`.plan-board/plan.json`（旧版单计划文件，仍然兼容）。新建计划会放到 `.plan-board/plans/<计划名>.json`，侧边栏顶部的下拉框可以切换当前计划；CLI 用 `--plan` 指定要操作哪一份。

```json
{
  "version": 1,
  "title": "20 天高数冲刺",
  "subtitle": "极限 · 中值 · 积分 · 级数",
  "startDate": "2026-10-25",
  "days": [
    {
      "id": "d-...",
      "label": "Day 1",
      "date": "2026-10-25",
      "title": "极限（一）· 等价无穷小体系",
      "items": [
        { "id": "i-...", "text": "利用等价无穷小", "kind": "required", "done": false }
      ]
    }
  ]
}
```

`kind` 取 `required`（必做）或 `optional`（选做）。`id` 缺失时会自动补，建议保留以便命令行精确定位。`date` 决定这一天落在日历的哪一格；缺失时按 `startDate` 顺延补齐。

暂缓是任务状态，不是第四种 `kind`：给任务加 `"deferred": true`（可选 `deferredAt`），它就会从必做/选做移到暂缓清单，不计入当天任务，但仍在总进度分母里；恢复时按原 `kind` 回到必做或选做。

```json
{ "id": "i-...", "text": "泊松积分", "kind": "optional", "done": false, "deferred": true, "deferredAt": "2026-10-25T...Z" }
```

## 命令行

```bash
# 进度总览（默认 .plan-board/plan.json，不读插件当前计划设置）
node cli.mjs --vault ~/obsidian_study_notes summary

# 指定另一份计划
node cli.mjs --vault ~/obsidian_study_notes \
  --plan .plan-board/plans/英语六级学习计划.json summary

# 某天明细
node cli.mjs --vault ~/obsidian_study_notes show --day 1

# 勾选 / 取消
node cli.mjs --vault ~/obsidian_study_notes toggle --day 1 --item 3
node cli.mjs --vault ~/obsidian_study_notes check   --day 1 --item 3
node cli.mjs --vault ~/obsidian_study_notes uncheck --day 1 --item 3

# 删除任务 / 删除某一天
node cli.mjs --vault ~/obsidian_study_notes delete-item --day 1 --item 3
node cli.mjs --vault ~/obsidian_study_notes delete-day  --day 3

# 暂缓 / 恢复
node cli.mjs --vault ~/obsidian_study_notes defer   --day 1 --item 3
node cli.mjs --vault ~/obsidian_study_notes undefer --day 1 --item 3

# 加任务、加一天、改一天、移动任务
node cli.mjs --vault ~/obsidian_study_notes add-item --day 1 --text "做 3 道极限题"
node cli.mjs --vault ~/obsidian_study_notes add-item --day 1 --text "整理错题" --kind optional
node cli.mjs --vault ~/obsidian_study_notes add-item --day 1 --text "先放一放" --deferred
node cli.mjs --vault ~/obsidian_study_notes add-day  --label "Day 21" --title "回顾"
node cli.mjs --vault ~/obsidian_study_notes update-day --day 2 --date 2026-11-05 --title "改期"
node cli.mjs --vault ~/obsidian_study_notes move-item --from-day 2 --item 1 --to-day 3

# 列出全部计划（* 为侧边栏当前计划）
node cli.mjs --vault ~/obsidian_study_notes plans

# 机器可读输出 / 只预览不写
node cli.mjs --vault ~/obsidian_study_notes show --day 1 --json
node cli.mjs --vault ~/obsidian_study_notes plans --json
node cli.mjs --vault ~/obsidian_study_notes delete-day --day 3 --dry-run

# 显式通知侧边栏重载（写命令成功后也会自动发信号，通常不需要手动跑）
node cli.mjs --vault ~/obsidian_study_notes refresh

# 整份导入（结构见上；也接受 required / optional 简写数组）
node cli.mjs --vault ~/obsidian_study_notes import --file seed-20day.json
```

`--day` 接受 `id`、从 1 开始的序号，或 `Day 1` 这样的标签；`--item` 只接受 `id` 或从 1 开始的序号。`summary` 的总进度分母包含暂缓，日行与 `show` 的暂缓项单独标注；暂缓项不能直接 `check`，先 `undefer`。

计划文件不存在时 CLI 会直接报错，不会静默创建；只有 `init` 和 `import` 会新建文件。所有写命令会：

- 在计划文件旁创建 `.lock` 串行执行，避免并发命令互相覆盖；
- 写前把旧文件备份到 `.plan-board/.backups/`（每个计划保留最近 20 份，`.bak` 后缀，插件不会把它当计划）；
- 通过临时文件 + rename 落盘，失败不会留下半截 JSON；
- 成功后更新 `.plan-board/.refresh` 信号文件，Obsidian 面板收到后立即重载（不需要轮询，也不需要手动刷新）。

`refresh` 只做最后一步，适合脚本在批量操作末尾或面板没跟上时手动补一次；`--json` 对它返回 `{ ok, notified, signal, message }`。

`--json` 对所有写命令返回 `{ ok, dryRun, path, message, ... }` 回执；`--dry-run` 只校验和打印，不落盘。参数按命令白名单校验，拼错（如 `--defered`）会直接报错。

## 插件内操作

- 面板只有月历：周一开头，可上月 / 下月 / 回到今天；有计划的日期用浅色底和圆环进度标记，悬停可看标题。
- 点击日期，下方展开当天所有计划的清单，按计划分组；未点日期时只显示提示；空日期可分别添加到某份计划。
- 每天三栏：**必做**（今日必须结清）、**选做**（必做结清后有余力再做）、**暂缓**（今天先不做）。暂缓项移到最下面，不计入当天进度，但仍留在总进度的分母里。
- 顶部进度卡有三个环：**总进度**（分母含暂缓）、**今日**（分母不含暂缓）、**暂缓**（只显示暂缓总数，不设分母）。总进度不会因为暂缓而变好看，暂缓环单独记录这部分数量。
- 日期格状态：过期后，必做有未清 → 红色圆环 + 空心圆点；必做已清、选做有未清 → 黄色圆环 + 实心圆点；全部完成 → 绿色圆环 + 对号。今天只分两种：全部完成 → 绿，其余一律蓝（进行中）。全部暂缓的一天 → 灰色虚线环 + 暂停标记。
- 有暂缓项的日期，右下角加一对灰色暂停竖线；它只表示「有暂缓」，不改变红黄绿判定，数量看当天标题或悬停提示。
- 顶部下拉框筛选计划，默认「全部计划」；「新建计划」填写名称，开始日期和结束日期都从弹出的月历里点选，生成这段日期的空清单。选中某份计划后会出现「删除计划」，连点两次确认。
- 勾选仍是方形复选框：完成后蓝底白勾，文字变淡并加删除线。
- 任务行悬停出现铅笔 / 暂停 / 垃圾桶图标：铅笔行内编辑，暂停把任务移入暂缓，垃圾桶单击即删；暂缓行的复选框变成虚线暂停框，右侧出现恢复按钮，点一下回到原等级。
- 添加任务是一条下划线输入行，回车或点右侧「添加」；必做、选做各有一条，暂缓不提供直接添加。
- 双击计划标题重命名；每天标题栏第一行是日期、标题和操作，第二行是「必 x/y · 选 a/b · 缓 n」和进度条。删天需连点两次确认。
- 外部改了 JSON（命令行或其他工具）后，插件会在文件变动时自动重载；CLI 每次成功写入还会更新 `.plan-board/.refresh` 信号，插件直接监听该文件（桌面端另有一层 `fs.watch`，不依赖 Obsidian 是否索引隐藏目录），收到后立即重读。如果改动落在本插件写入后的 800ms 窗口内，会在窗口结束后补一次刷新。面板保存前会核对文件 mtime/size，发现被外部改过就重新载入并提示，不会用旧数据覆盖 CLI 的改动。

## 供其他工具调用

插件加载后会在页面上暴露：

```js
window.planBoard.load()        // 读取计划
window.planBoard.save(plan)    // 覆盖写入并刷新面板；文件被外部改过时抛错，不覆盖
window.planBoard.refresh()     // 重新读取并刷新
window.planBoard.open()        // 打开侧边栏面板
window.planBoard.path()        // 当前计划文件路径
```

命令行是首选入口；上面的对象主要给 Templater、Advanced URI 或开发者控制台用。

## 开发

```bash
npm install
npm run build          # tsc 类型检查 + esbuild 打包
./install-to-vault.sh  # 复制到 .obsidian/plugins/oh-my-plan-board
```

安装后需要在 Obsidian 的「第三方插件」里启用 Oh My Plan Board（或重启 Obsidian）。插件 id 为 `oh-my-plan-board`。

## 设计约定

- 颜色克制：accent 只用于进度、选中和主要操作，绿色只表示全部完成，黄色只表示必做已清但选做未清，红色只表示必做未清，灰色只表示暂缓；浅色/深色自动适配。
- 不使用 emoji、彩色图标、等级符号或装饰性符号；勾选对号、折叠箭头、暂缓暂停线都是 CSS/SVG 绘制的几何形状。暂缓标记固定在日历格右下角，右上角留给状态。
- 交互特效：中性悬停底色、按下位移、焦点描边、对号描边动画、进度环描边与进度条宽度缓动；`prefers-reduced-motion` 下关闭动画。
- 颜色全部走 Obsidian 变量（`--interactive-accent`、`--text-normal`、`--color-yellow`、`--background-primary` 等），换主题或换强调色会跟着变。

## 来源说明

工程骨架（manifest、esbuild、tsconfig）参考 `profesr-chaos/obsidian-checklist-progress-bar`（0BSD）；侧边栏视图的注册与唤起方式参考 `delashum/obsidian-checklist-plugin`（MIT）；日历视图的 42 格月历布局参考 `liamcain/obsidian-calendar-ui`（MIT）的 `getMonth`，用原生 Date 重写，未引入 Svelte 或 moment。当前实现为独立重写，未包含这些项目的业务代码。
