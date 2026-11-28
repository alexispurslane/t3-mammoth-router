export interface ProviderUsageWindow {
  readonly id: string;
  readonly weekly: boolean;
  readonly usedPercent: number;
  /** Unix time in milliseconds, or null when T3 cannot report a reset time. */
  readonly resetsAt: number | null;
}

export type ProviderUsageSnapshots = ReadonlyMap<string, {
  readonly credentialFingerprint?: string;
  /** Unix time in milliseconds when T3 read the quota. */
  readonly checkedAt: number;
  readonly windows: ReadonlyArray<ProviderUsageWindow>;
}>;

// Bun supports upgrade headers even when TypeScript picks the browser constructor type.
const BunWebSocket = WebSocket as unknown as {
  new (url: URL, options: Bun.WebSocketOptions): WebSocket;
};

const CACHE_MS = 30_000;
const REQUEST_TIMEOUT_MS = 2_000;

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function decodeUsage(value: unknown): ProviderUsageSnapshots {
  const providers = record(value)?.providers;
  const snapshots = new Map<string, { checkedAt: number; credentialFingerprint?: string; windows: ProviderUsageWindow[] }>();
  if (!Array.isArray(providers)) return snapshots;

  for (const entry of providers) {
    const provider = record(entry);
    const usage = record(provider?.usageLimits);
    if (typeof provider?.instanceId !== "string" || !usage || usage.unavailable ||
        typeof usage.checkedAt !== "string" || !Array.isArray(usage.windows)) continue;
    const checkedAt = Date.parse(usage.checkedAt);
    if (!Number.isFinite(checkedAt)) continue;

    const windows: ProviderUsageWindow[] = [];
    for (const entry of usage.windows) {
      const window = record(entry);
      if (typeof window?.id !== "string" || typeof window.usedPercent !== "number" ||
          !(window.usedPercent >= 0 && window.usedPercent <= 100)) continue;
      const reset = typeof window.resetsAt === "string" ? Date.parse(window.resetsAt) : NaN;
      windows.push({
        id: window.id,
        weekly: window.kind === "weekly" || window.windowDurationMins === 10080,
        usedPercent: window.usedPercent,
        resetsAt: Number.isFinite(reset) ? reset : null,
      });
    }
    if (windows.length) {
      const fingerprint = usage.credentialFingerprint;
      snapshots.set(provider.instanceId, {
        checkedAt,
        windows,
        ...(typeof fingerprint === "string" && fingerprint ? { credentialFingerprint: fingerprint } : {}),
      });
    }
  }
  return snapshots;
}

function socketUrl(origin: string): URL {
  const url = new URL("/ws?orchestrationProtocol=2", origin);
  if (url.username || url.password) throw new Error("Use a separate T3 session token");
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
    url.protocol = "ws:";
  } else {
    throw new Error("T3 usage requires HTTPS or a loopback address");
  }
  return url;
}

async function requestUsage(origin: string, token: string): Promise<ProviderUsageSnapshots> {
  const value = await new Promise<unknown>((resolve, reject) => {
    const socket = new BunWebSocket(socketUrl(origin), { headers: { Authorization: `Bearer ${token}` } });
    const finish = (value?: unknown) => {
      clearTimeout(timeout);
      resolve(value);
      socket.close();
    };
    const timeout = setTimeout(() => finish(), REQUEST_TIMEOUT_MS);
    socket.addEventListener("error", () => finish());
    socket.addEventListener("close", () => finish());
    socket.addEventListener("open", () => {
      try {
        socket.send(JSON.stringify({
          _tag: "Request", id: "1", tag: "server.getConfig", payload: {}, headers: [],
        }));
      } catch (error) {
        clearTimeout(timeout);
        reject(error);
        socket.close();
      }
    });
    socket.addEventListener("message", ({ data }) => {
      try {
        const frame = record(JSON.parse(String(data)));
        if (frame?._tag === "Exit" && String(frame.requestId) === "1") {
          const exit = record(frame.exit);
          finish(exit?._tag === "Success" ? exit.value : undefined);
        } else if (frame?._tag === "Defect" || frame?._tag === "ClientProtocolError") {
          finish();
        }
      } catch {
        finish();
      }
    });
  });
  return decodeUsage(value);
}

/** Read native provider quota from T3, sharing a short-lived snapshot across turns. */
export function createProviderUsageReader(options: { readonly origin: string; readonly token: string }):
  () => Promise<ProviderUsageSnapshots> {
  let snapshot: ProviderUsageSnapshots = new Map();
  let expiresAt = 0;
  let inFlight: Promise<ProviderUsageSnapshots> | undefined;
  return async () => {
    if (Date.now() < expiresAt) return snapshot;
    return inFlight ??= requestUsage(options.origin, options.token)
      .catch(() => new Map())
      .then(next => {
        snapshot = next;
        expiresAt = Date.now() + CACHE_MS;
        return snapshot;
      })
      .finally(() => { inFlight = undefined; });
  };
}
