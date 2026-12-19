import { App, normalizePath } from "obsidian";
import { emptyPlan, normalisePlan, Plan } from "./model";

export const DEFAULT_PLAN_PATH = ".plan-board/plan.json";

const RECENT_WRITE_MS = 800;

export class ExternalModificationError extends Error {
    constructor(path: string) {
        super(`计划文件已被外部修改（可能来自 CLI 或同步工具）：${path}`);
        this.name = "ExternalModificationError";
    }
}

interface FileSignature {
    mtime: number;
    size: number;
}

export class PlanStore {
    private cached: Plan | null = null;
    private lastWriteAt = 0;
    private loadedSignature: FileSignature | null = null;

    constructor(
        private readonly app: App,
        private planPath: string,
    ) {}

    get path(): string {
        return this.planPath;
    }

    setPath(path: string): void {
        this.planPath = normalizePath(path.trim() || DEFAULT_PLAN_PATH);
        this.cached = null;
        this.loadedSignature = null;
    }

    get recentlyWritten(): boolean {
        return Date.now() - this.lastWriteAt < RECENT_WRITE_MS;
    }

    async exists(): Promise<boolean> {
        try {
            return await this.app.vault.adapter.exists(this.planPath);
        } catch {
            return false;
        }
    }

    async load(force = false): Promise<Plan> {
        if (this.cached && !force) return this.cached;
        const adapter = this.app.vault.adapter;
        if (!(await adapter.exists(this.planPath))) {
            this.cached = emptyPlan();
            this.loadedSignature = null;
            return this.cached;
        }
        const text = await adapter.read(this.planPath);
        let raw: unknown;
        try {
            raw = JSON.parse(text);
        } catch (error) {
            throw new Error(
                `计划文件不是合法 JSON：${this.planPath}\n${String(error)}`,
            );
        }
        this.cached = normalisePlan(raw);
        this.loadedSignature = await this.signature();
        return this.cached;
    }

    async save(plan: Plan): Promise<void> {
        const adapter = this.app.vault.adapter;
        if (this.loadedSignature !== null) {
            const current = await this.signature();
            if (
                current === null ||
                current.mtime !== this.loadedSignature.mtime ||
                current.size !== this.loadedSignature.size
            ) {
                this.cached = null;
                this.loadedSignature = null;
                throw new ExternalModificationError(this.planPath);
            }
        }
        const folder = this.planPath.split("/").slice(0, -1).join("/");
        if (folder && !(await adapter.exists(folder))) {
            await this.ensureFolder(folder);
        }
        plan.updatedAt = new Date().toISOString();
        const payload = `${JSON.stringify(plan, null, 2)}\n`;
        this.lastWriteAt = Date.now();
        await adapter.write(this.planPath, payload);
        this.cached = plan;
        this.loadedSignature = await this.signature();
    }

    async mutate(mutator: (plan: Plan) => void): Promise<Plan> {
        const plan = await this.load(true);
        mutator(plan);
        await this.save(plan);
        return plan;
    }

    /** Whether the on-disk file still matches what this store last loaded or wrote. */
    async matchesLoadedSignature(): Promise<boolean> {
        if (this.loadedSignature === null) return false;
        const current = await this.signature();
        return (
            current !== null &&
            current.mtime === this.loadedSignature.mtime &&
            current.size === this.loadedSignature.size
        );
    }

    private async signature(): Promise<FileSignature | null> {
        try {
            const info = await this.app.vault.adapter.stat(this.planPath);
            return info === null ? null : { mtime: info.mtime, size: info.size };
        } catch {
            return null;
        }
    }

    private async ensureFolder(folder: string): Promise<void> {
        const adapter = this.app.vault.adapter;
        const parts = folder.split("/").filter(Boolean);
        let current = "";
        for (const part of parts) {
            current = current ? `${current}/${part}` : part;
            if (!(await adapter.exists(current))) {
                await adapter.mkdir(current);
            }
        }
    }
}
