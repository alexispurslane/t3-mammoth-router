import { describe, expect, test } from "bun:test";
import { applyRoutingPolicy } from "../src/routingPolicy.ts";
import { formatCandidateCriterion, type RoutingCandidate } from "../src/candidates.ts";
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
      history: hugeHistory,
      currentPrompt: "Fix the race condition in lock.ts",
      maxChars: 8_000,
    });

    expect(state).not.toMatch(/Estimated session tokens|Active modalities/);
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
              choice: "option-2",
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
      currentSelection: {providerInstanceId: "claudeAgent", modelId: "claude-opus-5-5", options: {effort: "high"}},
      candidates: [
        ...CANDIDATES,
        { ...CANDIDATES[1]!, effortValue: "low", modelOptions: { effort: "low" }, key: "opus-low" },
        { ...CANDIDATES[1]!, effortValue: null, modelOptions: {}, key: "opus-default" },
      ],
      fetchFn: fakeFetch,
    });

    expect(capturedAuth).toBe("Bearer nw-secret");
    expect(capturedBody?.state).toContain("Current option: option-2");
    expect(capturedBody?.model).toBe("mammoth-1");
    const questions = capturedBody?.questions as Record<string, { type: string; instructions: string; criteria: Record<string, string> }>;
    expect(questions.route?.instructions).toContain("recovery semantics");
    expect(questions.route?.instructions).toContain("accurately and autonomously");
    expect(questions.route?.instructions).toContain("give Intelligence at least as much weight as Omniscience");
    expect(questions.route?.instructions).toContain("decide what to do");
    expect(questions.route?.instructions).toContain("when Omniscience is low");
    expect(questions.route?.instructions).toContain("machine-checkable condition");
    expect(questions.route?.instructions).toContain("claims outside that check");
    expect(questions.route?.instructions).toContain("Reading primary sources");
    expect(questions.route?.instructions).toContain("web research");
    expect(questions.route?.type).toBe("choice");

    expect(Object.keys(questions.route!.criteria)).toEqual(["option-3", "option-1", "option-2", "option-4"]);
    const criteria = JSON.stringify(questions.route!.criteria);
    expect(criteria).not.toMatch(/claude|neuralwatt|deepseek/i);
    expect(questions.route!.criteria["option-2"]).toContain("Switching cost: $0.0000");
    expect(questions.route!.criteria["option-1"]).toContain("Switching cost: $0.0010");
    expect(criteria).toContain("Weekly provider quota: unknown");
    expect(criteria).toContain("Weekly model quota: unknown");

    expect(decision.source).toBe("mammoth");
    expect(decision.candidate.key).toBe("claudeAgent|claude-opus-5-5|effort=high");
    expect(decision.confidence).toBeCloseTo(0.87, 4);
  });

  for (const profile of ["auto", "fast", "deep"] as const) {
    test(`${profile} uses the shared Intelligence scale and its own cost guidance`, async () => {
      let criteria: Record<string, string> = {};
      let instructions = "";
      let state = "";
      await chooseCandidateWithMammoth({
        apiKey: "test",
        endpoint: "https://example.test",
        model: "mammoth-1",
        profile,
        modelDirections: [
          { whenAvailable: ["claudeAgent|claude-opus-5-5"], applyTo: ["opencode_neuralwatt|neuralwatt/deepseek-v4.1-flash|high,xhigh"], text: "Save this option for later." },
          { whenAvailable: ["codex|missing"], applyTo: ["claudeAgent|claude-opus-5-5"], text: "Inactive direction." },
          { whenAvailable: [], applyTo: ["claudeAgent|claude-opus-5-5|medium"], text: "Different effort." },
        ],
        state: "Implement a specified protocol.",
        candidates: CANDIDATES,
        fetchFn: (async (_, init) => {
          const body = JSON.parse(String(init?.body));
          criteria = body.questions.route.criteria;
          instructions = body.questions.route.instructions;
          state = body.state;
          return Response.json({ answers: { route: { choice: "option-1" } } });
        }) as typeof fetch,
      });

      expect(state.startsWith("Routing default for implementation requests: Deliver the working feature end to end unless the user asked for a narrower deliverable.\nCurrent option:")).toBe(profile === "auto");
      expect(instructions).toContain("a turn draws from both");
      expect(instructions).toContain("Choose a reserve option only when the best ordinary option presents a substantial risk");
      expect(Object.keys(criteria).sort()).toEqual(["option-1", "option-2"]);
      expect(criteria["option-1"]).toContain("User direction: Save this option for later.");
      expect(criteria["option-2"]).not.toContain("User direction:");
      expect(JSON.stringify(criteria)).not.toContain("claude-opus");
      expect(instructions).not.toContain("claude-opus");
      expect(instructions).toContain("54 to 56");
      expect(instructions).toContain("30 to 35");
      expect(instructions.includes("disproportionately large increase in benchmark cost per task")).toBe(profile === "auto");
    });
  }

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


test("Fable efforts receive both weekly allowances and Opus receives only its shared allowance", () => {
  const now = Date.now();
  const opus = CANDIDATES[1]!;
  const fable = { ...opus, modelId: "claude-fable-5" };
  const candidates = applyRoutingPolicy({
    candidates: [opus, fable, { ...fable, effortValue: "low" }],
    snapshots: new Map([[opus.providerInstanceId, { checkedAt: now, windows: [
      { id: "five_hour", weekly: false, usedPercent: 97, resetsAt: null },
      { id: "seven_day", weekly: true, usedPercent: 6, resetsAt: null },
      { id: "seven_day_fable", weekly: true, usedPercent: 8, resetsAt: null },
    ] }]]),
    profile: "deep", now,
  });
  const rows = candidates.map(candidate => formatCandidateCriterion(candidate));
  for (const row of rows) expect(row).toContain("Weekly provider quota: 94% remaining");
  for (const row of rows) expect(row).toContain("(pool-1)");
  expect(rows[0]).not.toContain("Reserve option");
  for (const row of rows.slice(1)) expect(row).toContain("Reserve option");
  expect(rows[0]).not.toContain("(pool-2)");
  expect(rows[1]).toContain("(pool-2)");
  expect(rows[2]).toContain("(pool-2)");
  expect(rows[0]).toContain("Weekly model quota: unknown");
  for (const row of rows.slice(1)) expect(row).toContain("Weekly model quota: 92% remaining");
});

test("a single known weekly pool does not make a candidate a reserve option", () => {
  const model = CANDIDATES[0]!;
  const reading = { pool: "pool-1", remainingPercent: 90, resetsInMinutes: 120 };
  for (const weeklyQuota of [{}, { model: reading }, { provider: reading, model: reading }]) {
    expect(formatCandidateCriterion({ ...model, weeklyQuota })).not.toContain("Reserve option");
  }
});

test("Opus hides both GPTs and releases only the specified Astra efforts when Fable is absent", () => {
  const opus = CANDIDATES[1]!;
  const fable = { ...opus, modelId: "claude-fable-5-2" };
  const sol = { ...opus, providerInstanceId: "codex", modelId: "gpt-6.2-sol" };
  const astra = ["low", "medium", "high", "xhigh", "max"].map(effortValue => ({
    ...sol, modelId: "gpt-6.2-astra", effortValue,
  }));
  const preferences = {
    conserveQuotaFor: [],
    modelRules: [
      { preferred: opus, over: sol },
      { preferred: opus, over: astra[0]!, exception: { whenUnavailable: fable, allowEfforts: ["high", "xhigh", "max"] } },
    ],
  };
  const filter = (candidates: RoutingCandidate[]) => applyRoutingPolicy({
    candidates, preferences, now: 1, snapshots: new Map(), profile: "auto",
  });
  expect(filter([opus, fable, sol, ...astra])).toEqual([opus, fable]);
  expect(filter([opus, sol, ...astra])).toEqual([opus, ...astra.slice(2)]);
  expect(filter([fable, sol, ...astra])).toEqual([fable, sol, ...astra]);
  expect(filter([sol, ...astra])).toEqual([sol, ...astra]);
});
