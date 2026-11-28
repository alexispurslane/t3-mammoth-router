import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  client,
  PROTOCOL_VERSION,
  type SessionNotification,
} from "@agentclientprotocol/sdk";
import { createRouterAgentApp } from "../src/acpAgent.ts";
import type { LoadedCatalogs } from "../src/catalog.ts";
import { formatCandidateCriterion, type OrchestratorCapabilities } from "../src/candidates.ts";
import type { RoutingDecision } from "../src/mammoth.ts";
import { SessionStore, type WorkerModelSelection } from "../src/sessionStore.ts";
import type {
  T3McpBridge,
  WorkerActivityPage,
  WorkerAttachmentUpload,
} from "../src/t3McpClient.ts";

const TEST_CAPABILITIES: OrchestratorCapabilities = {
  providers: [
    {
      providerInstanceId: "opencode_neuralwatt",
      driverKind: "opencode",
      displayName: "NeuralWatt",
      canRunCrossProviderChildTask: true,
      models: [
        {
          id: "neuralwatt/deepseek-v4.1-flash",
          label: "DeepSeek V4.1 Flash",
          favorite: true,
          options: [{ id: "variant", values: ["low", "high"], default: "high" }],
        },
      ],
    },
    {
      providerInstanceId: "claudeAgent",
      driverKind: "claudeAgent",
      displayName: "Claude",
      canRunCrossProviderChildTask: true,
      models: [
        {
          id: "claude-opus-5-5",
          label: "Claude Opus 5.5",
          favorite: true,
          options: [{ id: "effort", values: ["medium", "high"], default: "medium" }],
        },
      ],
    },
  ],
};

const TEST_CATALOGS: LoadedCatalogs = {
  modelsDev: {
    neuralwatt: {
      models: {
        "deepseek-v4.1-flash": {
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          description: "Fast coding model.",
          tool_call: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 1_000_000, output: 128_000 },
          cost: { input: 0.15, output: 0.6 },
        },
      },
    },
    anthropic: {
      models: {
        "claude-opus-5-5": {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          description: "Deep agentic coding model.",
          tool_call: true,
          modalities: { input: ["text", "image", "pdf"], output: ["text"] },
          limit: { context: 1_000_000, output: 128_000 },
          cost: { input: 4, output: 20 },
        },
      },
    },
  },
  artificialAnalysis: [],
};

class FakeT3McpBridge implements T3McpBridge {
  public startedTasks: Array<{ prompt: string; selection: WorkerModelSelection }> = [];
  public configuredSelections: Array<{ threadId: string; selection: WorkerModelSelection }> = [];
  public sentMessages: Array<{
    threadId: string;
    message: string;
    attachments: ReadonlyArray<WorkerAttachmentUpload>;
  }> = [];
  public cancelledTasks: string[] = [];
  private turnIndex = 0;

  async getCapabilities(): Promise<OrchestratorCapabilities> {
    return TEST_CAPABILITIES;
  }

  async startBackingWorker(input: {
    readonly prompt: string;
    readonly selection: WorkerModelSelection;
    readonly title?: string;
  }): Promise<{ readonly taskId: string; readonly childThreadId: string }> {
    this.startedTasks.push({ prompt: input.prompt, selection: input.selection });
    this.turnIndex = 1;
    return { taskId: "task-1", childThreadId: "worker-thread-1" };
  }

  async configureWorker(threadId: string, selection: WorkerModelSelection): Promise<void> {
    this.configuredSelections.push({ threadId, selection });
  }

  async sendToWorker(input: {
    readonly threadId: string;
    readonly message: string;
    readonly attachments?: ReadonlyArray<WorkerAttachmentUpload>;
  }): Promise<{ readonly runId: string; readonly taskId?: string }> {
    this.sentMessages.push({
      threadId: input.threadId,
      message: input.message,
      attachments: input.attachments ?? [],
    });
    this.turnIndex += 1;
    return { runId: `run-${this.turnIndex}`, taskId: `task-${this.turnIndex}` };
  }

  async readWorkerActivity(
    _threadId: string,
    afterPosition: number,
  ): Promise<WorkerActivityPage> {
    const items =
      this.turnIndex === 1
        ? [
            {
              position: 0,
              itemId: "item-1",
              type: "assistant_message",
              status: "completed",
              title: null,
              text: "Turn 1 handled by DeepSeek.",
            },
          ]
        : [
            {
              position: 1,
              itemId: "item-2",
              type: "tool_call",
              status: "completed",
              title: "Read src/index.ts",
              text: "ok",
            },
            {
              position: 2,
              itemId: "item-3",
              type: "assistant_message",
              status: "completed",
              title: null,
              text: "Turn 2 handled by Claude Opus.",
            },
          ];

    return {
      threadStatus: "idle",
      latestRunStatus: "completed",
      items: items.filter((item) => item.position > afterPosition),
    };
  }

  async cancelWorkerTask(taskId: string): Promise<void> {
    this.cancelledTasks.push(taskId);
  }
}

describe("createRouterAgentApp", () => {
  test("routes turn 1 via delegate_task and reroutes turn 2 on the same backing worker via t3_thread_configure + t3_thread_send", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "tmr-acp-"));
    try {
      const store = new SessionStore(stateDir);
      await store.load();
      const mcp = new FakeT3McpBridge();
      let routeCall = 0;

      const agentApp = createRouterAgentApp({
        sessionStore: store,
        t3Mcp: mcp,
        loadCatalogs: async () => TEST_CATALOGS,
        pollIntervalMs: 5,
        decideCandidate: async ({ candidates }): Promise<RoutingDecision> => {
          routeCall += 1;
          const targetModel = routeCall === 1 ? "neuralwatt/deepseek-v4.1-flash" : "claude-opus-5-5";
          const chosen = candidates.find((c) => c.modelId === targetModel)!;
          return { candidate: chosen, source: "mammoth", confidence: 0.91 };
        },
      });

      const notifications: SessionNotification[] = [];
      const testClient = client().onNotification("session/update", ({ params }) => {
        notifications.push(params);
      });

      await testClient.connectWith(agentApp, async (cx) => {
        const init = await cx.request("initialize", {
          protocolVersion: PROTOCOL_VERSION,
          clientCapabilities: {},
        });
        expect(init.agentCapabilities?.loadSession).toBe(true);
        expect(init.agentCapabilities?.promptCapabilities?.image).toBe(true);

        const created = await cx.request("session/new", {
          cwd: "/tmp/repo",
          mcpServers: [],
        });
        expect(created.sessionId.length).toBeGreaterThan(0);
        expect(created.configOptions?.[0]?.category).toBe("model");

        const turn1 = await cx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "What does package.json contain?" }],
        });
        expect(turn1.stopReason).toBe("end_turn");
        expect(mcp.startedTasks).toHaveLength(1);
        expect(mcp.startedTasks[0]?.selection.modelId).toBe("neuralwatt/deepseek-v4.1-flash");

        const turn2 = await cx.request("session/prompt", {
          sessionId: created.sessionId,
          prompt: [{ type: "text", text: "Refactor the entire concurrency scheduler." }],
        });
        expect(turn2.stopReason).toBe("end_turn");
        expect(mcp.configuredSelections).toHaveLength(1);
        expect(mcp.configuredSelections[0]?.threadId).toBe("worker-thread-1");
        expect(mcp.configuredSelections[0]?.selection.modelId).toBe("claude-opus-5-5");
        expect(mcp.sentMessages).toHaveLength(1);
        expect(mcp.sentMessages[0]?.threadId).toBe("worker-thread-1");
      });

      const relayedMessages = notifications
        .filter((n) => n.update.sessionUpdate === "agent_message_chunk")
        .map((n) => (n.update.sessionUpdate === "agent_message_chunk" && n.update.content.type === "text" ? n.update.content.text : ""));
      expect(relayedMessages.join("")).toContain("Turn 1 handled by DeepSeek.");
      expect(relayedMessages.join("")).toContain("Turn 2 handled by Claude Opus.");

      const relayedTools = notifications.filter((n) => n.update.sessionUpdate === "tool_call");
      expect(relayedTools).toHaveLength(1);
      store.checkInvariants();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test.each([
    { name: "offers every eligible model to the decision service", profile: "auto", opusUsed: 15, geminiUsed: 40, expected: ["claude-opus-5-5", "gpt-6.2-sol", "gemini-4-neon"] },
    { name: "allows Sol when Opus is exhausted", profile: "auto", opusUsed: 100, geminiUsed: 40, expected: ["gpt-6.2-sol", "gemini-4-neon"] },
    { name: "reserves Gemini in Auto when its remaining quota is low", profile: "auto", opusUsed: 15, geminiUsed: 96, expected: ["claude-opus-5-5", "gpt-6.2-sol"] },
    { name: "reserves Gemini in Fast when usage is unknown", profile: "fast", opusUsed: 15, geminiUsed: undefined, expected: ["claude-opus-5-5", "gpt-6.2-sol"] },
    { name: "reserves Gemini in Auto when usage is unknown", profile: "auto", opusUsed: 15, geminiUsed: undefined, expected: ["claude-opus-5-5", "gpt-6.2-sol"] },
    { name: "offers Gemini in Deep when its quota is low", profile: "deep", opusUsed: 15, geminiUsed: 96, expected: ["claude-opus-5-5", "gpt-6.2-sol", "gemini-4-neon"] },
    { name: "excludes Gemini in Deep when its quota is exhausted", profile: "deep", opusUsed: 15, geminiUsed: 100, expected: ["claude-opus-5-5", "gpt-6.2-sol"] },
    { name: "keeps Gemini when it is the only available model", profile: "auto", opusUsed: 100, solUsed: 100, geminiUsed: undefined, expected: ["gemini-4-neon"] },
    { name: "does not treat an expired quota window as exhausted", profile: "deep", opusUsed: 15, geminiUsed: 100, geminiReset: "past", expected: ["claude-opus-5-5", "gpt-6.2-sol", "gemini-4-neon"] },
    { name: "treats stale exhaustion as unknown", profile: "deep", opusUsed: 100, geminiUsed: 100, stale: true, expected: ["claude-opus-5-5", "gpt-6.2-sol", "gemini-4-neon"] },
    { name: "stops before dispatch when every eligible model is exhausted", profile: "deep", opusUsed: 100, solUsed: 100, geminiUsed: 100, expected: [] },
  ])("$name", async ({ profile, opusUsed, solUsed, geminiUsed, geminiReset, stale, expected }) => {
    const stateDir = await mkdtemp(join(tmpdir(), "tmr-quota-"));
    try {
      const store = new SessionStore(stateDir);
      await store.load();
      const opus = { providerInstanceId: "claudeAgent", modelId: "claude-opus-5-5" };
      const sol = { providerInstanceId: "codex", modelId: "gpt-6.2-sol" };
      const gemini = { providerInstanceId: "antigravity", modelId: "gemini-4-neon" };
      class QuotaWorker extends FakeT3McpBridge {
        override async getCapabilities(): Promise<OrchestratorCapabilities> {
          return {
            providers: [
              { providerInstanceId: opus.providerInstanceId, driverKind: "claudeAgent", displayName: "Claude", canRunCrossProviderChildTask: true, models: [{ id: opus.modelId, favorite: true }] },
              { providerInstanceId: sol.providerInstanceId, driverKind: "codex", displayName: "Codex", canRunCrossProviderChildTask: true, models: [{ id: sol.modelId, favorite: true }] },
              { providerInstanceId: gemini.providerInstanceId, driverKind: "antigravity", displayName: "Antigravity", canRunCrossProviderChildTask: true, models: [{ id: gemini.modelId, favorite: true }] },
            ],
          };
        }
      }
      const checkedAt = Date.now() - (stale ? 30 * 60_000 : 0);
      const resetsAt = checkedAt + 60 * 60_000;
      const quotas = new Map([
        [opus.providerInstanceId, { checkedAt, windows: [
          { id: "seven_day", weekly: true, usedPercent: opusUsed, resetsAt },
          { id: "seven_day_fable", weekly: true, usedPercent: 100, resetsAt },
        ] }],
        [sol.providerInstanceId, { checkedAt, windows: [{ id: "primary", weekly: true, usedPercent: solUsed ?? 18, resetsAt }] }],
        [gemini.providerInstanceId, { checkedAt, windows: [
          { id: "3p-weekly", weekly: true, usedPercent: 100, resetsAt },
          ...(geminiUsed === undefined ? [] : [{ id: "gemini-weekly", weekly: true, usedPercent: geminiUsed, resetsAt: geminiReset === "past" ? checkedAt - 1 : resetsAt }]),
        ] }],
      ]);
      const worker = new QuotaWorker();
      const seenModels: string[] = [];
      const criteria: string[] = [];
      const app = createRouterAgentApp({
        sessionStore: store,
        t3Mcp: worker,
        loadCatalogs: async () => TEST_CATALOGS,
        loadProviderUsage: async () => quotas,
        routingPreferences: { conserveQuotaFor: [gemini] },
        pollIntervalMs: 1,
        decideCandidate: async ({ candidates }) => {
          seenModels.push(...candidates.map(c => c.modelId));
          criteria.push(...candidates.map(candidate => formatCandidateCriterion(candidate)));
          return { candidate: candidates[0]!, source: "mammoth", confidence: 0.8 };
        },
      });
      const messages: string[] = [];
      const testClient = client().onNotification("session/update", ({ params: { update } }) => {
        if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
          messages.push(update.content.text);
        }
      });
      await testClient.connectWith(app, async cx => {
        await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
        const { sessionId } = await cx.request("session/new", { cwd: "/tmp/repo", mcpServers: [] });
        await cx.request("session/set_config_option", { sessionId, configId: "model", value: profile });
        await cx.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Review the export." }] });
      });

      expect(seenModels).toEqual([...expected]);
      expect(worker.startedTasks[0]?.selection.modelId).toBe(expected[0]);
      if (opusUsed === 15) expect(criteria[0]).toContain("85% remaining");
      if (expected.length === 0) {
        expect(worker.startedTasks).toEqual([]);
        expect(messages.join("")).toContain("exhausted their reported subscription quotas");
      }
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("relays incremental deltas for in-progress items without losing trailing chunks", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "tmr-acp-stream-"));
    try {
      const store = new SessionStore(stateDir);
      await store.load();
      let poll = 0;

      const streamingMcp: T3McpBridge = {
        getCapabilities: async () => TEST_CAPABILITIES,
        startBackingWorker: async () => ({ taskId: "t-stream", childThreadId: "w-stream" }),
        configureWorker: async () => {},
        sendToWorker: async () => ({ runId: "r-1", taskId: "t-stream" }),
        cancelWorkerTask: async () => {},
        readWorkerActivity: async (_threadId, afterPosition) => {
          poll += 1;
          const item =
            poll === 1
              ? {
                  position: 0,
                  itemId: "msg-1",
                  type: "assistant_message",
                  status: "in_progress",
                  title: null,
                  text: "Hello ",
                }
              : {
                  position: 0,
                  itemId: "msg-1",
                  type: "assistant_message",
                  status: "completed",
                  title: null,
                  text: "Hello world!",
                };
          return {
            threadStatus: poll === 1 ? "running" : "idle",
            latestRunStatus: poll === 1 ? "running" : "completed",
            items: item.position > afterPosition ? [item] : [],
          };
        },
      };

      const agentApp = createRouterAgentApp({
        sessionStore: store,
        t3Mcp: streamingMcp,
        loadCatalogs: async () => TEST_CATALOGS,
        pollIntervalMs: 5,
        decideCandidate: async ({ candidates }) => ({
          candidate: candidates[0]!,
          source: "mammoth",
          confidence: 0.8,
        }),
      });

      const chunks: string[] = [];
      const testClient = client().onNotification("session/update", ({ params }) => {
        if (
          params.update.sessionUpdate === "agent_message_chunk" &&
          params.update.content.type === "text"
        ) {
          chunks.push(params.update.content.text);
        }
      });

      await testClient.connectWith(agentApp, async (cx) => {
        await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
        const s = await cx.request("session/new", { cwd: "/tmp/repo", mcpServers: [] });
        const res = await cx.request("session/prompt", {
          sessionId: s.sessionId,
          prompt: [{ type: "text", text: "Say hi" }],
        });
        expect(res.stopReason).toBe("end_turn");
      });

      expect(chunks).toEqual(["Hello ", "world!"]);
      store.checkInvariants();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test.each([
    { name: "html_preview", output: { content: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }] }, failed: false },
    { name: "html_render", output: { htmlRender: { attachmentId: "worker-attachment", title: "Relay check", height: 120, heights: [[320, 140]] } }, failed: false },
    { name: "html_render", output: JSON.stringify({ htmlRender: { attachmentId: "worker-attachment", title: "Relay check", height: 120 } }), failed: false },
    { name: "html_render", output: { isError: true, content: [{ type: "text", text: "Invalid page" }] }, failed: true },
  ])("streams $name before completion and preserves its result exactly once (failed=$failed)", async ({ name, output, failed }) => {
    const stateDir = await mkdtemp(join(tmpdir(), "tmr-html-relay-"));
    const started = Promise.withResolvers<void>();
    try {
      const store = new SessionStore(stateDir);
      await store.load();
      const input = { html: "<p>Relay check</p>", title: "Relay check", height: 120 };
      let poll = 0;
      class HtmlWorker extends FakeT3McpBridge {
        override async readWorkerActivity(): Promise<WorkerActivityPage> {
          poll++;
          if (poll === 2) await Promise.race([started.promise, Bun.sleep(150)]);
          const done = poll >= 3;
          const tool = {
            position: 1, itemId: "html", type: "dynamic_tool", title: null,
            status: done ? (failed ? "failed" : "completed") : "running",
            text: JSON.stringify({ toolName: `t3-code.${name}`, input, ...(done ? { output } : {}) }),
          };
          return {
            latestRunStatus: done ? "completed" : "running", threadStatus: done ? "idle" : "running",
            items: [
              { position: 0, itemId: "thought", type: "reasoning", status: "completed", title: null, text: "Checking" },
              tool,
              ...(done ? [{ position: 2, itemId: "reply", type: "assistant_message", status: "completed", title: null, text: "Done" }] : []),
            ],
          };
        }
      }
      const app = createRouterAgentApp({
        sessionStore: store, t3Mcp: new HtmlWorker(), loadCatalogs: async () => TEST_CATALOGS,
        pollIntervalMs: 1, decideCandidate: async ({ candidates }) => ({ candidate: candidates[0]!, source: "mammoth", confidence: 1 }),
      });
      const updates: SessionNotification["update"][] = [];
      let startPoll = 0;
      const listener = client().onNotification("session/update", ({ params: { update } }) => {
        if (update.sessionUpdate === "tool_call") {
          startPoll = poll;
          started.resolve();
        }
        updates.push(update);
      });
      await listener.connectWith(app, async cx => {
        await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
        const { sessionId } = await cx.request("session/new", { cwd: "/tmp", mcpServers: [] });
        await cx.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Show a preview" }] });
      });
      const relevant = updates.filter(u => u.sessionUpdate === "tool_call" || u.sessionUpdate === "tool_call_update" ||
        ((u.sessionUpdate === "agent_message_chunk" || u.sessionUpdate === "agent_thought_chunk") &&
          u.content.type === "text" && ["Checking", "Done"].includes(u.content.text)));
      expect(relevant.map(u => u.sessionUpdate)).toEqual(["agent_thought_chunk", "tool_call", "tool_call_update", "agent_message_chunk"]);
      expect(startPoll).toBeLessThan(3);
      expect(relevant[1]).toMatchObject({ toolCallId: "html", status: "in_progress", title: `t3-code.${name}`,
        _meta: { is_mcp_tool_call: true }, rawInput: { server: "t3-code", tool: name, arguments: input } });
      expect(relevant[2]).toMatchObject({ toolCallId: "html", status: failed ? "failed" : "completed", rawOutput: output });
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("relays a worker command with its input, live output, and final status", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "tmr-acp-command-"));
    try {
      const store = new SessionStore(stateDir);
      await store.load();
      const command = "printf 'one\\ntwo\\n'";
      const stem = `$ ${command}`;
      const snapshots = [
        { status: "running", text: stem },
        { status: "running", text: `${stem}\none\n` },
        { status: "running", text: `${stem}\none\n` },
        { status: "completed", text: `${stem}\none\ntwo\n` },
      ];
      let poll = 0;
      class CommandWorker extends FakeT3McpBridge {
        override async readWorkerActivity(): Promise<WorkerActivityPage> {
          const snapshot = snapshots[poll++]!;
          return {
            threadStatus: snapshot.status,
            latestRunStatus: snapshot.status,
            items: [
              { position: 0, itemId: "cmd-1", type: "command_execution", title: null, ...snapshot },
              ...(snapshot.status === "completed"
                ? [{
                    position: 1,
                    itemId: "cmd-2",
                    type: "command_execution",
                    title: null,
                    status: "failed",
                    text: "$ cat missing.txt\ncat: missing.txt: No such file or directory",
                  }]
                : []),
            ],
          };
        }
      }

      const app = createRouterAgentApp({
        sessionStore: store,
        t3Mcp: new CommandWorker(),
        loadCatalogs: async () => TEST_CATALOGS,
        pollIntervalMs: 1,
        decideCandidate: async ({ candidates }) => ({
          candidate: candidates[0]!,
          source: "mammoth",
          confidence: 0.8,
        }),
      });
      const toolUpdates: SessionNotification["update"][] = [];
      const testClient = client().onNotification("session/update", ({ params: { update } }) => {
        if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
          toolUpdates.push(update);
        }
      });
      await testClient.connectWith(app, async (cx) => {
        await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
        const { sessionId } = await cx.request("session/new", { cwd: "/tmp/repo", mcpServers: [] });
        await cx.request("session/prompt", { sessionId, prompt: [{ type: "text", text: "Print two lines" }] });
      });

      expect(toolUpdates).toEqual([
        {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-1",
          title: command,
          kind: "execute",
          status: "in_progress",
          rawInput: { command },
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-1",
          status: "in_progress",
          rawOutput: "one\n",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "cmd-1",
          status: "completed",
          rawOutput: "one\ntwo\n",
        },
        {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-2",
          title: "cat missing.txt",
          kind: "execute",
          status: "failed",
          rawInput: { command: "cat missing.txt" },
          rawOutput: "cat: missing.txt: No such file or directory",
        },
      ]);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("handles session/set_config_option, session/load, and session/cancel cleanly", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "tmr-acp-cancel-"));
    try {
      const store = new SessionStore(stateDir);
      await store.load();
      const cancelled: string[] = [];
      let seenProfile: string | undefined;

      const hangingMcp: T3McpBridge = {
        getCapabilities: async () => TEST_CAPABILITIES,
        startBackingWorker: async () => ({ taskId: "t-hang", childThreadId: "w-hang" }),
        configureWorker: async () => {},
        sendToWorker: async () => ({ runId: "r-1", taskId: "t-hang" }),
        cancelWorkerTask: async (taskId) => {
          cancelled.push(taskId);
        },
        readWorkerActivity: async () => ({
          threadStatus: "running",
          latestRunStatus: "running",
          items: [],
        }),
      };

      const agentApp = createRouterAgentApp({
        sessionStore: store,
        t3Mcp: hangingMcp,
        loadCatalogs: async () => TEST_CATALOGS,
        pollIntervalMs: 10,
        decideCandidate: async ({ profile, candidates }) => {
          seenProfile = profile;
          return { candidate: candidates[0]!, source: "mammoth", confidence: 0.7 };
        },
      });

      const testClient = client();
      await testClient.connectWith(agentApp, async (cx) => {
        await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
        const s = await cx.request("session/new", { cwd: "/tmp/repo", mcpServers: [] });
        const cfg = await cx.request("session/set_config_option", {
          sessionId: s.sessionId,
          configId: "model",
          value: "deep",
        });
        expect(cfg.configOptions[0]?.type).toBe("select");

        const loaded = await cx.request("session/load", {
          sessionId: s.sessionId,
          cwd: "/tmp/repo",
          mcpServers: [],
        });
        expect(loaded?.configOptions?.[0]?.type).toBe("select");

        const promptPromise = cx.request("session/prompt", {
          sessionId: s.sessionId,
          prompt: [{ type: "text", text: "Long task" }],
        });
        setTimeout(() => {
          void cx.notify("session/cancel", { sessionId: s.sessionId });
        }, 25);
        const res = await promptPromise;
        expect(res.stopReason).toBe("cancelled");
      });

      expect(seenProfile).toBe("deep");
      expect(cancelled).toEqual(["t-hang"]);
      store.checkInvariants();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });

  test("forwards image and pdf attachments, skips redundant configure when selection stays identical, and persists modalities", async () => {
    const stateDir = await mkdtemp(join(tmpdir(), "tmr-acp-att-"));
    try {
      const store = new SessionStore(stateDir);
      await store.load();
      const mcp = new FakeT3McpBridge();
      const seenCandidateModelsPerTurn: string[][] = [];

      const agentApp = createRouterAgentApp({
        sessionStore: store,
        t3Mcp: mcp,
        loadCatalogs: async () => TEST_CATALOGS,
        pollIntervalMs: 5,
        decideCandidate: async ({ candidates }) => {
          seenCandidateModelsPerTurn.push([...new Set(candidates.map((c) => c.modelId))]);
          const claude = candidates.find((c) => c.modelId === "claude-opus-5-5")!;
          return { candidate: claude, source: "mammoth", confidence: 0.9 };
        },
      });

      const testClient = client();
      await testClient.connectWith(agentApp, async (cx) => {
        await cx.request("initialize", { protocolVersion: PROTOCOL_VERSION, clientCapabilities: {} });
        const s = await cx.request("session/new", { cwd: "/tmp/repo", mcpServers: [] });

        await cx.request("session/prompt", {
          sessionId: s.sessionId,
          prompt: [
            { type: "text", text: "Summarize this PDF" },
            {
              type: "resource",
              resource: {
                uri: "file:///tmp/spec.pdf",
                mimeType: "application/pdf",
                blob: Buffer.from("pdf-bytes").toString("base64"),
              },
            },
          ],
        });

        await cx.request("session/prompt", {
          sessionId: s.sessionId,
          prompt: [
            { type: "text", text: "Now inspect this screenshot" },
            {
              type: "image",
              mimeType: "image/png",
              data: Buffer.from("png-bytes").toString("base64"),
            },
          ],
        });
      });

      // PDF on turn 1 excluded DeepSeek; turn 2 kept PDF modality requirement and skipped redundant configure
      expect(seenCandidateModelsPerTurn[0]).toEqual(["claude-opus-5-5"]);
      expect(seenCandidateModelsPerTurn[1]).toEqual(["claude-opus-5-5"]);
      expect(mcp.configuredSelections).toHaveLength(0);
      expect(mcp.sentMessages).toHaveLength(2);
      expect(mcp.sentMessages[0]?.attachments[0]?.mimeType).toBe("application/pdf");
      expect(mcp.sentMessages[1]?.attachments[0]?.mimeType).toBe("image/png");
      store.checkInvariants();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
});
