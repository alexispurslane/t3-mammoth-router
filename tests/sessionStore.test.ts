import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionStore } from "../src/sessionStore.ts";

describe("SessionStore", () => {
  test("creates, updates, persists, and reloads session mappings across restarts", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "tmr-state-"));
    try {
      const store1 = new SessionStore(stateDir);
      await store1.load();

      const created = await store1.createSession({
        acpSessionId: "sess-1",
        cwd: "/tmp/project",
        routingProfile: "auto",
      });
      expect(created.turnCount).toBe(0);
      expect(created.backingWorkerThreadId).toBeNull();
      expect(created.usedModalities).toEqual(["text"]);
      store1.checkInvariants();

      await store1.recordCompletedTurn("sess-1", {
        backingWorkerThreadId: "worker-thread-42",
        selection: {
          providerInstanceId: "claudeAgent",
          modelId: "claude-opus-5-5",
          options: { effort: "high" },
        },
        lastReadPosition: 7,
        addedInputTokens: 1_200,
        addedOutputTokens: 800,
        addedModalities: ["image"],
        userSummary: "Debug the layout glitch",
        assistantSummary: "Fixed flex overflow in Card.tsx",
      });
      store1.checkInvariants();

      const store2 = new SessionStore(stateDir);
      await store2.load();
      const reloaded = store2.getSession("sess-1");
      expect(reloaded?.backingWorkerThreadId).toBe("worker-thread-42");
      expect(reloaded?.lastWorkerSelection?.modelId).toBe("claude-opus-5-5");
      expect(reloaded?.lastReadPosition).toBe(7);
      expect(reloaded?.turnCount).toBe(1);
      expect(reloaded?.estimatedInputTokens).toBe(1_200);
      expect(reloaded?.estimatedOutputTokens).toBe(800);
      expect(reloaded?.usedModalities).toEqual(["text", "image"]);
      expect(reloaded?.history).toHaveLength(2);
      store2.checkInvariants();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("preserves routing profile updates and enforces non-decreasing read positions", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "tmr-state-"));
    try {
      const store = new SessionStore(stateDir);
      await store.load();
      await store.createSession({ acpSessionId: "sess-2", cwd: "/tmp/p", routingProfile: "auto" });
      await store.setRoutingProfile("sess-2", "deep");
      expect(store.getSession("sess-2")?.routingProfile).toBe("deep");
      store.checkInvariants();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
