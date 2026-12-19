#!/usr/bin/env node
/**
 * Plan Board CLI — reads and writes the same JSON file as the Obsidian plugin.
 *
 * Usage:
 *   node cli.mjs --vault <vault> [--plan .plan-board/plan.json] <command> [...]
 *
 * Commands: summary, show, plans, init, add-day, add-item, update-item,
 *           update-day, move-item, toggle, check, uncheck, defer, undefer,
 *           delete-item, delete-day, set-title, reflow, import, export,
 *           refresh, version, help
 *
 * Safety: mutations take a lock next to the plan file, write through a
 * temporary file plus rename, and keep the last 20 backups in
 * `.plan-board/.backups/` (extension `.bak`, ignored by the plugin watcher).
 * Every successful write also touches `.plan-board/.refresh`, which the
 * plugin watches to reload the sidebar without polling.
 */

import fs from "node:fs";
import path from "node:path";
import process from "node:process";

const DEFAULT_PLAN = ".plan-board/plan.json";
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;
const MAX_BACKUPS = 20;
const BACKUP_DIR = path.join(".plan-board", ".backups");
const REFRESH_SIGNAL = path.join(".plan-board", ".refresh");

const VERSION = (() => {
    try {
        const raw = fs.readFileSync(new URL("./package.json", import.meta.url), "utf8");
        return JSON.parse(raw).version ?? "0.0.0";
    } catch {
        return "0.0.0";
    }
})();

// ---------------------------------------------------------------- utilities

const activeLocks = new Set();
process.on("exit", () => {
    for (const lock of activeLocks) {
        try {
            fs.unlinkSync(lock);
        } catch {
            // The lock may already be gone; nothing to clean up.
        }
    }
});

function fail(message) {
    process.stderr.write(`${message}\n`);
    process.exit(1);
}

function sleepSync(ms) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const BARE_FLAGS = new Set([
    "json",
    "dry-run",
    "merge",
    "on",
    "off",
    "help",
    "version",
]);

const BOOLEAN_OPTIONS = new Set([
    "json",
    "dry-run",
    "merge",
    "on",
    "off",
    "deferred",
    "help",
    "version",
]);

function parseArgs(argv) {
    const opts = {};
    const positional = [];
    for (let i = 0; i < argv.length; i += 1) {
        const arg = argv[i];
        if (arg === undefined) continue;
        if (!arg.startsWith("--")) {
            positional.push(arg);
            continue;
        }
        const body = arg.slice(2);
        const eq = body.indexOf("=");
        if (eq >= 0) {
            opts[body.slice(0, eq)] = body.slice(eq + 1);
            continue;
        }
        const next = argv[i + 1];
        if (BARE_FLAGS.has(body)) {
            opts[body] = true;
            continue;
        }
        if (body === "deferred" && (next === "on" || next === "off" || next === "true" || next === "false")) {
            opts.deferred = next;
            i += 1;
            continue;
        }
        if (next !== undefined && !next.startsWith("--")) {
            opts[body] = next;
            i += 1;
            continue;
        }
        opts[body] = true;
    }
    return { opts, positional };
}

function booleanValue(value, flagName) {
    if (value === undefined) return undefined;
    if (value === true || value === "true" || value === "1" || value === "on") return true;
    if (value === "false" || value === "0" || value === "off") return false;
    fail(`--${flagName} 只接受 on/off（或 true/false）`);
}

function pad(value) {
    return String(value).padStart(2, "0");
}

function todayISO() {
    const d = new Date();
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function addDaysISO(base, days) {
    const [y, m, d] = base.split("-").map(Number);
    const date = new Date(y ?? 1970, (m ?? 1) - 1, d ?? 1);
    date.setDate(date.getDate() + days);
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function isValidISODate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [y, m, d] = value.split("-").map(Number);
    if (y === undefined || m === undefined || d === undefined) return false;
    const date = new Date(y, m - 1, d);
    return (
        date.getFullYear() === y &&
        date.getMonth() === m - 1 &&
        date.getDate() === d
    );
}

function requireDate(value, flagName) {
    const text = String(value).trim();
    if (!isValidISODate(text)) {
        fail(`${flagName} 不是合法日期（需要 YYYY-MM-DD）：${text}`);
    }
    return text;
}

function makeId(prefix) {
    return `${prefix}-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

function resolveVault(opts) {
    const vault = path.resolve(
        String(opts.vault ?? process.env.OBSIDIAN_VAULT ?? ""),
    );
    if (!opts.vault && !process.env.OBSIDIAN_VAULT) {
        fail("缺少 --vault <Vault 路径>（或设置 OBSIDIAN_VAULT）");
    }
    if (!fs.existsSync(vault) || !fs.statSync(vault).isDirectory()) {
        fail(`Vault 目录不存在：${vault}`);
    }
    return vault;
}

function resolvePlan(opts, vault) {
    const rel = String(opts.plan ?? DEFAULT_PLAN);
    if (path.isAbsolute(rel)) fail("--plan 必须是相对于 Vault 的路径");
    const full = path.resolve(vault, rel);
    if (full !== vault && !full.startsWith(vault + path.sep)) {
        fail("--plan 不能跳出 Vault 目录");
    }
    let info;
    try {
        info = fs.statSync(full);
    } catch {
        info = undefined;
    }
    if (info?.isDirectory()) fail(`--plan 指向的是目录，不是计划文件：${rel}`);
    return { rel, full, vault };
}

// ------------------------------------------------------------------ locking

function acquireLock(planFile) {
    const lockPath = `${planFile.full}.lock`;
    fs.mkdirSync(path.dirname(planFile.full), { recursive: true });
    const deadline = Date.now() + LOCK_TIMEOUT_MS;
    for (;;) {
        try {
            const fd = fs.openSync(lockPath, "wx");
            fs.writeSync(fd, `${process.pid}\n`);
            fs.closeSync(fd);
            activeLocks.add(lockPath);
            return () => {
                activeLocks.delete(lockPath);
                try {
                    fs.unlinkSync(lockPath);
                } catch {
                    // Another cleanup already removed it.
                }
            };
        } catch (error) {
            if (error.code !== "EEXIST") {
                fail(`无法创建写锁 ${lockPath}：${error.message}`);
            }
            try {
                const info = fs.statSync(lockPath);
                if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
                    fs.unlinkSync(lockPath);
                    continue;
                }
            } catch {
                // The owner released the lock between open and stat; retry.
                continue;
            }
            if (Date.now() >= deadline) {
                fail(
                    `计划正被另一个进程写入（${lockPath}）。稍后重试；确认无其他进程后删除该 .lock 文件。`,
                );
            }
            sleepSync(40);
        }
    }
}

function withLock(planFile, fn) {
    const release = acquireLock(planFile);
    try {
        return fn();
    } finally {
        release();
    }
}

// ---------------------------------------------------------------------- io

function normaliseItem(raw, index, dayId) {
    if (typeof raw === "string") {
        return {
            id: `${dayId}-${index + 1}`,
            text: raw,
            kind: "required",
            done: false,
        };
    }
    const rec = raw && typeof raw === "object" ? raw : {};
    const text = String(rec.text ?? "").trim();
    const deferred = rec.deferred === true || rec.kind === "deferred";
    return {
        id:
            typeof rec.id === "string" && rec.id.trim()
                ? rec.id.trim()
                : `${dayId}-${index + 1}`,
        text,
        kind: rec.kind === "optional" ? "optional" : "required",
        done: rec.done === true,
        ...(typeof rec.doneAt === "string" ? { doneAt: rec.doneAt } : {}),
        ...(deferred ? { deferred: true } : {}),
        ...(deferred && typeof rec.deferredAt === "string"
            ? { deferredAt: rec.deferredAt }
            : {}),
    };
}

function normalisePlan(raw, fallbackTitle = "未命名计划") {
    const source = raw && typeof raw === "object" ? raw : {};
    const rawStart =
        typeof source.startDate === "string" && source.startDate.trim()
            ? source.startDate.trim()
            : "";
    const rawDays = Array.isArray(source.days) ? source.days : [];
    const seenDays = new Set();
    const days = rawDays.map((rawDay, index) => {
        const rec = rawDay && typeof rawDay === "object" ? rawDay : {};
        let id = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim() : `d${index + 1}`;
        while (seenDays.has(id)) id = `${id}-${index + 1}`;
        seenDays.add(id);

        const collected = [];
        if (Array.isArray(rec.items)) collected.push(...rec.items);
        if (Array.isArray(rec.required)) {
            collected.push(...rec.required.map((text) => ({ text, kind: "required" })));
        }
        if (Array.isArray(rec.optional)) {
            collected.push(...rec.optional.map((text) => ({ text, kind: "optional" })));
        }

        const seenItems = new Set();
        const items = collected.map((rawItem, itemIndex) => {
            const item = normaliseItem(rawItem, itemIndex, id);
            let itemId = item.id;
            while (seenItems.has(itemId)) itemId = `${itemId}-${itemIndex + 1}`;
            seenItems.add(itemId);
            return { ...item, id: itemId };
        });

        return {
            id,
            label:
                typeof rec.label === "string" && rec.label.trim()
                    ? rec.label.trim()
                    : `Day ${index + 1}`,
            ...(typeof rec.date === "string" && rec.date.trim()
                ? { date: rec.date.trim() }
                : rawStart
                  ? { date: addDaysISO(rawStart, index) }
                  : {}),
            ...(typeof rec.title === "string" && rec.title.trim()
                ? { title: rec.title.trim() }
                : {}),
            items,
        };
    });

    const stamp = new Date().toISOString();
    return {
        version: 1,
        title:
            typeof source.title === "string" && source.title.trim()
                ? source.title.trim()
                : fallbackTitle,
        ...(typeof source.subtitle === "string" && source.subtitle.trim()
            ? { subtitle: source.subtitle.trim() }
            : {}),
        ...(rawStart ? { startDate: rawStart } : {}),
        createdAt: typeof source.createdAt === "string" ? source.createdAt : stamp,
        updatedAt: typeof source.updatedAt === "string" ? source.updatedAt : stamp,
        days,
    };
}

function validatePlanDates(plan) {
    if (plan.startDate !== undefined && !isValidISODate(plan.startDate)) {
        fail(`startDate 不是合法日期：${plan.startDate}`);
    }
    for (const day of plan.days) {
        if (day.date !== undefined && !isValidISODate(day.date)) {
            fail(`「${day.label}」的 date 不是合法日期：${day.date}`);
        }
    }
}

function readPlan(planFile, fallbackTitle) {
    if (!fs.existsSync(planFile.full)) {
        fail(
            `计划文件不存在：${planFile.rel}\n先运行 init 或 import 创建计划，并确认 --plan 没有写错。`,
        );
    }
    let text;
    try {
        text = fs.readFileSync(planFile.full, "utf8");
    } catch (error) {
        fail(`计划文件读取失败：${planFile.rel}\n${error.message}`);
    }
    let raw;
    try {
        raw = JSON.parse(text);
    } catch (error) {
        fail(`计划文件不是合法 JSON：${planFile.full}\n${String(error)}`);
    }
    return normalisePlan(raw, fallbackTitle);
}

function tryReadPlan(planFile) {
    if (!fs.existsSync(planFile.full)) {
        return { error: `计划文件不存在：${planFile.rel}` };
    }
    try {
        const text = fs.readFileSync(planFile.full, "utf8");
        return { plan: normalisePlan(JSON.parse(text)) };
    } catch (error) {
        return {
            error: error instanceof Error ? error.message : String(error),
        };
    }
}

function sanitizeBackupStem(rel) {
    return rel
        .replace(/[\\/]/g, "__")
        .replace(/\.json$/i, "")
        .replace(/[^A-Za-z0-9._\-\u4e00-\u9fff]/g, "-");
}

function backupPlan(planFile) {
    if (!fs.existsSync(planFile.full)) return;
    const dir = path.join(planFile.vault, BACKUP_DIR);
    fs.mkdirSync(dir, { recursive: true });
    const stem = sanitizeBackupStem(planFile.rel);
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const target = path.join(dir, `${stem}.${stamp}.bak`);
    try {
        fs.copyFileSync(planFile.full, target);
    } catch (error) {
        fail(`写入前备份失败，已中止：${error.message}`);
    }
    let entries;
    try {
        entries = fs.readdirSync(dir);
    } catch {
        return;
    }
    const backups = entries
        .filter((name) => name.startsWith(`${stem}.`) && name.endsWith(".bak"))
        .sort();
    for (const name of backups.slice(0, Math.max(0, backups.length - MAX_BACKUPS))) {
        try {
            fs.unlinkSync(path.join(dir, name));
        } catch {
            // A stale backup that cannot be removed must not block the write.
        }
    }
}

function writePlan(planFile, plan) {
    plan.updatedAt = new Date().toISOString();
    const payload = `${JSON.stringify(plan, null, 2)}\n`;
    const dir = path.dirname(planFile.full);
    fs.mkdirSync(dir, { recursive: true });
    backupPlan(planFile);
    const tmp = path.join(
        dir,
        `.${path.basename(planFile.full)}.tmp-${process.pid}-${Date.now()}`,
    );
    fs.writeFileSync(tmp, payload, "utf8");
    try {
        fs.renameSync(tmp, planFile.full);
    } catch (error) {
        try {
            fs.unlinkSync(tmp);
        } catch {
            // Best effort cleanup; the original plan is still intact.
        }
        fail(`写入计划失败：${planFile.rel}\n${error.message}`);
    }
}

/**
 * Touch the signal file the plugin watches. Best effort: if Obsidian is not
 * running, the panel re-reads the plan next time it opens.
 */
function notifyRefresh(vault) {
    const target = path.join(vault, REFRESH_SIGNAL);
    try {
        if (!fs.existsSync(path.dirname(target))) return false;
        fs.writeFileSync(
            target,
            `${new Date().toISOString()} ${process.pid}\n`,
            "utf8",
        );
        return true;
    } catch {
        return false;
    }
}

function finish(opts, planFile, plan, message, data = {}) {
    const dryRun = opts["dry-run"] === true;
    if (!dryRun) {
        writePlan(planFile, plan);
        notifyRefresh(planFile.vault);
    }
    const payload = {
        ok: true,
        dryRun,
        path: planFile.rel,
        message,
        ...data,
    };
    if (opts.json === true) {
        process.stdout.write(`${JSON.stringify(payload)}\n`);
    } else {
        process.stdout.write(`${dryRun ? "[dry-run] " : ""}${message}\n`);
    }
}

// ---------------------------------------------------------------- progress

function progressOf(items, includeDeferred = false) {
    let done = 0;
    let total = 0;
    let requiredDone = 0;
    let requiredTotal = 0;
    let optionalDone = 0;
    let optionalTotal = 0;
    let deferred = 0;
    for (const item of items) {
        if (item.deferred) {
            deferred += 1;
            if (!includeDeferred) continue;
        }
        total += 1;
        if (item.done) done += 1;
        if (item.kind === "required") {
            requiredTotal += 1;
            if (item.done) requiredDone += 1;
        } else {
            optionalTotal += 1;
            if (item.done) optionalDone += 1;
        }
    }
    return {
        done,
        total,
        requiredDone,
        requiredTotal,
        optionalDone,
        optionalTotal,
        deferred,
    };
}

function pct(done, total) {
    return total === 0 ? 0 : Math.round((done / total) * 100);
}

function planSummary(plan) {
    const all = plan.days.flatMap((day) => day.items);
    const total = progressOf(all, true);
    return {
        ...total,
        percent: pct(total.done, total.total),
        days: plan.days.length,
        daysDone: plan.days.filter((day) => {
            const p = progressOf(day.items);
            return p.total > 0 && p.done === p.total;
        }).length,
    };
}

function dayProgress(day) {
    const p = progressOf(day.items);
    return {
        ...p,
        percent: pct(p.done, p.total),
    };
}

function itemJson(item) {
    return {
        id: item.id,
        text: item.text,
        kind: item.kind,
        done: item.done,
        ...(item.doneAt !== undefined ? { doneAt: item.doneAt } : {}),
        ...(item.deferred !== undefined ? { deferred: item.deferred } : {}),
        ...(item.deferredAt !== undefined ? { deferredAt: item.deferredAt } : {}),
    };
}

function dayJson(day) {
    return {
        id: day.id,
        label: day.label,
        date: day.date ?? null,
        title: day.title ?? null,
        items: day.items.map(itemJson),
        ...dayProgress(day),
    };
}

// --------------------------------------------------------------- resolving

function resolveDay(plan, ref) {
    if (ref === undefined) fail("缺少 --day <id|序号|标签>");
    const needle = String(ref).trim().toLowerCase();
    let day = plan.days.find((entry) => entry.id.toLowerCase() === needle);
    if (!day) day = plan.days.find((entry) => entry.label.toLowerCase() === needle);
    if (!day) {
        const index = Number(needle);
        if (Number.isInteger(index) && index >= 1 && index <= plan.days.length) {
            day = plan.days[index - 1];
        }
    }
    if (!day) fail(`找不到这一天：${ref}`);
    return day;
}

function resolveItem(day, ref) {
    if (ref === undefined) fail("缺少 --item <id|序号>");
    const needle = String(ref).trim().toLowerCase();
    let item = day.items.find((entry) => entry.id.toLowerCase() === needle);
    if (!item) {
        const index = Number(needle);
        if (Number.isInteger(index) && index >= 1 && index <= day.items.length) {
            item = day.items[index - 1];
        }
    }
    if (!item) fail(`找不到这个任务：${ref}`);
    return item;
}

function setDeferred(item, deferred) {
    if (deferred) {
        item.deferred = true;
        item.deferredAt = new Date().toISOString();
    } else {
        delete item.deferred;
        delete item.deferredAt;
    }
}

// ------------------------------------------------------------------ output

function printSummary(plan, file) {
    const summary = planSummary(plan);
    process.stdout.write(`${plan.title}\n`);
    process.stdout.write(
        `${file}  ${summary.done}/${summary.total} (${summary.percent}%)  必做 ${summary.requiredDone}/${summary.requiredTotal}  选做 ${summary.optionalDone}/${summary.optionalTotal}  暂缓 ${summary.deferred}  完成 ${summary.daysDone}/${summary.days} 天\n\n`,
    );
    for (const day of plan.days) {
        const p = progressOf(day.items);
        const title = day.title ? `  ${day.title}` : "";
        const date = day.date ? `  ${day.date}` : "";
        const deferred = p.deferred > 0 ? `  暂缓 ${p.deferred}` : "";
        process.stdout.write(
            `${day.label.padEnd(7)} ${String(p.done).padStart(3)}/${String(p.total).padEnd(3)} ${String(pct(p.done, p.total)).padStart(3)}%${date}${title}${deferred}\n`,
        );
    }
}

function printDay(day) {
    process.stdout.write(`${day.label}${day.title ? ` · ${day.title}` : ""}${day.date ? `  ${day.date}` : ""}\n`);
    for (const [index, item] of day.items.entries()) {
        const mark = item.done ? "x" : " ";
        const kind = item.deferred
            ? "[暂缓]"
            : item.kind === "optional"
              ? "[选做]"
              : "[必做]";
        const origin = item.deferred
            ? item.kind === "required"
                ? "（原必做）"
                : "（原选做）"
            : "";
        process.stdout.write(
            `${String(index + 1).padStart(2)}. [${mark}] ${kind} ${item.text}${origin}\n`,
        );
    }
}

// ------------------------------------------------------------ plan listing

function listPlanFiles(vault) {
    const files = [];
    const legacy = path.join(vault, DEFAULT_PLAN);
    if (fs.existsSync(legacy)) files.push(DEFAULT_PLAN);
    const plansDir = path.join(vault, ".plan-board", "plans");
    try {
        for (const name of fs.readdirSync(plansDir).sort()) {
            if (!name.endsWith(".json")) continue;
            const rel = `.plan-board/plans/${name}`;
            if (!files.includes(rel)) files.push(rel);
        }
    } catch {
        // A vault without a plans directory only has the legacy plan.
    }
    return files;
}

function currentPlanPath(vault) {
    const file = path.join(
        vault,
        ".obsidian",
        "plugins",
        "oh-my-plan-board",
        "data.json",
    );
    try {
        const raw = JSON.parse(fs.readFileSync(file, "utf8"));
        return typeof raw.planPath === "string" && raw.planPath.trim()
            ? raw.planPath.trim()
            : null;
    } catch {
        return null;
    }
}

// ----------------------------------------------------------------- commands

function cmdInit(opts, vault, planFile) {
    const title = String(opts.title ?? "").trim();
    if (!title) fail("缺少 --title（计划标题不能为空）");
    if (fs.existsSync(planFile.full)) fail(`计划文件已存在：${planFile.full}`);
    const start = opts.start !== undefined ? requireDate(opts.start, "--start") : undefined;
    let plan;
    withLock(planFile, () => {
        plan = normalisePlan(
            {
                title,
                ...(opts.subtitle ? { subtitle: opts.subtitle } : {}),
                ...(start ? { startDate: start } : {}),
                days: [],
            },
            title,
        );
        finish(opts, planFile, plan, `已创建 ${planFile.rel}`, { title });
    });
}

function cmdAddDay(opts, vault, planFile) {
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const index = plan.days.length;
        const last = plan.days[index - 1];
        let date;
        if (opts.date !== undefined) {
            date = requireDate(opts.date, "--date");
        } else if (last?.date !== undefined) {
            date = addDaysISO(last.date, 1);
        } else if (plan.startDate !== undefined) {
            date = addDaysISO(plan.startDate, index);
        } else {
            date = todayISO();
        }
        const day = {
            id: makeId("d"),
            label: String(opts.label ?? `Day ${index + 1}`).trim() || `Day ${index + 1}`,
            date,
            ...(opts.title ? { title: String(opts.title).trim() } : {}),
            items: [],
        };
        plan.days.push(day);
        finish(
            opts,
            planFile,
            plan,
            `已新增 ${day.label} (${day.date})  id=${day.id}`,
            { day: dayJson(day) },
        );
    });
}

function parseKind(opts) {
    if (opts.kind === undefined) return undefined;
    const kind = String(opts.kind);
    if (kind !== "required" && kind !== "optional") {
        fail("--kind 只接受 required 或 optional；暂缓请用 defer / --deferred");
    }
    return kind;
}

function cmdAddItem(opts, vault, planFile) {
    const text = String(opts.text ?? "").trim();
    if (!text) fail("缺少 --text（任务内容不能为空）");
    const kind = parseKind(opts) ?? "required";
    const deferred = booleanValue(opts.deferred, "deferred") === true;
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const day = resolveDay(plan, opts.day);
        const item = {
            id: makeId("i"),
            text,
            kind,
            done: false,
            ...(deferred
                ? { deferred: true, deferredAt: new Date().toISOString() }
                : {}),
        };
        day.items.push(item);
        const label = deferred ? "暂缓" : kind === "optional" ? "选做" : "必做";
        finish(opts, planFile, plan, `已添加 ${day.label} ${label}：${text}`, {
            day: { id: day.id, label: day.label },
            item: itemJson(item),
        });
    });
}

function cmdUpdateItem(opts, vault, planFile) {
    const kind = parseKind(opts);
    let text;
    if (opts.text !== undefined) {
        text = String(opts.text).trim();
        if (!text) fail("--text 不能为空");
    }
    let wantsDeferred;
    if (opts.deferred !== undefined) {
        wantsDeferred = booleanValue(opts.deferred, "deferred");
    }
    if (text === undefined && kind === undefined && wantsDeferred === undefined) {
        fail("没有要更新的内容：至少提供 --text / --kind / --deferred 之一");
    }
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const day = resolveDay(plan, opts.day);
        const item = resolveItem(day, opts.item);
        if (text !== undefined) item.text = text;
        if (kind !== undefined) item.kind = kind;
        if (wantsDeferred === true && item.done) {
            fail("该任务已完成；先 uncheck 再暂缓");
        }
        if (wantsDeferred !== undefined) setDeferred(item, wantsDeferred);
        finish(opts, planFile, plan, `已更新：${item.text}`, {
            day: { id: day.id, label: day.label },
            item: itemJson(item),
        });
    });
}

function cmdUpdateDay(opts, vault, planFile) {
    if (
        opts.label === undefined &&
        opts.date === undefined &&
        opts.title === undefined
    ) {
        fail("没有要更新的内容：至少提供 --label / --date / --title 之一");
    }
    let label;
    if (opts.label !== undefined) {
        label = String(opts.label).trim();
        if (!label) fail("--label 不能为空");
    }
    let date;
    if (opts.date !== undefined) {
        date = requireDate(opts.date, "--date");
    }
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const day = resolveDay(plan, opts.day);
        if (label !== undefined) day.label = label;
        if (date !== undefined) day.date = date;
        if (opts.title !== undefined) {
            const title = String(opts.title).trim();
            if (title) day.title = title;
            else delete day.title;
        }
        finish(opts, planFile, plan, `已更新 ${day.label}`, { day: dayJson(day) });
    });
}

function cmdMoveItem(opts, vault, planFile) {
    if (opts["from-day"] === undefined) fail("缺少 --from-day <id|序号|标签>");
    if (opts["to-day"] === undefined) fail("缺少 --to-day <id|序号|标签>");
    let position;
    if (opts.position !== undefined) {
        position = Number(opts.position);
        if (!Number.isInteger(position) || position < 1) {
            fail("--position 必须是 >= 1 的整数");
        }
    }
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const from = resolveDay(plan, opts["from-day"]);
        const to = resolveDay(plan, opts["to-day"]);
        const item = resolveItem(from, opts.item);
        from.items = from.items.filter((entry) => entry.id !== item.id);
        const target = from.id === to.id ? from.items : to.items;
        const index =
            position === undefined
                ? target.length
                : Math.min(position - 1, target.length);
        target.splice(index, 0, item);
        const message =
            from.id === to.id
                ? `已在 ${from.label} 内移动「${item.text}」到第 ${index + 1} 位`
                : `已移动「${item.text}」：${from.label} → ${to.label}`;
        finish(opts, planFile, plan, message, {
            item: itemJson(item),
            fromDay: { id: from.id, label: from.label },
            toDay: { id: to.id, label: to.label },
            position: index + 1,
        });
    });
}

function cmdToggle(opts, vault, planFile) {
    const on = opts.on === true;
    const off = opts.off === true;
    if (on && off) fail("--on 和 --off 不能同时使用");
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const day = resolveDay(plan, opts.day);
        const item = resolveItem(day, opts.item);
        if (item.deferred) fail("该任务已暂缓；先 undefer 再勾选");
        if (on) item.done = true;
        else if (off) item.done = false;
        else item.done = !item.done;
        if (item.done) item.doneAt = new Date().toISOString();
        else delete item.doneAt;
        finish(opts, planFile, plan, `${item.done ? "已完成" : "已取消"}：${item.text}`, {
            day: { id: day.id, label: day.label },
            item: itemJson(item),
        });
    });
}

function cmdDefer(opts, vault, planFile) {
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const day = resolveDay(plan, opts.day);
        const item = resolveItem(day, opts.item);
        if (item.deferred) fail("该任务已经暂缓");
        if (item.done) fail("该任务已完成；先 uncheck 再 defer");
        setDeferred(item, true);
        finish(
            opts,
            planFile,
            plan,
            `已暂缓（原${item.kind === "required" ? "必做" : "选做"}）：${item.text}`,
            { day: { id: day.id, label: day.label }, item: itemJson(item) },
        );
    });
}

function cmdUndefer(opts, vault, planFile) {
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const day = resolveDay(plan, opts.day);
        const item = resolveItem(day, opts.item);
        if (!item.deferred) fail("该任务没有暂缓");
        setDeferred(item, false);
        finish(
            opts,
            planFile,
            plan,
            `已恢复为${item.kind === "required" ? "必做" : "选做"}：${item.text}`,
            { day: { id: day.id, label: day.label }, item: itemJson(item) },
        );
    });
}

function cmdDeleteItem(opts, vault, planFile) {
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const day = resolveDay(plan, opts.day);
        const item = resolveItem(day, opts.item);
        day.items = day.items.filter((entry) => entry.id !== item.id);
        finish(opts, planFile, plan, `已删除：${item.text}`, {
            day: { id: day.id, label: day.label },
            deleted: itemJson(item),
        });
    });
}

function cmdDeleteDay(opts, vault, planFile) {
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        const day = resolveDay(plan, opts.day);
        plan.days = plan.days.filter((entry) => entry.id !== day.id);
        finish(
            opts,
            planFile,
            plan,
            `已删除 ${day.label}（${day.items.length} 项，不可撤销）`,
            { deleted: dayJson(day) },
        );
    });
}

function cmdSetTitle(opts, vault, planFile) {
    const title = String(opts.title ?? "").trim();
    if (!title) fail("缺少 --title（标题不能为空）");
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        plan.title = title;
        finish(opts, planFile, plan, `标题已改为：${title}`, { title });
    });
}

function cmdImport(opts, vault, planFile) {
    if (!opts.file) fail("缺少 --file <计划 JSON>");
    const file = path.resolve(String(opts.file));
    let source;
    try {
        source = fs.readFileSync(file, "utf8");
    } catch (error) {
        const reason = error.code === "ENOENT" ? "文件不存在" : error.message;
        fail(`导入文件读取失败：${file}\n${reason}`);
    }
    let raw;
    try {
        raw = JSON.parse(source);
    } catch (error) {
        fail(`导入文件不是合法 JSON：${file}\n${String(error)}`);
    }
    const incoming = normalisePlan(raw);
    validatePlanDates(incoming);
    const merge = booleanValue(opts.merge, "merge") === true;
    withLock(planFile, () => {
        if (merge) {
            if (!fs.existsSync(planFile.full)) {
                fail("--merge 需要目标计划已存在；新建计划请去掉 --merge");
            }
            const current = readPlan(planFile);
            let replaced = 0;
            let added = 0;
            for (const day of incoming.days) {
                const index = current.days.findIndex(
                    (entry) => entry.id === day.id || entry.label === day.label,
                );
                if (index >= 0) {
                    current.days[index] = day;
                    replaced += 1;
                } else {
                    current.days.push(day);
                    added += 1;
                }
            }
            if (opts.title !== undefined) {
                const title = String(opts.title).trim();
                if (!title) fail("--title 不能为空");
                current.title = title;
            }
            finish(
                opts,
                planFile,
                current,
                `已合并 ${incoming.days.length} 天到 ${planFile.rel}（覆盖 ${replaced} 天，新增 ${added} 天；同 id/label 的整天会被替换）`,
                { days: incoming.days.length, replaced, added },
            );
            return;
        }
        const existed = fs.existsSync(planFile.full);
        finish(
            opts,
            planFile,
            incoming,
            `已写入 ${incoming.days.length} 天、${incoming.days.reduce((n, day) => n + day.items.length, 0)} 项到 ${planFile.rel}${existed ? "（原文件已备份）" : ""}`,
            {
                days: incoming.days.length,
                items: incoming.days.reduce((n, day) => n + day.items.length, 0),
            },
        );
    });
}

function cmdReflow(opts, vault, planFile) {
    const start = requireDate(opts.start ?? "", "--start");
    withLock(planFile, () => {
        const plan = readPlan(planFile);
        plan.startDate = start;
        plan.days.forEach((day, index) => {
            day.date = addDaysISO(start, index);
        });
        const last = plan.days[plan.days.length - 1]?.date ?? start;
        finish(
            opts,
            planFile,
            plan,
            `已重排 ${plan.days.length} 天：${start} → ${last}`,
            { start, end: last, days: plan.days.length },
        );
    });
}

function cmdExport(opts, vault, planFile) {
    const plan = readPlan(planFile);
    process.stdout.write(`${JSON.stringify(plan, null, 2)}\n`);
}

/** Explicitly tell a running panel to reload; write commands do this implicitly. */
function cmdRefresh(opts, vault) {
    const notified = notifyRefresh(vault);
    const message = notified
        ? `已通知面板刷新（${REFRESH_SIGNAL}）`
        : "计划目录 .plan-board 不存在，无法发送刷新信号";
    if (opts.json === true) {
        process.stdout.write(
            `${JSON.stringify({ ok: true, notified, signal: REFRESH_SIGNAL, message })}\n`,
        );
    } else {
        process.stdout.write(`${message}\n`);
    }
}

function cmdSummary(opts, vault, planFile) {
    const plan = readPlan(planFile);
    if (opts.json === true) {
        const summary = planSummary(plan);
        process.stdout.write(
            `${JSON.stringify(
                {
                    ok: true,
                    path: planFile.rel,
                    title: plan.title,
                    updatedAt: plan.updatedAt,
                    progress: summary,
                    days: plan.days.map(dayJson),
                },
                null,
                2,
            )}\n`,
        );
        return;
    }
    printSummary(plan, planFile.rel);
}

function cmdShow(opts, vault, planFile) {
    const plan = readPlan(planFile);
    const days =
        opts.day !== undefined ? [resolveDay(plan, opts.day)] : plan.days;
    if (opts.json === true) {
        process.stdout.write(
            `${JSON.stringify(
                {
                    ok: true,
                    path: planFile.rel,
                    title: plan.title,
                    days: days.map(dayJson),
                },
                null,
                2,
            )}\n`,
        );
        return;
    }
    for (const day of days) {
        printDay(day);
        process.stdout.write("\n");
    }
}

function cmdPlans(opts, vault) {
    const current = currentPlanPath(vault);
    const files = listPlanFiles(vault);
    if (current && !files.includes(current) && fs.existsSync(path.join(vault, current))) {
        files.push(current);
    }
    const rows = files.map((rel) => {
        const planFile = { rel, full: path.join(vault, rel), vault };
        const result = tryReadPlan(planFile);
        if (result.plan === undefined) {
            return {
                path: rel,
                title: null,
                current: rel === current,
                error: result.error,
            };
        }
        return {
            path: rel,
            title: result.plan.title,
            current: rel === current,
            ...planSummary(result.plan),
        };
    });
    if (opts.json === true) {
        process.stdout.write(
            `${JSON.stringify({ ok: true, current, plans: rows }, null, 2)}\n`,
        );
        return;
    }
    if (rows.length === 0) {
        process.stdout.write("还没有任何计划文件。用 init 或 import 创建。\n");
        return;
    }
    for (const row of rows) {
        const mark = row.current ? "*" : " ";
        if (row.error !== undefined) {
            process.stdout.write(`${mark} ${row.path}  [读取失败] ${row.error.split("\n")[0]}\n`);
            continue;
        }
        process.stdout.write(
            `${mark} ${row.path}  ${row.title}  ${row.done}/${row.total} (${row.percent}%)  ${row.days} 天\n`,
        );
    }
    process.stdout.write("\n* = 侧边栏当前计划（来自插件 data.json）\n");
}

// -------------------------------------------------------------------- specs

const COMMANDS = {
    summary: { allowed: ["json"], run: cmdSummary },
    list: { allowed: ["json"], run: cmdSummary },
    show: { allowed: ["day", "json"], run: cmdShow },
    plans: { allowed: ["json"], run: cmdPlans },
    init: {
        allowed: ["title", "start", "subtitle", "dry-run", "json"],
        run: cmdInit,
    },
    "add-day": {
        allowed: ["label", "date", "title", "dry-run", "json"],
        run: cmdAddDay,
    },
    "add-item": {
        allowed: ["day", "text", "kind", "deferred", "dry-run", "json"],
        run: cmdAddItem,
    },
    "update-item": {
        allowed: ["day", "item", "text", "kind", "deferred", "dry-run", "json"],
        run: cmdUpdateItem,
    },
    "update-day": {
        allowed: ["day", "label", "date", "title", "dry-run", "json"],
        run: cmdUpdateDay,
    },
    "move-item": {
        allowed: ["from-day", "to-day", "item", "position", "dry-run", "json"],
        run: cmdMoveItem,
    },
    toggle: {
        allowed: ["day", "item", "on", "off", "dry-run", "json"],
        run: cmdToggle,
    },
    check: {
        allowed: ["day", "item", "dry-run", "json"],
        run: (opts, vault, planFile) => cmdToggle({ ...opts, on: true }, vault, planFile),
    },
    uncheck: {
        allowed: ["day", "item", "dry-run", "json"],
        run: (opts, vault, planFile) => cmdToggle({ ...opts, off: true }, vault, planFile),
    },
    defer: {
        allowed: ["day", "item", "dry-run", "json"],
        run: cmdDefer,
    },
    undefer: {
        allowed: ["day", "item", "dry-run", "json"],
        run: cmdUndefer,
    },
    "delete-item": {
        allowed: ["day", "item", "dry-run", "json"],
        run: cmdDeleteItem,
    },
    "delete-day": {
        allowed: ["day", "dry-run", "json"],
        run: cmdDeleteDay,
    },
    "set-title": {
        allowed: ["title", "dry-run", "json"],
        run: cmdSetTitle,
    },
    reflow: {
        allowed: ["start", "dry-run", "json"],
        run: cmdReflow,
    },
    import: {
        allowed: ["file", "merge", "title", "dry-run", "json"],
        run: cmdImport,
    },
    export: { allowed: [], run: cmdExport },
    refresh: { allowed: ["json"], run: cmdRefresh },
};

const GLOBAL_OPTIONS = new Set(["vault", "plan", "help", "version"]);

function validateOptions(command, opts) {
    const allowed = new Set([
        ...GLOBAL_OPTIONS,
        ...(COMMANDS[command]?.allowed ?? []),
    ]);
    for (const key of Object.keys(opts)) {
        if (!allowed.has(key)) {
            fail(`未知参数 --${key}（${command} 不支持；node cli.mjs help 查看用法）`);
        }
    }
}

function usage() {
    process.stdout.write(`Plan Board CLI ${VERSION}

用法:
  node cli.mjs --vault <Vault 路径> [--plan <相对路径>] <命令> [参数] [--json] [--dry-run]

命令:
  summary [--json]                         总体与每天进度
  show [--day <id|序号|标签>] [--json]      查看任务明细
  plans [--json]                           列出全部计划与侧边栏当前计划
  init --title <标题> [--start <YYYY-MM-DD>] [--subtitle <副标题>]
  add-day [--label "Day 21"] [--date <YYYY-MM-DD>] [--title <标题>]
  add-item --day <id|序号> --text <任务> [--kind required|optional] [--deferred]
  update-item --day <id|序号> --item <id|序号> [--text <任务>] [--kind ...] [--deferred on|off]
  update-day --day <id|序号> [--label <标签>] [--date <YYYY-MM-DD>] [--title <标题>]
  move-item --from-day <id|序号> --item <id|序号> --to-day <id|序号> [--position <n>]
  toggle --day <id|序号> --item <id|序号> [--on|--off]
  check / uncheck  同上
  defer --day <id|序号> --item <id|序号>     标记暂缓，不计入今日
  undefer --day <id|序号> --item <id|序号>   恢复为原等级
  delete-item --day <id|序号> --item <id|序号>
  delete-day --day <id|序号>
  set-title --title <标题>
  reflow --start <YYYY-MM-DD>              从指定日期起逐天重排日期
  import --file <计划 JSON> [--merge] [--title <标题>]
  export                                   输出完整 JSON
  refresh [--json]                         通知 Obsidian 面板立即重载
  version                                  输出 CLI 版本
  help                                     输出本帮助

全局参数:
  --vault <路径>        Vault 根目录（也可用环境变量 OBSIDIAN_VAULT）
  --plan <相对路径>     目标计划，默认 .plan-board/plan.json
  --json                机器可读输出（summary/show/plans、refresh 与所有写命令）
  --dry-run             只预览，不写文件（仅写命令）

安全行为:
  - 写命令会在计划文件旁加 .lock，串行执行；同一计划不要并行写。
  - 写前自动备份到 .plan-board/.backups/，每个计划保留最近 ${MAX_BACKUPS} 份。
  - 写入走临时文件 + rename，不会留下半截 JSON。
  - 每次写入成功后更新 .plan-board/.refresh，Obsidian 面板据此立即重载。
  - 计划文件不存在时报错；只有 init / import 会新建。

示例:
  node cli.mjs --vault ~/obsidian_study_notes summary
  node cli.mjs --vault ~/obsidian_study_notes show --day 1 --json
  node cli.mjs --vault ~/obsidian_study_notes add-item --day 1 --text "做 3 道极限题"
  node cli.mjs --vault ~/obsidian_study_notes move-item --from-day 2 --item 1 --to-day 3
  node cli.mjs --vault ~/obsidian_study_notes import --file seed.json
`);
}

// -------------------------------------------------------------------- main

const { opts, positional } = parseArgs(process.argv.slice(2));

if (opts.version === true) {
    process.stdout.write(`plan-board-cli ${VERSION}\n`);
    process.exit(0);
}

const command = positional[0] ?? "summary";

if (command === "help" || opts.help === true) {
    usage();
    process.exit(0);
}
if (command === "version") {
    process.stdout.write(`plan-board-cli ${VERSION}\n`);
    process.exit(0);
}
if (positional.length > 1) {
    fail(`多余的参数：${positional.slice(1).join(" ")}`);
}
if (COMMANDS[command] === undefined) {
    fail(`未知命令：${command}\n运行 node cli.mjs help 查看用法`);
}
validateOptions(command, opts);

const vault = resolveVault(opts);
const planFile = resolvePlan(opts, vault);

try {
    COMMANDS[command].run(opts, vault, planFile);
} catch (error) {
    fail(error instanceof Error ? error.message : String(error));
}
