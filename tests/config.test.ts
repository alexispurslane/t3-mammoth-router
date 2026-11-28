import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../src/config.ts";

describe("loadConfig", () => {
  test("applies defaults rooted in homeDir when no env vars or config file exist", async () => {
    const home = await mkdtemp(join(tmpdir(), "tmr-cfg-"));
    try {
      const cfg = await loadConfig({ env: {}, homeDir: home });
      expect(cfg.neuralwattEndpoint).toBe("https://api.neuralwatt.com/v1/systemone");
      expect(cfg.neuralwattModel).toBe("mammoth-1");
      expect(cfg.artificialAnalysisBaseUrl).toBe("https://artificialanalysis.ai/api/v2");
      expect(cfg.artificialAnalysisTier).toBe("free");
      expect(cfg.modelsDevUrl).toBe("https://models.dev/api.json");
      expect(cfg.cacheDir).toBe(join(home, ".cache", "t3-mammoth-router"));
      expect(cfg.stateDir).toBe(join(home, ".local", "state", "t3-mammoth-router"));
      expect(cfg.neuralwattApiKey).toBeUndefined();
      expect(cfg.artificialAnalysisApiKey).toBeUndefined();
      expect(cfg.pollIntervalMs).toBe(500);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  test("prefers direct env key over key file and config file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "tmr-cfg-"));
    try {
      const nwKeyFile = join(dir, "nw.key");
      const aaKeyFile = join(dir, "aa.key");
      const t3TokenFile = join(dir, "t3.key");
      const cfgFile = join(dir, "config.json");
      await writeFile(nwKeyFile, "nw_from_file\n");
      await writeFile(aaKeyFile, "  aa_from_file  \n");
      await writeFile(t3TokenFile, "  t3_from_file  \n");
      await writeFile(
        cfgFile,
        JSON.stringify({
          neuralwattApiKey: "nw_from_json",
          artificialAnalysisApiKey: "aa_from_json",
          artificialAnalysisTier: "pro",
          t3UsageTokenFile: t3TokenFile,
          modelDirections: [{ applyTo: ["codex|example"], text: "Save this option." }],
          routingPreferences: {
            preferModel: {
              preferred: { providerInstanceId: "claudeAgent", modelId: "claude-opus-5-5" },
              over: { providerInstanceId: "codex", modelId: "gpt-6.2-sol" },
            },
            conserveQuotaFor: [{ providerInstanceId: "antigravity", modelId: "gemini-4-neon" }],
          },
          pollIntervalMs: 250,
        }),
      );

      const cfg = await loadConfig({
        homeDir: dir,
        configPath: cfgFile,
        env: {
          NEURALWATT_API_KEY: "nw_from_env",
          NEURALWATT_API_KEY_FILE: nwKeyFile,
          ARTIFICIAL_ANALYSIS_API_KEY_FILE: aaKeyFile,
          T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:3773/mcp",
          T3_ACP_MCP_AUTHORIZATION: "Bearer tok123",
        },
      });

      expect(cfg.neuralwattApiKey).toBe("nw_from_env");
      expect(cfg.artificialAnalysisApiKey).toBe("aa_from_file");
      expect(cfg.artificialAnalysisTier).toBe("pro");
      expect(cfg.pollIntervalMs).toBe(250);
      expect(cfg.t3McpEndpoint).toBe("http://127.0.0.1:3773/mcp");
      expect(cfg.t3McpAuthorization).toBe("Bearer tok123");
      expect(cfg.t3UsageServerOrigin).toBe("http://127.0.0.1:3773");
      expect(cfg.t3UsageToken).toBe("t3_from_file");
      expect(cfg.modelDirections).toEqual([{ whenAvailable: [], applyTo: ["codex|example"], text: "Save this option." }]);
      expect(cfg.routingPreferences.preferModel?.preferred.modelId).toBe("claude-opus-5-5");
      expect(cfg.routingPreferences.conserveQuotaFor).toEqual([{ providerInstanceId: "antigravity", modelId: "gemini-4-neon" }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
