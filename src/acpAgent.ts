import {
  agent,
  PROTOCOL_VERSION,
  RequestError,
  type AgentApp,
  type AgentContext,
  type ContentBlock,
  type SessionConfigOption,
} from "@agentclientprotocol/sdk";
import {
  buildRoutingCandidates,
  type InputModality,
  type RoutingCandidate,
} from "./candidates.ts";
import type { LoadedCatalogs } from "./catalog.ts";
import { applyRoutingPolicy, type RoutingPreferences } from "./routingPolicy.ts";
import type { ProviderUsageSnapshots } from "./t3UsageClient.ts";
import {
  buildDecisionState,
  type RoutingDecision,
  type RoutingProfile,
} from "./mammoth.ts";
import {
  estimateAttachmentTokens,
  estimateTextTokens,
  workerSelectionsEqual,
  type SessionStore,
  type WorkerModelSelection,
} from "./sessionStore.ts";
import type {
  T3McpBridge,
  WorkerActivityItem,
  WorkerAttachmentUpload,
} from "./t3McpClient.ts";

export interface RouterAgentDeps {
  readonly sessionStore: SessionStore;
  readonly t3Mcp: T3McpBridge;
  readonly loadCatalogs: () => Promise<LoadedCatalogs>;
  readonly loadProviderUsage?: () => Promise<ProviderUsageSnapshots>;
  readonly routingPreferences?: RoutingPreferences;
  readonly decideCandidate: (input: {
    readonly profile: RoutingProfile;
    readonly currentSelection: WorkerModelSelection | null;
    readonly state: string;
    readonly candidates: ReadonlyArray<RoutingCandidate>;
  }) => Promise<RoutingDecision>;
  readonly pollIntervalMs: number;
}

interface ExtractedPrompt {
  readonly text: string;
  readonly modalities: ReadonlyArray<InputModality>;
  readonly attachments: ReadonlyArray<WorkerAttachmentUpload>;
  readonly estimatedTokens: number;
}

const TERMINAL_RUN_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "failed",
  "interrupted",
  "cancelled",
  "canceled",
  "error",
]);

const TERMINAL_THREAD_STATUSES: ReadonlySet<string> = new Set([
  "idle",
  "completed",
  "failed",
  "error",
]);

function isRoutingProfile(value: string): value is RoutingProfile {
  return value === "auto" || value === "fast" || value === "deep";
}

function buildRoutingProfileConfigOptions(current: RoutingProfile): SessionConfigOption[] {
  return [
    {
      type: "select",
      id: "model",
      name: "Routing profile",
      description: "Bias Mammoth-1 model routing across your favorited T3 Code models.",
      category: "model",
      currentValue: current,
      options: [
        { value: "auto", name: "Auto (Balanced)", description: "Balance quality, speed, and cost" },
        { value: "fast", name: "Fast (Low latency)", description: "Favor speed and lower cost" },
        { value: "deep", name: "Deep (Max quality)", description: "Favor top benchmarks and effort" },
      ],
    },
  ];
}

function modalityFromMimeType(mimeType: string): InputModality {
  const lower = mimeType.toLowerCase();
  if (lower.startsWith("image/")) return "image";
  if (lower === "application/pdf") return "pdf";
  if (lower.startsWith("audio/")) return "audio";
  if (lower.startsWith("video/")) return "video";
  return "text";
}

function extractPromptContent(blocks: ReadonlyArray<ContentBlock>): ExtractedPrompt {
  const textParts: string[] = [];
  const modalities = new Set<InputModality>(["text"]);
  const attachments: WorkerAttachmentUpload[] = [];
  let estimatedTokens = 0;

  let attachmentIndex = 0;
  for (const block of blocks) {
    if (block.type === "text") {
      textParts.push(block.text);
      estimatedTokens += estimateTextTokens(block.text);
    } else if (block.type === "image") {
      modalities.add("image");
      estimatedTokens += estimateAttachmentTokens("image");
      attachmentIndex += 1;
      const bytes = Uint8Array.from(Buffer.from(block.data, "base64"));
      attachments.push({
        type: "image",
        name: `image-${attachmentIndex}.${block.mimeType.split("/")[1] ?? "png"}`,
        mimeType: block.mimeType,
        bytes,
      });
    } else if (block.type === "audio") {
      modalities.add("audio");
      estimatedTokens += estimateAttachmentTokens("audio");
      attachmentIndex += 1;
      const bytes = Uint8Array.from(Buffer.from(block.data, "base64"));
      attachments.push({
        type: "file",
        name: `audio-${attachmentIndex}.${block.mimeType.split("/")[1] ?? "bin"}`,
        mimeType: block.mimeType,
        bytes,
      });
    } else if (block.type === "resource") {
      const resource = block.resource;
      if ("text" in resource && typeof resource.text === "string") {
        textParts.push(resource.text);
        estimatedTokens += estimateTextTokens(resource.text);
      } else if ("blob" in resource && typeof resource.blob === "string") {
        const mime = resource.mimeType ?? "application/octet-stream";
        const mod = modalityFromMimeType(mime);
        modalities.add(mod);
        estimatedTokens += estimateAttachmentTokens(mod);
        attachmentIndex += 1;
        attachments.push({
          type: mod === "image" ? "image" : "file",
          name: resource.uri.split("/").pop() || `attachment-${attachmentIndex}`,
          mimeType: mime,
          bytes: Uint8Array.from(Buffer.from(resource.blob, "base64")),
        });
      }
    } else if (block.type === "resource_link") {
      textParts.push(`[Resource: ${block.name} (${block.uri})]`);
      estimatedTokens += estimateTextTokens(block.uri);
      if (block.mimeType) {
        const mod = modalityFromMimeType(block.mimeType);
        modalities.add(mod);
      }
    }
  }

  return {
    text: textParts.join("\n\n").trim(),
    modalities: [...modalities],
    attachments,
    estimatedTokens,
  };
}

function formatSelectionLabel(candidate: RoutingCandidate): string {
  const effort =
    candidate.effortOptionId && candidate.effortValue
      ? ` (${candidate.effortOptionId}=${candidate.effortValue})`
      : "";
  return `${candidate.providerDisplayName} / ${candidate.modelName}${effort}`;
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function emitSessionText(
  clientCtx: AgentContext,
  sessionId: string,
  kind: "agent_message_chunk" | "agent_thought_chunk",
  text: string,
): Promise<void> {
  if (text.length === 0) return;
  await clientCtx.notify("session/update", {
    sessionId,
    update: {
      sessionUpdate: kind,
      content: { type: "text", text },
    },
  });
}

function mapToolStatus(status: string): "pending" | "in_progress" | "completed" | "failed" {
  if (status === "completed") return "completed";
  if (TERMINAL_RUN_STATUSES.has(status)) return "failed";
  if (status === "pending" || status === "queued") return "pending";
  return "in_progress";
}

interface RelayedToolCall {
  readonly status: ReturnType<typeof mapToolStatus>;
  readonly output: string;
}

/** T3 MCP renders command activity as "$ " plus the command, then the output on the next line. */
function commandFromActivity(item: WorkerActivityItem): { command: string; output: string } {
  const text = item.text ?? "";
  if (!text.startsWith("$ ")) {
    return { command: item.title ?? "Run command", output: text };
  }
  const newline = text.indexOf("\n");
  return newline === -1
    ? { command: text.slice(2), output: "" }
    : { command: text.slice(2, newline), output: text.slice(newline + 1) };
}

/**
 * Create the ACP v1 AgentApp implementing Design 2 (T3-backed ACP relay).
 */
export function createRouterAgentApp(deps: RouterAgentDeps): AgentApp {
  const activeTurns = new Map<
    string,
    { readonly controller: AbortController; taskId: string | undefined }
  >();

  return agent({ name: "t3-mammoth-router" })
    .onRequest("initialize", async () => ({
      protocolVersion: PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: {
          image: true,
          audio: true,
          embeddedContext: true,
        },
      },
      agentInfo: {
        name: "t3-mammoth-router",
        title: "T3 Mammoth Router",
        version: "0.1.0",
      },
    }))
    .onRequest("session/new", async ({ params }) => {
      const sessionId = crypto.randomUUID();
      await deps.sessionStore.createSession({
        acpSessionId: sessionId,
        cwd: params.cwd,
        routingProfile: "auto",
      });
      return {
        sessionId,
        configOptions: buildRoutingProfileConfigOptions("auto"),
      };
    })
    .onRequest("session/load", async ({ params }) => {
      const existing =
        deps.sessionStore.getSession(params.sessionId) ??
        (await deps.sessionStore.createSession({
          acpSessionId: params.sessionId,
          cwd: params.cwd,
          routingProfile: "auto",
        }));
      return {
        configOptions: buildRoutingProfileConfigOptions(existing.routingProfile),
      };
    })
    .onRequest("session/resume", async ({ params }) => {
      const existing =
        deps.sessionStore.getSession(params.sessionId) ??
        (await deps.sessionStore.createSession({
          acpSessionId: params.sessionId,
          cwd: params.cwd,
          routingProfile: "auto",
        }));
      return {
        configOptions: buildRoutingProfileConfigOptions(existing.routingProfile),
      };
    })
    .onRequest("session/set_config_option", async ({ params }) => {
      if (params.configId !== "model" || typeof params.value !== "string" || !isRoutingProfile(params.value)) {
        throw RequestError.invalidParams({
          message: `Unsupported config option "${params.configId}"`,
        });
      }
      const updated = await deps.sessionStore.setRoutingProfile(params.sessionId, params.value);
      return {
        configOptions: buildRoutingProfileConfigOptions(updated.routingProfile),
      };
    })
    .onNotification("session/cancel", async ({ params }) => {
      const active = activeTurns.get(params.sessionId);
      if (!active) return;
      active.controller.abort();
      if (active.taskId) {
        try {
          await deps.t3Mcp.cancelWorkerTask(active.taskId);
        } catch (error) {
          console.error(`[router] failed to cancel worker task ${active.taskId}: ${String(error)}`);
        }
      }
    })
    .onRequest("session/prompt", async ({ params, client: clientCtx, signal }) => {
      const session = deps.sessionStore.getSession(params.sessionId);
      if (!session) {
        throw RequestError.invalidParams({ message: `Unknown session "${params.sessionId}"` });
      }

      const turnController = new AbortController();
      const onParentAbort = () => turnController.abort();
      signal.addEventListener("abort", onParentAbort, { once: true });
      const activeEntry: { readonly controller: AbortController; taskId: string | undefined } = {
        controller: turnController,
        taskId: undefined,
      };
      activeTurns.set(params.sessionId, activeEntry);

      try {
        const prompt = extractPromptContent(params.prompt);
        const promptText = prompt.text.length > 0 ? prompt.text : "(Attachment-only prompt)";

        const [capabilities, catalogs, usage] = await Promise.all([
          deps.t3Mcp.getCapabilities(),
          deps.loadCatalogs(),
          deps.loadProviderUsage?.(),
        ]);

        const requiredModalities = new Set<InputModality>([
          ...session.usedModalities,
          ...prompt.modalities,
        ]);
        const estimatedInputAfterPrompt = session.estimatedInputTokens + prompt.estimatedTokens;

        const { candidates: eligibleCandidates, relaxedFilter } = buildRoutingCandidates({
          capabilities,
          catalogs,
          session: {
            turnCount: session.turnCount,
            requiredModalities,
            estimatedSessionInputTokens: estimatedInputAfterPrompt,
            estimatedSessionOutputTokens: session.estimatedOutputTokens,
          },
        });

        const candidates = applyRoutingPolicy({
          candidates: eligibleCandidates,
          snapshots: usage ?? new Map(),
          ...(deps.routingPreferences ? { preferences: deps.routingPreferences } : {}),
          profile: session.routingProfile,
          now: Date.now(),
        });
        if (candidates.length === 0) {
          await emitSessionText(
            clientCtx,
            params.sessionId,
            "agent_message_chunk",
            eligibleCandidates.length > 0
              ? "All eligible routing models have exhausted their reported subscription quotas."
              : "No favorited cross-provider models are available in T3 Code. Star at least one enabled model in T3 Code settings.",
          );
          return { stopReason: "end_turn" };
        }

        const state = buildDecisionState({
          turnCount: session.turnCount,
          history: session.history,
          currentPrompt: promptText,
        });

        const decision = await deps.decideCandidate({
          profile: session.routingProfile,
          state,
          currentSelection: session.lastWorkerSelection,
          candidates,
        });

        const chosen = decision.candidate;
        const selection: WorkerModelSelection = {
          providerInstanceId: chosen.providerInstanceId,
          modelId: chosen.modelId,
          options: chosen.modelOptions,
        };

        const confNote =
          decision.confidence !== null ? ` (${Math.round(decision.confidence * 100)}% confidence)` : "";
        const fallbackNote = decision.fallbackReason ? ` [fallback: ${decision.fallbackReason}]` : "";
        const relaxNote = relaxedFilter ? " [relaxed capability filter]" : "";
        await emitSessionText(
          clientCtx,
          params.sessionId,
          "agent_thought_chunk",
          `Routed to ${formatSelectionLabel(chosen)}${confNote}${fallbackNote}${relaxNote}\n`,
        );

        let workerThreadId = session.backingWorkerThreadId;
        if (workerThreadId === null) {
          const started = await deps.t3Mcp.startBackingWorker({
            prompt: promptText,
            selection,
            title: `Routed worker (${session.acpSessionId.slice(0, 8)})`,
          });
          workerThreadId = started.childThreadId;
          activeEntry.taskId = started.taskId;
          if (prompt.attachments.length > 0) {
            await deps.t3Mcp.sendToWorker({
              threadId: workerThreadId,
              message: "Attached files for the prompt above.",
              attachments: prompt.attachments,
            });
          }
        } else {
          if (!workerSelectionsEqual(session.lastWorkerSelection, selection)) {
            await deps.t3Mcp.configureWorker(workerThreadId, selection);
          }
          const sent = await deps.t3Mcp.sendToWorker({
            threadId: workerThreadId,
            message: promptText,
            attachments: prompt.attachments,
          });
          activeEntry.taskId = sent.taskId;
        }

        // Poll backing worker activity incrementally and relay updates over ACP.
        let cursor = session.lastReadPosition;
        const emittedTextLengths = new Map<string, number>();
        const relayedToolCalls = new Map<string, RelayedToolCall>();
        const assistantTexts: string[] = [];
        let addedOutputTokens = 0;

        while (!turnController.signal.aborted) {
          const page = await deps.t3Mcp.readWorkerActivity(workerThreadId, cursor);
          let sawNonTerminal = false;
          for (const item of page.items) {
            const relayedDelta = await relayActivityItem(
              clientCtx,
              params.sessionId,
              item,
              emittedTextLengths,
              relayedToolCalls,
            );
            if (relayedDelta.assistantText.length > 0) {
              assistantTexts.push(relayedDelta.assistantText);
            }
            addedOutputTokens += relayedDelta.outputTokens;

            const itemTerminal = TERMINAL_RUN_STATUSES.has(item.status);
            if (!sawNonTerminal && itemTerminal && item.position > cursor) {
              cursor = item.position;
            } else if (!itemTerminal) {
              sawNonTerminal = true;
            }
          }

          const runDone =
            page.latestRunStatus !== null && TERMINAL_RUN_STATUSES.has(page.latestRunStatus);
          const threadIdle = TERMINAL_THREAD_STATUSES.has(page.threadStatus);
          if (runDone && threadIdle) {
            break;
          }

          await sleep(deps.pollIntervalMs, turnController.signal);
        }

        const assistantSummary = assistantTexts.join("").trim() || "(no text reply)";
        await deps.sessionStore.recordCompletedTurn(params.sessionId, {
          backingWorkerThreadId: workerThreadId,
          selection,
          lastReadPosition: cursor,
          addedInputTokens: prompt.estimatedTokens,
          addedOutputTokens,
          addedModalities: prompt.modalities,
          userSummary: promptText.slice(0, 400),
          assistantSummary: assistantSummary.slice(0, 400),
        });

        return {
          stopReason: turnController.signal.aborted ? "cancelled" : "end_turn",
        };
      } finally {
        signal.removeEventListener("abort", onParentAbort);
        activeTurns.delete(params.sessionId);
      }
    });
}

async function relayActivityItem(
  clientCtx: AgentContext,
  sessionId: string,
  item: WorkerActivityItem,
  emittedTextLengths: Map<string, number>,
  relayedToolCalls: Map<string, RelayedToolCall>,
): Promise<{ readonly assistantText: string; readonly outputTokens: number }> {
  const fullText = item.text ?? "";
  const prevLen = emittedTextLengths.get(item.itemId) ?? 0;
  const delta = fullText.length > prevLen ? fullText.slice(prevLen) : "";

  if (item.type === "assistant_message") {
    if (delta.length > 0) {
      emittedTextLengths.set(item.itemId, fullText.length);
      await emitSessionText(clientCtx, sessionId, "agent_message_chunk", delta);
      return { assistantText: delta, outputTokens: estimateTextTokens(delta) };
    }
    return { assistantText: "", outputTokens: 0 };
  }

  if (item.type === "reasoning" || item.type === "thought") {
    if (delta.length > 0) {
      emittedTextLengths.set(item.itemId, fullText.length);
      await emitSessionText(clientCtx, sessionId, "agent_thought_chunk", delta);
      return { assistantText: "", outputTokens: estimateTextTokens(delta) };
    }
    return { assistantText: "", outputTokens: 0 };
  }

  if (item.type === "dynamic_tool") {
    const status = mapToolStatus(item.status);
    const previous = relayedToolCalls.get(item.itemId);
    if (previous?.status === status && previous.output === fullText) return { assistantText: "", outputTokens: 0 };
    let tool: { toolName?: unknown; input?: unknown; output?: unknown } | null = null;
    try {
      tool = JSON.parse(fullText);
    } catch {
      // Preserve plain-text activity from older workers.
    }
    const name = typeof tool?.toolName === "string" ? tool.toolName : item.title ?? "Worker tool";
    const qualified = /^(?:mcp__(.+?)__|([^.]+)\.)(.+)$/.exec(name);
    const input = qualified
      ? { server: qualified[1] ?? qualified[2], tool: qualified[3], arguments: tool?.input ?? {} }
      : tool?.input;
    const output = tool?.output ?? (tool === null ? fullText : undefined);
    await clientCtx.notify("session/update", {
      sessionId,
      update: {
        sessionUpdate: previous ? "tool_call_update" : "tool_call",
        toolCallId: item.itemId, title: name, status,
        ...(qualified ? { _meta: { is_mcp_tool_call: true } } : {}),
        ...(input !== undefined ? { rawInput: input } : {}),
        ...(output !== undefined ? { rawOutput: output } : {}),
      },
    });
    relayedToolCalls.set(item.itemId, { status, output: fullText });
    return { assistantText: "", outputTokens: output !== undefined && status === "completed"
      ? estimateTextTokens(JSON.stringify(output)) : 0 };
  }

  if (
    item.type === "tool_call" ||
    item.type === "command_execution" ||
    item.type === "file_change" ||
    item.type === "mcp_tool_call"
  ) {
    const status = mapToolStatus(item.status);
    const terminal = status === "completed" || status === "failed";
    const command = item.type === "command_execution" ? commandFromActivity(item) : null;
    const output = command ? command.output : terminal ? fullText : "";
    const previous = relayedToolCalls.get(item.itemId);
    if (previous?.status === status && previous.output === output) {
      return { assistantText: "", outputTokens: 0 };
    }
    relayedToolCalls.set(item.itemId, { status, output });

    const result = command
      ? output.length > 0 || previous?.output
        ? { rawOutput: output }
        : {}
      : output.length > 0
        ? { content: [{ type: "content" as const, content: { type: "text" as const, text: output } }] }
        : {};
    await clientCtx.notify("session/update", {
      sessionId,
      update: !previous
        ? {
            sessionUpdate: "tool_call",
            toolCallId: item.itemId,
            title: command?.command ?? item.title ?? item.type,
            ...(command ? { kind: "execute", rawInput: { command: command.command } } : {}),
            status,
            ...result,
          }
        : { sessionUpdate: "tool_call_update", toolCallId: item.itemId, status, ...result },
    });
    return { assistantText: "", outputTokens: terminal ? estimateTextTokens(output) : 0 };
  }

  return { assistantText: "", outputTokens: 0 };
}
