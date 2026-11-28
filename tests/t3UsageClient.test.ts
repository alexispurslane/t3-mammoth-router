import { expect, test } from "bun:test";
import { createProviderUsageReader } from "../src/t3UsageClient.ts";

test("reads provider quota from an authenticated T3 WebSocket and shares an in-flight request", async () => {
  const seen: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname !== "/ws" || url.searchParams.get("orchestrationProtocol") !== "2" ||
          request.headers.get("authorization") !== "Bearer read-token") {
        return new Response("unauthorized", { status: 401 });
      }
      return server.upgrade(request) ? undefined : new Response("upgrade failed", { status: 400 });
    },
    websocket: {
      message(socket, data) {
        const frame = JSON.parse(String(data));
        seen.push(frame.tag);
        socket.send(JSON.stringify({
          _tag: "Exit",
          requestId: frame.id,
          exit: { _tag: "Success", value: { providers: [
            { instanceId: "antigravity", usageLimits: {
              checkedAt: "2026-11-28T17:04:00Z",
              windows: [
                { id: "gemini-weekly", windowDurationMins: 10080, usedPercent: 87, resetsAt: "2026-12-05T17:04:00Z" },
                { id: "invalid", usedPercent: -5 },
              ],
            } },
            { instanceId: "claudeAgent", usageLimits: {
              checkedAt: "2026-11-28T17:04:00Z",
              unavailable: { reason: "probeFailed" },
              windows: [{ id: "seven_day", usedPercent: 100 }],
            } },
            { instanceId: "custom" },
          ] } },
        }));
      },
    },
  });
  try {
    const read = createProviderUsageReader({ origin: server.url.origin, token: "read-token" });
    const [first, second] = await Promise.all([read(), read()]);
    const expected = new Map([["antigravity", {
      checkedAt: Date.parse("2026-11-28T17:04:00Z"),
      windows: [{
        id: "gemini-weekly",
        weekly: true,
        usedPercent: 87,
        resetsAt: Date.parse("2026-12-05T17:04:00Z"),
      }],
    }]]);
    expect(first).toEqual(expected);
    expect(second).toEqual(expected);
    expect(await read()).toEqual(expected);
    expect(seen).toEqual(["server.getConfig"]);
  } finally {
    server.stop(true);
  }
});

test("continues with unknown quotas when T3 rejects the session credential", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("unauthorized", { status: 401 });
    },
  });
  try {
    const read = createProviderUsageReader({ origin: server.url.origin, token: "expired-token" });
    expect(await read()).toEqual(new Map());
  } finally {
    server.stop(true);
  }
});
