import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OrchestratorCapabilities } from "./candidates.ts";
import type { WorkerModelSelection } from "./sessionStore.ts";

export interface T3OptionSelection {
  readonly id: string;
  readonly value: string;
}

export interface WorkerAttachmentUpload {
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface WorkerActivityItem {
  readonly position: number;
  readonly itemId: string;
  readonly type: string;
  readonly status: string;
  readonly title: string | null;
  readonly text: string | null;
}

export interface WorkerActivityPage {
  readonly threadStatus: string;
  readonly latestRunStatus: string | null;
  readonly items: ReadonlyArray<WorkerActivityItem>;
}

/** High-level boundary over T3 Code's thread-scoped MCP server. */
export interface T3McpBridge {
  getCapabilities(): Promise<OrchestratorCapabilities>;
  startBackingWorker(input: {
    readonly prompt: string;
    readonly selection: WorkerModelSelection;
    readonly title?: string;
  }): Promise<{ readonly taskId: string; readonly childThreadId: string }>;
  configureWorker(threadId: string, selection: WorkerModelSelection): Promise<void>;
  sendToWorker(input: {
    readonly threadId: string;
    readonly message: string;
    readonly attachments?: ReadonlyArray<WorkerAttachmentUpload>;
  }): Promise<{ readonly runId: string; readonly taskId?: string }>;
  readWorkerActivity(threadId: string, afterPosition: number): Promise<WorkerActivityPage>;
  cancelWorkerTask(taskId: string): Promise<void>;
}

export interface T3McpClientOptions {
  readonly endpoint: string;
  readonly authorization: string | undefined;
  readonly fetchFn?: typeof fetch;
}

interface RawMcpCallResult {
  readonly isError?: boolean;
  readonly structuredContent?: unknown;
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
}

/** Convert an option map into T3 Code's `ProviderOptionSelections` array format. */
export function toT3OptionSelections(
  options: Readonly<Record<string, string>>,
): ReadonlyArray<T3OptionSelection> {
  return Object.entries(options).map(([id, value]) => ({ id, value }));
}

/** Decode a JSON payload from an MCP `callTool` response, throwing on `isError`. */
export function parseMcpToolResult<T>(result: RawMcpCallResult): T {
  const firstText = result.content?.find((part) => typeof part.text === "string")?.text;
  if (result.isError) {
    throw new Error(firstText ?? "T3 MCP tool returned an error");
  }
  if (result.structuredContent !== undefined) {
    return result.structuredContent as T;
  }
  if (firstText !== undefined) {
    try {
      return JSON.parse(firstText) as T;
    } catch {
      return firstText as unknown as T;
    }
  }
  return {} as T;
}

interface DelegateTaskResponse {
  readonly taskId: string;
  readonly childThreadId?: string;
  readonly threadId?: string;
}

interface SendThreadResponse {
  readonly runId: string;
  readonly taskId?: string;
}

interface ReadThreadResponse {
  readonly thread: { readonly status: string };
  readonly recentRuns?: ReadonlyArray<{ readonly status: string }>;
  readonly items?: ReadonlyArray<WorkerActivityItem & { readonly nextTextOffset?: number | null }>;
  readonly hasMore?: boolean;
  readonly nextPosition?: number | null;
}

interface PrepareUploadResponse {
  readonly attachmentId: string;
  readonly relativeUrl: string;
}

/**
 * Official `@modelcontextprotocol/sdk` client for T3 Code's Streamable HTTP `/mcp` server.
 * Supports both direct tool invocation and T3's deferred `tool_call` multiplexer.
 */
export class T3McpClient implements T3McpBridge {
  private readonly options: T3McpClientOptions;
  private readonly fetchFn: typeof fetch;
  private client: Client | undefined;
  private directTools = new Set<string>();
  private hasDeferredToolCall = false;

  constructor(options: T3McpClientOptions) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? fetch;
  }

  private async ensureConnected(): Promise<Client> {
    if (this.client) return this.client;

    const headers: Record<string, string> = {};
    if (this.options.authorization) {
      headers.Authorization = this.options.authorization;
    }

    const transport = new StreamableHTTPClientTransport(new URL(this.options.endpoint), {
      requestInit: { headers },
    });
    const mcpClient = new Client(
      { name: "t3-mammoth-router", version: "0.1.0" },
      { capabilities: {} },
    );
    await mcpClient.connect(transport);

    const listed = await mcpClient.listTools();
    this.directTools = new Set(listed.tools.map((t) => t.name));
    this.hasDeferredToolCall = this.directTools.has("tool_call");
    this.client = mcpClient;
    return mcpClient;
  }

  private async callTool<T>(name: string, args: Record<string, unknown>): Promise<T> {
    const mcpClient = await this.ensureConnected();
    const raw =
      this.directTools.has(name) || !this.hasDeferredToolCall
        ? await mcpClient.callTool({ name, arguments: args })
        : await mcpClient.callTool({
            name: "tool_call",
            arguments: { name, arguments: args },
          });
    return parseMcpToolResult<T>(raw as RawMcpCallResult);
  }

  async getCapabilities(): Promise<OrchestratorCapabilities> {
    return this.callTool<OrchestratorCapabilities>("orchestrator_capabilities", {});
  }

  async startBackingWorker(input: {
    readonly prompt: string;
    readonly selection: WorkerModelSelection;
    readonly title?: string;
  }): Promise<{ readonly taskId: string; readonly childThreadId: string }> {
    const response = await this.callTool<DelegateTaskResponse>("delegate_task", {
      task: input.prompt,
      title: input.title ?? "Routed worker session",
      isolation: "shared",
      mode: "async",
      target: {
        providerInstanceId: input.selection.providerInstanceId,
        model: input.selection.modelId,
        options: toT3OptionSelections(input.selection.options),
      },
      clientRequestId: `router-start-${crypto.randomUUID()}`,
    });
    const childThreadId = response.childThreadId ?? response.threadId;
    if (!childThreadId) {
      throw new Error("delegate_task did not return a childThreadId");
    }
    return { taskId: response.taskId, childThreadId };
  }

  async configureWorker(threadId: string, selection: WorkerModelSelection): Promise<void> {
    await this.callTool("t3_thread_configure", {
      threadId,
      modelSelection: {
        instanceId: selection.providerInstanceId,
        model: selection.modelId,
        options: toT3OptionSelections(selection.options),
      },
    });
  }

  async sendToWorker(input: {
    readonly threadId: string;
    readonly message: string;
    readonly attachments?: ReadonlyArray<WorkerAttachmentUpload>;
  }): Promise<{ readonly runId: string; readonly taskId?: string }> {
    const attachments = input.attachments ?? [];
    if (attachments.length > 0) {
      const uploaded = await this.uploadAttachments(attachments);
      const response = await this.callTool<SendThreadResponse>("t3_thread_send_attachments", {
        threadId: input.threadId,
        message: input.message,
        attachments: uploaded,
      });
      return response.taskId
        ? { runId: response.runId, taskId: response.taskId }
        : { runId: response.runId };
    }

    const response = await this.callTool<SendThreadResponse>("t3_thread_send", {
      threadId: input.threadId,
      message: input.message,
      mode: "auto",
      clientRequestId: `router-send-${crypto.randomUUID()}`,
    });
    return response.taskId
      ? { runId: response.runId, taskId: response.taskId }
      : { runId: response.runId };
  }

  private async uploadAttachments(attachments: ReadonlyArray<WorkerAttachmentUpload>): Promise<
    ReadonlyArray<{
      readonly type: "image" | "file";
      readonly id: string;
      readonly name: string;
      readonly mimeType: string;
      readonly sizeBytes: number;
    }>
  > {
    const origin = new URL(this.options.endpoint).origin;
    const results = [];
    for (const att of attachments) {
      const prep = await this.callTool<PrepareUploadResponse>("t3_attachment_prepare_upload", {
        type: att.type,
        name: att.name,
        mimeType: att.mimeType,
        sizeBytes: att.bytes.byteLength,
      });
      const uploadUrl = new URL(prep.relativeUrl, origin).toString();
      const headers: Record<string, string> = { "Content-Type": att.mimeType };
      if (this.options.authorization) {
        headers.Authorization = this.options.authorization;
      }
      const uploadRes = await this.fetchFn(uploadUrl, {
        method: "POST",
        headers,
        body: new Blob([att.bytes.slice()], { type: att.mimeType }),
      });
      if (!uploadRes.ok) {
        throw new Error(`Attachment upload failed with HTTP ${uploadRes.status}`);
      }
      results.push({
        type: att.type,
        id: prep.attachmentId,
        name: att.name,
        mimeType: att.mimeType,
        sizeBytes: att.bytes.byteLength,
      });
    }
    return results;
  }

  async readWorkerActivity(threadId: string, afterPosition: number): Promise<WorkerActivityPage> {
    const args = { threadId, view: "activity", limit: 100, maxCharsPerItem: 20_000 };
    let position = afterPosition;
    const readPage = () => this.callTool<ReadThreadResponse>("t3_thread_read", { ...args, afterPosition: position });
    let page = await readPage();
    // Use the first snapshot's status: a run that finished during pagination needs a final poll.
    const threadStatus = page.thread.status;
    const latestRunStatus = page.recentRuns?.[0]?.status ?? null;
    const items: WorkerActivityItem[] = [];
    while (true) {
      for (const item of page.items ?? []) {
        let text = item.text;
        let offset = item.nextTextOffset;
        while (offset != null) {
          const continuation = await this.callTool<ReadThreadResponse>("t3_thread_read", {
            ...args, itemId: item.itemId, textOffset: offset,
          });
          const part = continuation.items?.find(part => part.itemId === item.itemId);
          if (!part || part.text === null || (part.nextTextOffset != null && part.nextTextOffset <= offset)) {
            throw new Error("Worker activity text continuation did not advance");
          }
          text = (text ?? "") + part.text;
          offset = part.nextTextOffset;
        }
        items.push({ ...item, text });
      }
      if (!page.hasMore) break;
      if (page.nextPosition == null || page.nextPosition <= position) {
        throw new Error("Worker activity page did not advance");
      }
      position = page.nextPosition;
      page = await readPage();
    }
    return { threadStatus, latestRunStatus, items };
  }

  async cancelWorkerTask(taskId: string): Promise<void> {
    await this.callTool("task_cancel", { taskId });
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = undefined;
    }
  }
}
