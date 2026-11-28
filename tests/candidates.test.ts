import { describe, expect, test } from "bun:test";
import type { LoadedCatalogs } from "../src/catalog.ts";
import {
  buildRoutingCandidates,
  estimateSessionCosts,
  formatCandidateCriterion,
  type OrchestratorCapabilities,
} from "../src/candidates.ts";

const CATALOGS: LoadedCatalogs = {
  modelsDev: {
    openai: {
      models: {
        "gpt-6.2-astra": {
          id: "gpt-6.2-astra",
          name: "GPT-6.2 Astra",
          description: "Frontier reasoning model for coding and computer use.",
          canonical_model_id: "openai/gpt-6.2-astra",
          tool_call: true,
          modalities: { input: ["text", "image", "pdf"], output: ["text"] },
          limit: { context: 1050000, input: 922000, output: 128000 },
          cost: {
            input: 8,
            output: 40,
            tiers: [{ input: 16, output: 60, tier: { type: "context", size: 272000 } }],
          },
        },
      },
    },
    anthropic: {
      models: {
        "claude-opus-5-5": {
          id: "claude-opus-5-5",
          name: "Claude Opus 5.5",
          description: "Claude model for long-running agentic coding.",
          canonical_model_id: "anthropic/claude-opus-5-5",
          tool_call: true,
          modalities: { input: ["text", "image", "pdf"], output: ["text"] },
          limit: { context: 200000, output: 64000 },
          cost: { input: 4, output: 20 },
        },
        "claude-no-tools": {
          id: "claude-no-tools",
          name: "Claude No Tools",
          description: "Chat-only model.",
          tool_call: false,
          modalities: { input: ["text"], output: ["text"] },
          limit: { context: 200000, output: 8192 },
          cost: { input: 1, output: 5 },
        },
      },
    },
    neuralwatt: {
      models: {
        "deepseek-v4.1-flash": {
          id: "deepseek-v4.1-flash",
          name: "DeepSeek V4.1 Flash",
          description: "Fast reasoning and coding model.",
          canonical_model_id: "deepseek/deepseek-v4.1-flash-1017",
          tool_call: true,
          modalities: { input: ["text", "image"], output: ["text"] },
          limit: { context: 1048560, output: 393216 },
          cost: { input: 0.15, output: 0.6 },
        },
      },
    },
    google: {
      models: {
        "gemini-4-neon": {
          id: "gemini-4-neon",
          name: "Gemini 4 Neon",
          description: "Fast frontier coding and science model.",
          canonical_model_id: "google/gemini-4-neon",
          tool_call: true,
          modalities: { input: ["text", "image", "video", "audio", "pdf"], output: ["text"] },
          limit: { context: 1048576, output: 65536 },
          cost: { input: 3, output: 15 },
        },
      },
    },
  },
  artificialAnalysis: [
    {
      id: "1",
      name: "GPT-6.2 Astra (High)",
      slug: "gpt-6-2-astra-high",
      evaluations: {
        artificial_analysis_intelligence_index: 60.3,
        artificial_analysis_engineering_index: 63.7,
      },
      artificial_analysis_intelligence_index_cost: { cost_per_task: { total_cost: 2.0739 } },
      performance: {
        median_end_to_end_response_time_seconds: 48.64,
        median_output_tokens_per_second: 37.7,
      },
    },
    {
      id: "2",
      name: "GPT-6.2 Astra (Low)",
      slug: "gpt-6-2-astra-low",
      evaluations: {
        artificial_analysis_intelligence_index: 45.7,
        artificial_analysis_engineering_index: 50.5,
      },
      artificial_analysis_intelligence_index_cost: { cost_per_task: { total_cost: 0.6617 } },
      performance: {
        median_end_to_end_response_time_seconds: 16.02,
        median_output_tokens_per_second: 37.23,
      },
    },
    {
      id: "3",
      name: "DeepSeek V4.1 Flash 1017 (High)",
      slug: "deepseek-v4-1-flash-1017-high",
      evaluations: {
        artificial_analysis_intelligence_index: 28.7,
        artificial_analysis_engineering_index: 34.4,
      },
      artificial_analysis_intelligence_index_cost: { cost_per_task: { total_cost: 0.4562 } },
      performance: {
        median_end_to_end_response_time_seconds: 14.19,
        median_output_tokens_per_second: 186.35,
      },
    },
    {
      id: "4",
      name: "Gemini 4 Neon (High)",
      slug: "gemini-4-neon-high",
      evaluations: {
        artificial_analysis_intelligence_index: 59.8,
        artificial_analysis_engineering_index: 65.1,
      },
      artificial_analysis_intelligence_index_cost: { cost_per_task: { total_cost: 3.7427 } },
      performance: {
        median_end_to_end_response_time_seconds: 39.8,
        median_output_tokens_per_second: 110.56,
      },
    },
  ],
};

const CAPABILITIES: OrchestratorCapabilities = {
  providers: [
    {
      providerInstanceId: "codex",
      driverKind: "codex",
      displayName: "Codex",
      canRunCrossProviderChildTask: true,
      models: [
        {
          id: "gpt-6.2-astra",
          favorite: true,
          options: [
            { id: "reasoningEffort", values: ["low", "high", "ultra", "ultrathink"], default: "low" },
            { id: "cyberAccessProgram", values: ["standard"], default: "standard" },
          ],
        },
        {
          id: "gpt-6.1-sol",
          favorite: false,
          options: [{ id: "reasoningEffort", values: ["low", "high", "ultra", "ultrathink"], default: "low" }],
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
          options: [{ id: "effort", values: ["medium"], default: "medium" }],
        },
        {
          id: "claude-no-tools",
          label: "Claude No Tools",
          favorite: true,
        },
      ],
    },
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
          options: [
            { id: "variant", values: ["t3:default", "none", "high"], default: "t3:default" },
          ],
        },
      ],
    },
    {
      providerInstanceId: "antigravity",
      driverKind: "antigravity",
      displayName: "Antigravity",
      canRunCrossProviderChildTask: true,
      models: [
        {
          id: "gemini-4-neon",
          label: "Gemini 4 Neon",
          favorite: true,
          options: [{ id: "thought_level", values: ["high"], default: "high" }],
        },
      ],
    },
    {
      providerInstanceId: "disabledProvider",
      driverKind: "cursor",
      displayName: "Cursor",
      canRunCrossProviderChildTask: false,
      models: [{ id: "cursor-fast", favorite: true }],
    },
  ],
};

describe("estimateSessionCosts", () => {
  test("computes base tier costs below threshold and switches to higher context tier above threshold", () => {
    const cost = CATALOGS.modelsDev.openai!.models!["gpt-6.2-astra"]!.cost!;
    const small = estimateSessionCosts(cost, 100_000, 10_000);
    expect(small.uncachedInputCostUsd).toBeCloseTo(0.8, 6);
    expect(small.sessionOutputCostUsd).toBeCloseTo(0.4, 6);

    const large = estimateSessionCosts(cost, 300_000, 10_000);
    expect(large.uncachedInputCostUsd).toBeCloseTo(4.8, 6);
    expect(large.sessionOutputCostUsd).toBeCloseTo(0.6, 6);
  });
});

describe("buildRoutingCandidates", () => {
  test("keeps only enabled favorited models, expands by effort (skipping t3:default), and drops non-tool models", () => {
    const result = buildRoutingCandidates({
      capabilities: CAPABILITIES,
      catalogs: CATALOGS,
      session: {
        turnCount: 0,
        requiredModalities: new Set(["text"]),
        estimatedSessionInputTokens: 2_000,
        estimatedSessionOutputTokens: 0,
      },
    });

    const keys = result.candidates.map((c) => c.key);
    expect(keys.join(" ")).not.toContain("ultra");
    expect(keys).toContain("codex|gpt-6.2-astra|reasoningEffort=low");
    expect(keys).toContain("codex|gpt-6.2-astra|reasoningEffort=high");
    expect(keys).toContain("claudeAgent|claude-opus-5-5|effort=medium");
    expect(keys).toContain("opencode_neuralwatt|neuralwatt/deepseek-v4.1-flash|variant=none");
    expect(keys).toContain("opencode_neuralwatt|neuralwatt/deepseek-v4.1-flash|variant=high");
    expect(keys).toContain("antigravity|gemini-4-neon|thought_level=high");

    // Non-favorite, disabled provider, synthetic t3:default, and tool_call=false excluded
    expect(keys.some((k) => k.includes("gpt-6.1-sol"))).toBe(false);
    expect(keys.some((k) => k.includes("disabledProvider"))).toBe(false);
    expect(keys.some((k) => k.includes("t3:default"))).toBe(false);
    expect(keys.some((k) => k.includes("claude-no-tools"))).toBe(false);
    expect(result.relaxedFilter).toBe(false);
  });

  test("filters out models lacking session modalities or sufficient context length", () => {
    const result = buildRoutingCandidates({
      capabilities: CAPABILITIES,
      catalogs: CATALOGS,
      session: {
        turnCount: 2,
        requiredModalities: new Set(["text", "pdf"]),
        estimatedSessionInputTokens: 250_000,
        estimatedSessionOutputTokens: 20_000,
      },
    });

    const ids = new Set(result.candidates.map((c) => c.modelId));
    // DeepSeek lacks pdf, Claude Opus 5.5 in fixture has 200k context (< 250k + headroom)
    expect(ids.has("neuralwatt/deepseek-v4.1-flash")).toBe(false);
    expect(ids.has("claude-opus-5-5")).toBe(false);
    expect(ids.has("gpt-6.2-astra")).toBe(true);
    expect(ids.has("gemini-4-neon")).toBe(true);
  });

  test("formats anonymous effort, context, AA metrics, and session cost estimates", () => {
    const result = buildRoutingCandidates({
      capabilities: CAPABILITIES,
      catalogs: CATALOGS,
      session: {
        turnCount: 1,
        requiredModalities: new Set(["text"]),
        estimatedSessionInputTokens: 50_000,
        estimatedSessionOutputTokens: 10_000,
      },
    });
    const astraHigh = result.candidates.find(
      (c) => c.key === "codex|gpt-6.2-astra|reasoningEffort=high",
    )!;
    const text = formatCandidateCriterion(astraHigh);
    expect(text).not.toContain("GPT-6.2 Astra");
    expect(text).not.toContain("Effort:");
    expect(text).not.toContain("Frontier reasoning model for coding and computer use.");
    expect(text).toContain("1,050,000");
    expect(text).toContain("Intelligence Index: 60.3");
    expect(text).not.toContain("Engineering Index");
    expect(text).not.toContain("Coding Agent Index");
    expect(text).toContain("Cost/task: $2.07");
    expect(text).toContain("Benchmark time: 1 min");
    expect(text).not.toContain("tok/s");
    expect(text).toContain("AA-Omniscience v1.1");
    expect(text).toContain("total (net) score");
    expect(text).not.toContain("% correct");
    expect(formatCandidateCriterion({ ...astraHigh, omniscience: undefined, ratings: { ...astraHigh.ratings!, omniscienceAccuracy: 66 } })).not.toContain("Omniscience");
    expect(text).toContain("hallucination rate among non-correct responses");
    const timed = (seconds: number | null) => formatCandidateCriterion({
      ...astraHigh,
      ratings: { ...astraHigh.ratings!, timePerTaskSeconds: seconds, medianEndToEndSeconds: null },
    });
    expect(timed(19)).toContain("Benchmark time: 0 min");
    expect(timed(29.99)).toEqual(timed(19));
    expect(timed(30)).toEqual(timed(55));
    expect(timed(55)).toContain("Benchmark time: 1 min");
    expect(timed(60)).toContain("Benchmark time: 1 min");
    expect(timed(90)).toContain("Benchmark time: 2 min");
    expect(timed(null)).not.toMatch(/Benchmark time|tok\/s/);
    expect(text).toContain("Switching cost: $0.4000");
    expect(text).toContain("Session output cost: $0.4000");
  });

  test("includes Coding Agent Index only when artificial_analysis_coding_index is non-null", () => {
    const withCoding: LoadedCatalogs = {
      modelsDev: CATALOGS.modelsDev,
      artificialAnalysis: [
        {
          id: "1",
          name: "GPT-6.2 Astra (High)",
          slug: "gpt-6-2-astra-high",
          evaluations: {
            artificial_analysis_intelligence_index: 60.3,
            artificial_analysis_coding_index: 64.2,
            artificial_analysis_engineering_index: 63.7,
          },
          artificial_analysis_intelligence_index_cost: { cost_per_task: { total_cost: 2.0739 } },
          performance: {
            median_end_to_end_response_time_seconds: 48.64,
            median_output_tokens_per_second: 37.7,
          },
        },
      ],
    };
    const result = buildRoutingCandidates({
      capabilities: CAPABILITIES,
      catalogs: withCoding,
      session: {
        turnCount: 0,
        requiredModalities: new Set(["text"]),
        estimatedSessionInputTokens: 2_000,
        estimatedSessionOutputTokens: 0,
      },
    });
    const astraHigh = result.candidates.find(
      (c) => c.key === "codex|gpt-6.2-astra|reasoningEffort=high",
    )!;
    const text = formatCandidateCriterion(astraHigh);
    expect(text).toContain("Coding Agent Index: 64.2");
    expect(text).not.toContain("Engineering Index");
  });
});
