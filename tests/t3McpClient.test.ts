import { describe, expect, test } from "bun:test";
import { parseMcpToolResult, toT3OptionSelections } from "../src/t3McpClient.ts";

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
