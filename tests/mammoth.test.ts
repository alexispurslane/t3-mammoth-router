import { describe, expect, test } from "bun:test";
import type { RoutingCandidate } from "../src/candidates.ts";
import {
  buildDecisionState,
  chooseCandidateWithMammoth,
  type RoutingProfile,
} from "../src/mammoth.ts";

const CANDIDATES: RoutingCandidate[] = [
  {
    key: "opencode_neuralwatt|neuralwatt/deepseek-v4.1-flash|variant=high",
    providerInstanceId: "opencode_neuralwatt",
    driverKind: "opencode",
    providerDisplayName: "NeuralWatt",
    modelId: "neuralwatt/deepseek-v4.1-flash",
    modelName: "DeepSeek V4.1 Flash",
    description: "Fast reasoning and coding model.",
    contextLengthTokens: 1_048_560,
    effortOptionId: "variant",
    effortValue: "high",
    modelOptions: { variant: "high" },
    ratings: {
      intelligenceIndex: 28.7,
      codingIndex: null,
      engineeringIndex: 34.4,
      omniscienceAccuracy: null,
      costPerTaskUsd: 0.4562,
      timePerTaskSeconds: null,
      medianEndToEndSeconds: 14.19,
      medianOutputTokensPerSecond: 186.35,
    },
    ratingsEffortMatch: "exact",
    sessionCosts: { uncachedInputCostUsd: 0.001, sessionOutputCostUsd: 0 },
  },
  {
    key: "claudeAgent|claude-opus-5-5|effort=high",
    providerInstanceId: "claudeAgent",
    driverKind: "claudeAgent",
    providerDisplayName: "Claude",
    modelId: "claude-opus-5-5",
    modelName: "Claude Opus 5.5",
    description: "Claude model for long-running agentic coding.",
    contextLengthTokens: 1_000_000,
    effortOptionId: "effort",
    effortValue: "high",
    modelOptions: { effort: "high" },
    ratings: {
      intelligenceIndex: 51.8,
      codingIndex: null,
      engineeringIndex: 57.8,
      omniscienceAccuracy: null,
      costPerTaskUsd: 3.4647,
      timePerTaskSeconds: null,
      medianEndToEndSeconds: 46.76,
      medianOutputTokensPerSecond: 77.47,
    },
    ratingsEffortMatch: "exact",
    sessionCosts: { uncachedInputCostUsd: 0.02, sessionOutputCostUsd: 0 },
  },
];

describe("buildDecisionState", () => {
  test("bounds state length to stay within mammoth-1 context budget while keeping latest prompt", () => {
    const hugeHistory = Array.from({ length: 20 }, (_, i) => ({
      role: (i % 2 === 0 ? "user" : "assistant") as "user" | "assistant",
      summary: `Turn ${i}: ` + "x".repeat(4_000),
    }));

    const state = buildDecisionState({
      turnCount: 10,
      estimatedInputTokens: 45_000,
      estimatedOutputTokens: 12_000,
      modalities: ["text", "image"],
      currentSelectionLabel: "Claude Opus 5.5 (effort=high)",
      history: hugeHistory,
      currentPrompt: "Fix the race condition in lock.ts",
      maxChars: 8_000,
    });

    expect(state.length).toBeLessThanOrEqual(8_000);
    expect(state).toContain("Fix the race condition in lock.ts");
    expect(state).toContain("Turn: 11");
  });
});

describe("chooseCandidateWithMammoth", () => {
  test("posts choice question to NeuralWatt /v1/systemone and returns chosen candidate with confidence", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    let capturedAuth: string | null = null as string | null;
    const fakeFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      capturedAuth = new Headers(init?.headers).get("authorization");
      capturedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(
        JSON.stringify({
          answers: {
            route: {
              choice: "claudeAgent|claude-opus-5-5|effort=high",
              confidence: 0.87,
              probabilities: {
                "claudeAgent|claude-opus-5-5|effort=high": 0.87,
                "opencode_neuralwatt|neuralwatt/deepseek-v4.1-flash|variant=high": 0.13,
              },
            },
          },
        }),
        { status: 200 },
      );
    }) as unknown as typeof fetch;

    const decision = await chooseCandidateWithMammoth({
      apiKey: "nw-secret",
      endpoint: "https://api.neuralwatt.com/v1/systemone",
      model: "mammoth-1",
      profile: "auto",
      state: "User wants a complex refactor across 12 modules.",
      candidates: CANDIDATES,
      fetchFn: fakeFetch,
    });

    expect(capturedAuth).toBe("Bearer nw-secret");
    expect(capturedBody?.model).toBe("mammoth-1");
    const questions = capturedBody?.questions as Record<string, { type: string; criteria: Record<string, string> }>;
    expect(questions.route?.type).toBe("choice");
    expect(Object.keys(questions.route?.criteria ?? {})).toHaveLength(2);

    expect(decision.source).toBe("mammoth");
    expect(decision.candidate.key).toBe("claudeAgent|claude-opus-5-5|effort=high");
    expect(decision.confidence).toBeCloseTo(0.87, 4);
  });

  test("falls back deterministically by profile when NeuralWatt API fails", async () => {
    const failingFetch = (async () => new Response("boom", { status: 503 })) as unknown as typeof fetch;

    const pick = async (profile: RoutingProfile) =>
      chooseCandidateWithMammoth({
        apiKey: "nw-secret",
        endpoint: "https://api.neuralwatt.com/v1/systemone",
        model: "mammoth-1",
        profile,
        state: "Hello",
        candidates: CANDIDATES,
        fetchFn: failingFetch,
      });

    const fast = await pick("fast");
    expect(fast.source).toBe("fallback");
    expect(fast.candidate.modelId).toBe("neuralwatt/deepseek-v4.1-flash");

    const deep = await pick("deep");
    expect(deep.source).toBe("fallback");
    expect(deep.candidate.modelId).toBe("claude-opus-5-5");
  });
});
