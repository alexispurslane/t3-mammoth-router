import { Readable, Writable } from "node:stream";
import { ndJsonStream } from "@agentclientprotocol/sdk";
import { createRouterAgentApp } from "./acpAgent.ts";
import { CatalogStore } from "./catalog.ts";
import { loadConfig } from "./config.ts";
import { chooseCandidateWithMammoth } from "./mammoth.ts";
import { SessionStore } from "./sessionStore.ts";
import { T3McpClient } from "./t3McpClient.ts";
import { createProviderUsageReader } from "./t3UsageClient.ts";

async function main(): Promise<void> {
  const config = await loadConfig();

  if (!config.t3McpEndpoint) {
    console.error(
      "[t3-mammoth-router] Warning: T3_ACP_MCP_ENDPOINT is not set; T3 Code injects this automatically when launched as a Local ACP provider.",
    );
  }

  const sessionStore = new SessionStore(config.stateDir);
  await sessionStore.load();

  const catalogStore = new CatalogStore({
    cacheDir: config.cacheDir,
    modelsDevUrl: config.modelsDevUrl,
    artificialAnalysisBaseUrl: config.artificialAnalysisBaseUrl,
    artificialAnalysisApiKey: config.artificialAnalysisApiKey,
    artificialAnalysisTier: config.artificialAnalysisTier,
    ttlMs: config.catalogTtlMs,
  });

  const t3Mcp = new T3McpClient({
    endpoint: config.t3McpEndpoint ?? "http://127.0.0.1:3773/mcp",
    authorization: config.t3McpAuthorization,
  });

  const loadProviderUsage = config.t3UsageServerOrigin && config.t3UsageToken
    ? createProviderUsageReader({ origin: config.t3UsageServerOrigin, token: config.t3UsageToken })
    : undefined;
  const app = createRouterAgentApp({
    ...(loadProviderUsage ? { loadProviderUsage } : {}),
    routingPreferences: config.routingPreferences,
    sessionStore,
    t3Mcp,
    loadCatalogs: () => catalogStore.load(),
    pollIntervalMs: config.pollIntervalMs,
    decideCandidate: ({ profile, state, candidates, currentSelection }) =>
      chooseCandidateWithMammoth({
        apiKey: config.neuralwattApiKey,
        modelDirections: config.modelDirections,
        endpoint: config.neuralwattEndpoint,
        model: config.neuralwattModel,
        profile,
        state,
        candidates,
        currentSelection,
      }),
  });

  const input = Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>;
  const output = Writable.toWeb(process.stdout) as unknown as WritableStream<Uint8Array>;
  const stream = ndJsonStream(output, input);
  const connection = app.connect(stream);

  await connection.closed;
  await t3Mcp.close();
}

main().catch((error) => {
  console.error("[t3-mammoth-router] Fatal error:", error);
  process.exit(1);
});
