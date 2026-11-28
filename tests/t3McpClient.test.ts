import { describe, expect, test } from "bun:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import { parseMcpToolResult, T3McpClient, toT3OptionSelections } from "../src/t3McpClient.ts";

describe("toT3OptionSelections", () => {
  test("converts option record into T3 ProviderOptionSelection array", () => {
    expect(toT3OptionSelections({ effort: "high", fastMode: "true" })).toEqual([
      { id: "effort", value: "high" },
      { id: "fastMode", value: "true" },
    ]);
    expect(toT3OptionSelections({})).toEqual([]);
  });
});

describe("parseMcpToolResult", () => {
  test("prefers structuredContent when present", () => {
    const out = parseMcpToolResult<{ ok: boolean }>({
      structuredContent: { ok: true },
      content: [{ type: "text", text: '{"ok":false}' }],
    });
    expect(out.ok).toBe(true);
  });

  test("parses JSON text content when structuredContent is absent", () => {
    const out = parseMcpToolResult<{ taskId: string }>({
      content: [{ type: "text", text: '{"taskId":"t-1"}' }],
    });
    expect(out.taskId).toBe("t-1");
  });

  test("throws when MCP tool returns isError", () => {
    expect(() =>
      parseMcpToolResult({
        isError: true,
        content: [{ type: "text", text: "thread not found" }],
      }),
    ).toThrow("thread not found");
  });
});

describe("T3McpClient end-to-end over Streamable HTTP", () => {
  test("executes capabilities, delegate_task, deferred tool_call configure/send/read, attachment upload, and cancel", async () => {
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let uploadedBytes = 0;

    const mcpServer = new McpServer({ name: "fake-t3-mcp", version: "0.1.0" });
    mcpServer.registerTool(
      "orchestrator_capabilities",
      { description: "caps", inputSchema: {} },
      async () => {
        calls.push({ name: "orchestrator_capabilities", args: {} });
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                providers: [
                  {
                    providerInstanceId: "claudeAgent",
                    driverKind: "claudeAgent",
                    displayName: "Claude",
                    canRunCrossProviderChildTask: true,
                    models: [{ id: "claude-opus-5-5", favorite: true }],
                  },
                ],
              }),
            },
          ],
        };
      },
    );
    mcpServer.registerTool(
      "delegate_task",
      {
        description: "delegate",
        inputSchema: {
          task: z.string(),
          title: z.string().optional(),
          isolation: z.string().optional(),
          mode: z.string().optional(),
          target: z.record(z.string(), z.unknown()).optional(),
          clientRequestId: z.string().optional(),
        },
      },
      async (args) => {
        calls.push({ name: "delegate_task", args: args as Record<string, unknown> });
        return {
          content: [
            { type: "text", text: JSON.stringify({ taskId: "task-99", childThreadId: "worker-99" }) },
          ],
        };
      },
    );
    mcpServer.registerTool(
      "tool_call",
      {
        description: "deferred multiplexer",
        inputSchema: {
          name: z.string(),
          arguments: z.record(z.string(), z.unknown()),
        },
      },
      async ({ name, arguments: toolArgs }) => {
        calls.push({ name, args: toolArgs });
        if (name === "t3_attachment_prepare_upload") {
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({ attachmentId: "att-1", relativeUrl: "/upload/att-1" }),
              },
            ],
          };
        }
        if (name === "t3_thread_send" || name === "t3_thread_send_attachments") {
          return {
            content: [
              { type: "text", text: JSON.stringify({ runId: "run-2", taskId: "task-100" }) },
            ],
          };
        }
        if (name === "t3_thread_read") {
          const second = toolArgs.afterPosition === 0;
          const continued = toolArgs.itemId === "i-1" && toolArgs.textOffset === 2;
          const item = {
            position: second ? 1 : 0, itemId: second ? "i-2" : "i-1", type: "assistant_message",
            status: "completed", title: null, text: second ? "Next" : continued ? "ne" : "Do",
            nextTextOffset: second || continued ? null : 2,
          };
          return { content: [{ type: "text", text: JSON.stringify({
            thread: { status: "idle" }, recentRuns: [{ status: "completed" }],
            items: [item], nextPosition: item.position, hasMore: !second && !continued,
          }) }] };
        }
        return { content: [{ type: "text", text: JSON.stringify({ ok: true }) }] };
      },
    );

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: () => crypto.randomUUID(),
    });
    await mcpServer.connect(transport);

    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const url = new URL(req.url);
        if (url.pathname === "/upload/att-1") {
          const buf = await req.arrayBuffer();
          uploadedBytes = buf.byteLength;
          return new Response("ok", { status: 200 });
        }
        if (url.pathname === "/mcp") {
          return transport.handleRequest(req);
        }
        return new Response("not found", { status: 404 });
      },
    });

    const client = new T3McpClient({
      endpoint: `http://127.0.0.1:${server.port}/mcp`,
      authorization: "Bearer test-token",
    });

    try {
      const caps = await client.getCapabilities();
      expect(caps.providers).toHaveLength(1);

      const started = await client.startBackingWorker({
        prompt: "Hello worker",
        selection: {
          providerInstanceId: "claudeAgent",
          modelId: "claude-opus-5-5",
          options: { effort: "high" },
        },
      });
      expect(started).toEqual({ taskId: "task-99", childThreadId: "worker-99" });

      await client.configureWorker("worker-99", {
        providerInstanceId: "claudeAgent",
        modelId: "claude-opus-5-5",
        options: { effort: "max" },
      });

      const sentText = await client.sendToWorker({
        threadId: "worker-99",
        message: "Follow-up",
      });
      expect(sentText.runId).toBe("run-2");

      const sentAtt = await client.sendToWorker({
        threadId: "worker-99",
        message: "See image",
        attachments: [
          {
            type: "image",
            name: "shot.png",
            mimeType: "image/png",
            bytes: new Uint8Array([1, 2, 3, 4]),
          },
        ],
      });
      expect(sentAtt.runId).toBe("run-2");
      expect(uploadedBytes).toBe(4);

      const page = await client.readWorkerActivity("worker-99", -1);
      expect(page.threadStatus).toBe("idle");
      expect(page.items.map(item => item.text)).toEqual(["Done", "Next"]);
      expect(calls.find(c => c.name === "t3_thread_read")?.args.afterPosition).toBe(-1);

      await client.cancelWorkerTask("task-100");

      expect(calls.map((c) => c.name)).toEqual([
        "orchestrator_capabilities",
        "delegate_task",
        "t3_thread_configure",
        "t3_thread_send",
        "t3_attachment_prepare_upload",
        "t3_thread_send_attachments",
        "t3_thread_read",
        "t3_thread_read",
        "t3_thread_read",
        "task_cancel",
      ]);
    } finally {
      await client.close();
      await server.stop(true);
    }
  });
});
