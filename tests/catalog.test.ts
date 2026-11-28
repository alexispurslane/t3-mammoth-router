import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CatalogStore,
  extractBenchmarkRatings,
  findArtificialAnalysisEntry,
  findModelsDevModel,
  type ArtificialAnalysisEntry,
  type ModelsDevCatalog,
} from "../src/catalog.ts";

const SAMPLE_MODELS_DEV: ModelsDevCatalog = {
  openai: {
    models: {
      "gpt-6.2-astra": {
        id: "gpt-6.2-astra",
        name: "GPT-6.2 Astra",
        description: "Frontier reasoning model for coding and computer use.",
        canonical_model_id: "openai/gpt-6.2-astra",
        tool_call: true,
        reasoning: true,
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
        reasoning: true,
        modalities: { input: ["text", "image", "pdf"], output: ["text"] },
        limit: { context: 1000000, output: 128000 },
        cost: { input: 4, output: 20 },
      },
    },
  },
  google: {
    models: {
      "gemini-4-neon": {
        id: "gemini-4-neon",
        name: "Gemini 4 Neon",
        description: "Google Gemini 4 model for fast frontier coding.",
        canonical_model_id: "google/gemini-4-neon",
        tool_call: true,
        reasoning: true,
        modalities: { input: ["text", "image", "video", "audio", "pdf"], output: ["text"] },
        limit: { context: 1048576, output: 65536 },
        cost: { input: 3, output: 15 },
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
        reasoning: true,
        modalities: { input: ["text", "image"], output: ["text"] },
        limit: { context: 1048560, output: 393216 },
        cost: { input: 0.15, output: 0.6 },
      },
    },
  },
};

const SAMPLE_AA_ENTRIES: ArtificialAnalysisEntry[] = [
  {
    id: "1",
    name: "Claude Opus 5.5 (Max, Default Fallback)",
    slug: "claude-opus-5-5",
    evaluations: {
      artificial_analysis_intelligence_index: 59.1,
      artificial_analysis_coding_index: null,
      artificial_analysis_engineering_index: 65.3,
    },
    artificial_analysis_intelligence_index_cost: {
      total_cost: 8909.67,
      cost_per_task: { total_cost: 10.0364 },
    },
    performance: {
      median_output_tokens_per_second: 97.9,
      median_end_to_end_response_time_seconds: 708.23,
    },
  },
  {
    id: "2",
    name: "Claude Opus 5.5 (High, Default Fallback)",
    slug: "claude-opus-5-5-high",
    evaluations: {
      artificial_analysis_intelligence_index: 51.8,
      artificial_analysis_coding_index: null,
      artificial_analysis_engineering_index: 57.8,
    },
    artificial_analysis_intelligence_index_cost: {
      total_cost: 3000,
      cost_per_task: { total_cost: 3.4647 },
    },
    performance: {
      median_output_tokens_per_second: 77.47,
      median_end_to_end_response_time_seconds: 46.76,
    },
  },
  {
    id: "3",
    name: "Gemini 4 Neon (Xhigh)",
    slug: "gemini-4-neon",
    evaluations: {
      artificial_analysis_intelligence_index: 61.5,
      artificial_analysis_coding_index: null,
      artificial_analysis_engineering_index: 67.0,
    },
    artificial_analysis_intelligence_index_cost: {
      cost_per_task: { total_cost: 6.4448 },
    },
    performance: {
      median_output_tokens_per_second: 115.62,
      median_end_to_end_response_time_seconds: 107.17,
    },
  },
  {
    id: "4",
    name: "DeepSeek V4.1 Flash 1017 (Non-reasoning)",
    slug: "deepseek-v4-1-flash-1017-non-reasoning",
    evaluations: {
      artificial_analysis_intelligence_index: 18.5,
      artificial_analysis_engineering_index: 25.0,
    },
    artificial_analysis_intelligence_index_cost: {
      cost_per_task: { total_cost: 0.4254 },
    },
    performance: {
      median_output_tokens_per_second: 176.01,
      median_end_to_end_response_time_seconds: 3.71,
    },
  },
  {
    id: "5",
    name: "DeepSeek V4.1 Flash 1017 (Max)",
    slug: "deepseek-v4-1-flash-1017",
    evaluations: {
      artificial_analysis_intelligence_index: 32.4,
      artificial_analysis_engineering_index: 37.5,
    },
    artificial_analysis_intelligence_index_cost: {
      cost_per_task: { total_cost: 0.6021 },
    },
    performance: {
      median_output_tokens_per_second: 191.51,
      median_end_to_end_response_time_seconds: 13.87,
    },
  },
  {
    id: "6",
    name: "GPT-6.2 Astra (Max)",
    slug: "gpt-6-2-astra",
    evaluations: {
      artificial_analysis_intelligence_index: 62.2,
      artificial_analysis_engineering_index: 66.7,
    },
    artificial_analysis_intelligence_index_cost: {
      cost_per_task: { total_cost: 3.9979 },
    },
    performance: {
      median_output_tokens_per_second: 55.65,
      median_end_to_end_response_time_seconds: 352.24,
    },
  },
];

describe("findModelsDevModel", () => {
  test("matches prefixed opencode models via prefix/slug lookup", () => {
    const model = findModelsDevModel(SAMPLE_MODELS_DEV, {
      driverKind: "opencode",
      modelId: "neuralwatt/deepseek-v4.1-flash",
    });
    expect(model?.name).toBe("DeepSeek V4.1 Flash");
    expect(model?.cost?.input).toBe(0.15);
  });

  test("maps built-in T3 driver kinds to first-party models.dev providers", () => {
    expect(
      findModelsDevModel(SAMPLE_MODELS_DEV, {
        driverKind: "codex",
        modelId: "gpt-6.2-astra",
      })?.name,
    ).toBe("GPT-6.2 Astra");
    expect(
      findModelsDevModel(SAMPLE_MODELS_DEV, {
        driverKind: "claudeAgent",
        modelId: "claude-opus-5-5",
      })?.name,
    ).toBe("Claude Opus 5.5");
    expect(
      findModelsDevModel(SAMPLE_MODELS_DEV, {
        driverKind: "antigravity",
        modelId: "gemini-4-neon",
      })?.name,
    ).toBe("Gemini 4 Neon");
  });
});

describe("findArtificialAnalysisEntry", () => {
  test("matches explicit effort suffixes and base slugs labeled with highest effort", () => {
    const opusHigh = findArtificialAnalysisEntry(SAMPLE_AA_ENTRIES, {
      modelId: "claude-opus-5-5",
      effortValue: "high",
    });
    expect(opusHigh?.matchedEffort).toBe("exact");
    expect(opusHigh?.entry.slug).toBe("claude-opus-5-5-high");

    const opusMax = findArtificialAnalysisEntry(SAMPLE_AA_ENTRIES, {
      modelId: "claude-opus-5-5",
      effortValue: "max",
    });
    expect(opusMax?.matchedEffort).toBe("exact");
    expect(opusMax?.entry.slug).toBe("claude-opus-5-5");

    const neonXhigh = findArtificialAnalysisEntry(SAMPLE_AA_ENTRIES, {
      modelId: "gemini-4-neon",
      effortValue: "xhigh",
    });
    expect(neonXhigh?.matchedEffort).toBe("exact");
    expect(neonXhigh?.entry.slug).toBe("gemini-4-neon");
  });

  test("uses models.dev canonical_model_id to match dated AA slugs and none -> non-reasoning", () => {
    const dsNone = findArtificialAnalysisEntry(SAMPLE_AA_ENTRIES, {
      modelId: "neuralwatt/deepseek-v4.1-flash",
      canonicalModelId: "deepseek/deepseek-v4.1-flash-1017",
      effortValue: "none",
    });
    expect(dsNone?.matchedEffort).toBe("exact");
    expect(dsNone?.entry.slug).toBe("deepseek-v4-1-flash-1017-non-reasoning");

    const dsMax = findArtificialAnalysisEntry(SAMPLE_AA_ENTRIES, {
      modelId: "neuralwatt/deepseek-v4.1-flash",
      canonicalModelId: "deepseek/deepseek-v4.1-flash-1017",
      effortValue: "max",
    });
    expect(dsMax?.matchedEffort).toBe("exact");
    expect(dsMax?.entry.slug).toBe("deepseek-v4-1-flash-1017");
  });

  test("falls back to base variant when an unbenchmarked effort such as ultra is requested", () => {
    const astraUltra = findArtificialAnalysisEntry(SAMPLE_AA_ENTRIES, {
      modelId: "gpt-6.2-astra",
      effortValue: "ultra",
    });
    expect(astraUltra?.matchedEffort).toBe("fallback");
    expect(astraUltra?.entry.slug).toBe("gpt-6-2-astra");
  });
});

describe("extractBenchmarkRatings", () => {
  test("extracts Free-tier metrics and substitutes engineering index when coding index is null", () => {
    const ratings = extractBenchmarkRatings(SAMPLE_AA_ENTRIES[1]!);
    expect(ratings.intelligenceIndex).toBe(51.8);
    expect(ratings.codingIndex).toBeNull();
    expect(ratings.engineeringIndex).toBe(57.8);
    expect(ratings.costPerTaskUsd).toBe(3.4647);
    expect(ratings.timePerTaskSeconds).toBeNull();
    expect(ratings.medianEndToEndSeconds).toBe(46.76);
    expect(ratings.medianOutputTokensPerSecond).toBe(77.47);
    expect(ratings.omniscienceAccuracy).toBeNull();
  });
});

describe("CatalogStore", () => {
  test("paginates Artificial Analysis Free endpoint and caches both catalogs on disk", async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), "tmr-cache-"));
    let fetchCount = 0;
    const fakeFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      fetchCount += 1;
      if (url.includes("models.dev")) {
        return new Response(JSON.stringify(SAMPLE_MODELS_DEV), { status: 200 });
      }
      if (url.includes("page=1")) {
        return new Response(
          JSON.stringify({
            pagination: { page: 1, page_size: 200, total_pages: 2, has_more: true },
            data: SAMPLE_AA_ENTRIES.slice(0, 3),
          }),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          pagination: { page: 2, page_size: 200, total_pages: 2, has_more: false },
          data: SAMPLE_AA_ENTRIES.slice(3),
        }),
        { status: 200 },
      );
    }) as typeof fetch;

    try {
      const store = new CatalogStore({
        cacheDir,
        modelsDevUrl: "https://models.dev/api.json",
        artificialAnalysisBaseUrl: "https://artificialanalysis.ai/api/v2",
        artificialAnalysisApiKey: "test-key",
        artificialAnalysisTier: "free",
        ttlMs: 60_000,
        fetchFn: fakeFetch,
      });

      const first = await store.load();
      expect(Object.keys(first.modelsDev)).toContain("openai");
      expect(first.artificialAnalysis).toHaveLength(6);
      expect(fetchCount).toBe(3);

      // Second load uses fresh disk cache with zero network fetches.
      const secondStore = new CatalogStore({
        cacheDir,
        modelsDevUrl: "https://models.dev/api.json",
        artificialAnalysisBaseUrl: "https://artificialanalysis.ai/api/v2",
        artificialAnalysisApiKey: "test-key",
        artificialAnalysisTier: "free",
        ttlMs: 60_000,
        fetchFn: fakeFetch,
      });
      const second = await secondStore.load();
      expect(second.artificialAnalysis).toHaveLength(6);
      expect(fetchCount).toBe(3);
    } finally {
      await rm(cacheDir, { recursive: true, force: true });
    }
  });
});
