---
name: plan-board
description: Read and update the user's day-by-day study plan stored by the Oh My Plan Board Obsidian plugin (.plan-board/plan.json). Use when the user asks to create, edit, check off, or report progress on a study plan, 计划清单, 打卡, Day N tasks, 每天任务, or daily progress.
---

# Plan Board

This vault has a Plan Board plugin. Its data is one JSON file, shared by the sidebar panel and a CLI. Always operate through the CLI; do not hand-edit the JSON, and do not touch `.obsidian/`.

## Paths

- CLI: `/Users/chou/obsidian_oh_my_plan_board_plugin/cli.mjs`
- Vault: `/Users/chou/obsidian_study_notes`
- Data: `.plan-board/plan.json` (legacy default) and `.plan-board/plans/*.json` (new plans)
- Full reference: `tools/plan-board.md`
- Source and build notes: `/Users/chou/obsidian_oh_my_plan_board_plugin/README.md`

## Workflow

1. Read before writing. Run `summary` or `show --day N` to confirm day numbers, item indexes, and current completion.
2. Pick the right plan. The default is `.plan-board/plan.json`; additional plans live in `.plan-board/plans/` and are selected with `--plan <path>`.
3. Address days and items by `id`, 1-based index, or label (`--day 1`, `--item 3`, `--day "Day 1"`).
4. Report progress in two numbers: all items and required items only.
5. After edits, tell the user to look at the sidebar. If it has not refreshed, ask them to run the command “重新载入计划文件” from the command palette.

## Commands

```bash
CLI=/Users/chou/obsidian_oh_my_plan_board_plugin/cli.mjs
VAULT=/Users/chou/obsidian_study_notes

node "$CLI" --vault "$VAULT" summary
node "$CLI" --vault "$VAULT" summary --json
node "$CLI" --vault "$VAULT" --plan .plan-board/plans/cet6.json summary
node "$CLI" --vault "$VAULT" show --day 1
node "$CLI" --vault "$VAULT" check   --day 1 --item 3
node "$CLI" --vault "$VAULT" uncheck --day 1 --item 3
node "$CLI" --vault "$VAULT" add-item --day 1 --text "做 3 道极限题"
node "$CLI" --vault "$VAULT" add-item --day 1 --text "整理错题" --kind optional
node "$CLI" --vault "$VAULT" add-day  --label "Day 21" --title "回顾"
node "$CLI" --vault "$VAULT" delete-day --day 3
```

## Creating a plan

Write a JSON file, then import it:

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
node "$CLI" --vault "$VAULT" import --file /path/to/plan.json
```

`required` means 必做, `optional` means 学有余力. Full schema and examples are in `tools/plan-board.md`.

## Do not

- Do not create a Markdown plan note for this plugin; the data is JSON.
- Do not hand-edit `.plan-board/plan.json` while Obsidian is running.
- Do not confuse this with the separate `plan-board-md` plugin; their data is not shared.
- Do not reinstall or reconfigure the plugin; it is already installed as `oh-my-plan-board`.
