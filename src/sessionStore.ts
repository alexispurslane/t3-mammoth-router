import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InputModality } from "./candidates.ts";
import type { HistoryTurnSummary, RoutingProfile } from "./mammoth.ts";

export interface WorkerModelSelection {
  readonly providerInstanceId: string;
  readonly modelId: string;
  readonly options: Readonly<Record<string, string>>;
}

export interface SessionRecord {
  readonly acpSessionId: string;
  readonly cwd: string;
  readonly routingProfile: RoutingProfile;
  readonly backingWorkerThreadId: string | null;
  readonly lastWorkerSelection: WorkerModelSelection | null;
  readonly lastReadPosition: number;
  readonly turnCount: number;
  readonly usedModalities: ReadonlyArray<InputModality>;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly history: ReadonlyArray<HistoryTurnSummary>;
}

export interface CompletedTurnUpdate {
  readonly backingWorkerThreadId: string;
  readonly selection: WorkerModelSelection;
  readonly lastReadPosition: number;
  readonly addedInputTokens: number;
  readonly addedOutputTokens: number;
  readonly addedModalities: ReadonlyArray<InputModality>;
  readonly userSummary: string;
  readonly assistantSummary: string;
}

const MAX_HISTORY_ENTRIES = 24;

/** Rough character-to-token estimate used when T3 MCP does not report exact token counts. */
export function estimateTextTokens(text: string): number {
  return text.length === 0 ? 0 : Math.ceil(text.length / 4);
}

/** Fixed token allowance per non-text attachment block. */
export function estimateAttachmentTokens(modality: InputModality): number {
  if (modality === "image") return 1_024;
  if (modality === "pdf" || modality === "audio" || modality === "video") return 2_048;
  return 0;
}

/**
 * Compare two WorkerModelSelections for exact equality so turn 2+ skips
 * redundant `t3_thread_configure` calls when the chosen model did not change.
 */
export function workerSelectionsEqual(
  a: WorkerModelSelection | null,
  b: WorkerModelSelection | null,
): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.providerInstanceId !== b.providerInstanceId || a.modelId !== b.modelId) return false;
  const keysA = Object.keys(a.options);
  const keysB = Object.keys(b.options);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => a.options[k] === b.options[k]);
}

/**
 * Persistent store owning the mapping from ACP sessions to T3 backing worker threads.
 *
 * Invariants (verified on demand by `checkInvariants()`):
 * 1. Every map key equals `record.acpSessionId`.
 * 2. `turnCount >= 0`, `estimatedInputTokens >= 0`, `estimatedOutputTokens >= 0`, `lastReadPosition >= -1`.
 * 3. `usedModalities` always includes `"text"` with no duplicates.
 * 4. Whenever `turnCount > 0`, `backingWorkerThreadId` is a non-empty string.
 */
export class SessionStore {
  private readonly stateDir: string;
  private readonly filePath: string;
  private readonly sessions = new Map<string, SessionRecord>();

  constructor(stateDir: string) {
    this.stateDir = stateDir;
    this.filePath = join(stateDir, "sessions.json");
  }

  async load(): Promise<void> {
    this.sessions.clear();
    try {
      const raw = await readFile(this.filePath, "utf8");
      const parsed = JSON.parse(raw) as Record<string, SessionRecord>;
      for (const [id, record] of Object.entries(parsed)) {
        if (record && typeof record.acpSessionId === "string") {
          this.sessions.set(id, record);
        }
      }
    } catch {
      // Fresh state directory or missing sessions file.
    }
  }

  getSession(acpSessionId: string): SessionRecord | undefined {
    return this.sessions.get(acpSessionId);
  }

  async createSession(input: {
    readonly acpSessionId: string;
    readonly cwd: string;
    readonly routingProfile: RoutingProfile;
  }): Promise<SessionRecord> {
    const record: SessionRecord = {
      acpSessionId: input.acpSessionId,
      cwd: input.cwd,
      routingProfile: input.routingProfile,
      backingWorkerThreadId: null,
      lastWorkerSelection: null,
      lastReadPosition: -1,
      turnCount: 0,
      usedModalities: ["text"],
      estimatedInputTokens: 0,
      estimatedOutputTokens: 0,
      history: [],
    };
    this.sessions.set(record.acpSessionId, record);
    await this.persist();
    return record;
  }

  async setRoutingProfile(acpSessionId: string, profile: RoutingProfile): Promise<SessionRecord> {
    const existing = this.sessions.get(acpSessionId);
    if (!existing) {
      throw new Error(`Unknown ACP session "${acpSessionId}"`);
    }
    const updated: SessionRecord = { ...existing, routingProfile: profile };
    this.sessions.set(acpSessionId, updated);
    await this.persist();
    return updated;
  }

  async recordCompletedTurn(
    acpSessionId: string,
    update: CompletedTurnUpdate,
  ): Promise<SessionRecord> {
    const existing = this.sessions.get(acpSessionId);
    if (!existing) {
      throw new Error(`Unknown ACP session "${acpSessionId}"`);
    }

    const modalities = new Set<InputModality>(existing.usedModalities);
    modalities.add("text");
    for (const mod of update.addedModalities) {
      modalities.add(mod);
    }

    const nextHistory = [
      ...existing.history,
      { role: "user" as const, summary: update.userSummary },
      { role: "assistant" as const, summary: update.assistantSummary },
    ].slice(-MAX_HISTORY_ENTRIES);

    const updated: SessionRecord = {
      ...existing,
      backingWorkerThreadId: update.backingWorkerThreadId,
      lastWorkerSelection: update.selection,
      lastReadPosition: Math.max(existing.lastReadPosition, update.lastReadPosition),
      turnCount: existing.turnCount + 1,
      usedModalities: [...modalities],
      estimatedInputTokens: existing.estimatedInputTokens + Math.max(0, update.addedInputTokens),
      estimatedOutputTokens: existing.estimatedOutputTokens + Math.max(0, update.addedOutputTokens),
      history: nextHistory,
    };
    this.sessions.set(acpSessionId, updated);
    await this.persist();
    return updated;
  }

  /** Verify all SessionStore invariants; throws if any invariant is violated. */
  checkInvariants(): void {
    for (const [key, rec] of this.sessions.entries()) {
      if (key !== rec.acpSessionId) {
        throw new Error(`Session key mismatch: "${key}" !== "${rec.acpSessionId}"`);
      }
      if (rec.turnCount < 0 || rec.estimatedInputTokens < 0 || rec.estimatedOutputTokens < 0) {
        throw new Error(`Negative counter in session "${key}"`);
      }
      if (rec.lastReadPosition < -1) {
        throw new Error(`Invalid lastReadPosition ${rec.lastReadPosition} in session "${key}"`);
      }
      const uniqueMods = new Set(rec.usedModalities);
      if (!uniqueMods.has("text") || uniqueMods.size !== rec.usedModalities.length) {
        throw new Error(`Invalid usedModalities in session "${key}"`);
      }
      if (rec.turnCount > 0 && (!rec.backingWorkerThreadId || rec.backingWorkerThreadId.length === 0)) {
        throw new Error(`Session "${key}" has turnCount=${rec.turnCount} without backingWorkerThreadId`);
      }
    }
  }

  private async persist(): Promise<void> {
    await mkdir(this.stateDir, { recursive: true });
    const serialized = JSON.stringify(Object.fromEntries(this.sessions.entries()), null, 2);
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, serialized, "utf8");
    await rename(tmp, this.filePath);
  }
}
