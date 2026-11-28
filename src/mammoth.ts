import { formatCandidateCriterion, type InputModality, type RoutingCandidate } from "./candidates.ts";

export type RoutingProfile = "auto" | "fast" | "deep";

export interface HistoryTurnSummary {
  readonly role: "user" | "assistant";
  readonly summary: string;
}

export interface DecisionStateInput {
  readonly turnCount: number;
  readonly estimatedInputTokens: number;
  readonly estimatedOutputTokens: number;
  readonly modalities: ReadonlyArray<InputModality>;
  readonly currentSelectionLabel: string | null;
  readonly history: ReadonlyArray<HistoryTurnSummary>;
  readonly currentPrompt: string;
  readonly maxChars?: number;
}

export interface MammothRoutingInput {
  readonly apiKey: string | undefined;
  readonly endpoint: string;
  readonly model: string;
  readonly profile: RoutingProfile;
  readonly state: string;
  readonly candidates: ReadonlyArray<RoutingCandidate>;
  readonly fetchFn?: typeof fetch;
}

export interface RoutingDecision {
  readonly candidate: RoutingCandidate;
  readonly source: "mammoth" | "single-candidate" | "fallback";
  readonly confidence: number | null;
  readonly fallbackReason?: string;
}

const DEFAULT_MAX_STATE_CHARS = 24_000;

const PROFILE_INSTRUCTIONS: Readonly<Record<RoutingProfile, string>> = {
  auto:
    "Select the best (provider, model, effort) candidate for this coding assistant turn. " +
    "Balance task difficulty, benchmark scores, latency, cost per task, " +
    "and session uncached read/output costs. Use cheaper, faster options for simple or routine requests " +
    "and stronger higher-effort options for hard debugging, architecture, or complex reasoning.",
  fast:
    "Select the fastest and most cost-effective (provider, model, effort) candidate that is still " +
    "capable enough to handle this turn accurately. Strongly prefer low median latency, low cost per task, " +
    "and low session read/output costs unless the prompt clearly requires frontier reasoning.",
  deep:
    "Select the highest-capability (provider, model, effort) candidate suited for this turn. " +
    "Prioritize high Intelligence Index and Coding Agent scores (when present) and deeper thinking effort " +
    "whenever the task involves non-trivial engineering, analysis, or multi-step reasoning.",
};

function clipMiddle(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 32) return text.slice(0, maxChars);
  const head = Math.floor(maxChars * 0.6);
  const tail = maxChars - head - 18;
  return `${text.slice(0, head)}\n...[truncated]...\n${text.slice(text.length - Math.max(0, tail))}`;
}

/**
 * Assemble a bounded `state` string for Mammoth-1 that fits comfortably inside
 * its 16,384-token window while always preserving session stats and the latest prompt.
 */
export function buildDecisionState(input: DecisionStateInput): string {
  const maxChars = input.maxChars ?? DEFAULT_MAX_STATE_CHARS;
  const headerLines = [
    `Turn: ${input.turnCount + 1}`,
    `Estimated session tokens: ${input.estimatedInputTokens} input, ${input.estimatedOutputTokens} output`,
    `Active modalities: ${input.modalities.join(", ")}`,
    ...(input.currentSelectionLabel ? [`Current worker model: ${input.currentSelectionLabel}`] : []),
  ];
  const header = headerLines.join("\n");

  const promptBudget = Math.max(512, Math.floor(maxChars * 0.55));
  const boundedPrompt = clipMiddle(input.currentPrompt, promptBudget);
  const promptSection = `\n\nCurrent user prompt:\n${boundedPrompt}`;

  const remainingForHistory = maxChars - header.length - promptSection.length - 32;
  if (remainingForHistory <= 120 || input.history.length === 0) {
    return clipMiddle(`${header}${promptSection}`, maxChars);
  }

  const keptTurns: string[] = [];
  let used = 0;
  for (let i = input.history.length - 1; i >= 0; i -= 1) {
    const turn = input.history[i]!;
    const line = `[${turn.role}] ${clipMiddle(turn.summary.replace(/\s+/g, " ").trim(), 400)}`;
    if (used + line.length + 1 > remainingForHistory) break;
    keptTurns.unshift(line);
    used += line.length + 1;
  }

  if (keptTurns.length === 0) {
    return clipMiddle(`${header}${promptSection}`, maxChars);
  }

  const combined = `${header}\n\nRecent conversation:\n${keptTurns.join("\n")}${promptSection}`;
  return combined.length <= maxChars ? combined : clipMiddle(combined, maxChars);
}

function scoreFallbackCandidate(candidate: RoutingCandidate, profile: RoutingProfile): number {
  const ii = candidate.ratings?.intelligenceIndex ?? 30;
  const coding = candidate.ratings?.codingIndex ?? ii;
  const quality = ii * 0.5 + coding * 0.5;
  const cost = candidate.ratings?.costPerTaskUsd ?? 3;
  const latency = candidate.ratings?.timePerTaskSeconds ?? candidate.ratings?.medianEndToEndSeconds ?? 30;

  if (profile === "deep") {
    return quality * 10 - latency * 0.01;
  }
  if (profile === "fast") {
    return quality - cost * 15 - latency * 0.6;
  }
  return quality - cost * 3 - latency * 0.08;
}

function selectFallback(
  candidates: ReadonlyArray<RoutingCandidate>,
  profile: RoutingProfile,
  reason: string,
): RoutingDecision {
  let best = candidates[0]!;
  let bestScore = scoreFallbackCandidate(best, profile);
  for (let i = 1; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    const score = scoreFallbackCandidate(candidate, profile);
    if (score > bestScore) {
      best = candidate;
      bestScore = score;
    }
  }
  return {
    candidate: best,
    source: "fallback",
    confidence: null,
    fallbackReason: reason,
  };
}

interface SystemOneRouteAnswer {
  readonly choice?: string;
  readonly value?: string;
  readonly confidence?: number;
  readonly probabilities?: Record<string, number>;
}

interface SystemOneResponse {
  readonly answers?: {
    readonly route?: SystemOneRouteAnswer;
  };
}

/**
 * Ask NeuralWatt Mammoth-1 (`/v1/systemone`) to pick the best routing candidate
 * using a single-pass `choice` question. Falls back deterministically if only one
 * candidate exists, if no API key is configured, or if the API call fails.
 */
export async function chooseCandidateWithMammoth(
  input: MammothRoutingInput,
): Promise<RoutingDecision> {
  if (input.candidates.length === 0) {
    throw new Error("No routing candidates available.");
  }
  if (input.candidates.length === 1) {
    return {
      candidate: input.candidates[0]!,
      source: "single-candidate",
      confidence: 1,
    };
  }
  if (!input.apiKey) {
    return selectFallback(input.candidates, input.profile, "NEURALWATT_API_KEY is not configured");
  }

  const criteria: Record<string, string> = {};
  const byKey = new Map<string, RoutingCandidate>();
  for (const candidate of input.candidates) {
    criteria[candidate.key] = formatCandidateCriterion(candidate);
    byKey.set(candidate.key, candidate);
  }

  // Reserve budget for criteria + instructions so total stays well below 16,384 tokens.
  const criteriaChars = Object.entries(criteria).reduce(
    (sum, [k, v]) => sum + k.length + v.length + 8,
    0,
  );
  const maxStateChars = Math.max(1_500, 46_000 - criteriaChars);
  const boundedState = clipMiddle(input.state, maxStateChars);

  const quotaInstruction = input.candidates.some(candidate => candidate.subscriptionQuota)
    ? " When subscription quota is reported, consider the percentage remaining and time to reset. " +
      "Conserve low balances for turns where they provide a meaningful advantage. " +
      "Published API costs do not measure remaining subscription allowance."
    : "";
  const fetchFn = input.fetchFn ?? fetch;
  try {
    const response = await fetchFn(input.endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${input.apiKey}`,
      },
      body: JSON.stringify({
        model: input.model,
        state: boundedState,
        questions: {
          route: {
            type: "choice",
            instructions: PROFILE_INSTRUCTIONS[input.profile] + quotaInstruction,
            criteria,
          },
        },
      }),
    });

    if (!response.ok) {
      const body = await response.text().catch(() => "");
      return selectFallback(
        input.candidates,
        input.profile,
        `Mammoth HTTP ${response.status}${body ? `: ${body.slice(0, 120)}` : ""}`,
      );
    }

    const payload = (await response.json()) as SystemOneResponse;
    const answer = payload.answers?.route;
    const pickedKey = answer?.choice ?? answer?.value;
    if (!pickedKey) {
      return selectFallback(input.candidates, input.profile, "Mammoth returned no route choice");
    }

    const matched = byKey.get(pickedKey);
    if (!matched) {
      return selectFallback(
        input.candidates,
        input.profile,
        `Mammoth returned unknown candidate key "${pickedKey}"`,
      );
    }

    const confidence =
      typeof answer?.confidence === "number"
        ? answer.confidence
        : typeof answer?.probabilities?.[pickedKey] === "number"
          ? answer.probabilities[pickedKey]!
          : null;

    return {
      candidate: matched,
      source: "mammoth",
      confidence,
    };
  } catch (error) {
    return selectFallback(input.candidates, input.profile, `Mammoth request failed: ${String(error)}`);
  }
}
