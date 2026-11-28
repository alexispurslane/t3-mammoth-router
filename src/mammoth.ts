import type { ModelDirection } from "./config.ts";
import { workerSelectionsEqual, type WorkerModelSelection } from "./sessionStore.ts";
import { formatCandidateCriterion, type RoutingCandidate } from "./candidates.ts";

export type RoutingProfile = "auto" | "fast" | "deep";

export interface HistoryTurnSummary {
  readonly role: "user" | "assistant";
  readonly summary: string;
}

export interface DecisionStateInput {
  readonly turnCount: number;
  readonly history: ReadonlyArray<HistoryTurnSummary>;
  readonly currentPrompt: string;
  readonly maxChars?: number;
}

export interface MammothRoutingInput {
  readonly apiKey: string | undefined;
  readonly endpoint: string;
  readonly model: string;
  readonly profile: RoutingProfile;
  readonly currentSelection?: WorkerModelSelection | null;
  readonly state: string;
  readonly candidates: ReadonlyArray<RoutingCandidate>;
  readonly modelDirections?: readonly ModelDirection[];
  readonly fetchFn?: typeof fetch;
}

export interface RoutingDecision {
  readonly candidate: RoutingCandidate;
  readonly source: "mammoth" | "single-candidate" | "fallback";
  readonly confidence: number | null;
  readonly fallbackReason?: string;
}

const DEFAULT_MAX_STATE_CHARS = 24_000;

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max", "none"];

function matchesDirectionSelector(candidate: RoutingCandidate, selector: string): boolean {
  const [provider, model, efforts] = selector.split("|");
  return candidate.providerInstanceId === provider && candidate.modelId === model &&
    (efforts === undefined || efforts.split(",").includes(candidate.effortValue ?? "default"));
}

function effortPosition(candidate: RoutingCandidate): number {
  const position = EFFORT_ORDER.indexOf(candidate.effortValue ?? "");
  return position < 0 ? EFFORT_ORDER.length : position;
}

const INTRO = "The options presented represent (provider, model, effort)-tuple candidates for use for this AI turn, anonymized for more objective decision making.";

const PROFILE_INSTRUCTIONS: Readonly<Record<RoutingProfile, string>> = {
  auto: `Evaluate the difficulty of the task presented in the current session state, and then choose an option that best balances enough intelligence to reliably complete the task well with cost and latency.
On long-horizon tasks, the benefit of higher Intelligence compounds across turns. Each sound intermediate result gives the worker a better starting point for the next step, while an early mistake can send later work in the wrong direction. When the worker must sustain accurate execution across many dependent steps, even a small Intelligence Index gain can justify a disproportionately large increase in benchmark cost per task.
Consider both weekly allowances and their reset times by conserving low balances for turns where they provide the biggest advantage. Unknown means no weekly reading is available.`,
  fast: "Evaluate the difficulty of the task presented in the current session state, and then choose the option with the least latency and/or lowest cost that is likely to be able to complete the task well enough. Pay extra attention to which models have a lot of usage left on their weekly quotas.",
  deep: "Evaluate the difficulty of the task presented, and then choose the model best suited to perform the task with the highest quality and reliability, that is still suited to the difficulty of the task (so don't go overboard). For instance, for regular feature work, choose an above average model, instead of a medium one, and for a task that seems even slightly hard or nuanced, go for the big guns. Do not consider price, but do consider intelligently conserving the quota of larger models until they're truly needed.",
};

const GENERAL_RULES = `General model-selection rules:

- For simple or routine requests, favor fast options and apply the selected mode’s price guidance. Examples include basic agentic web research, collecting data and writing basic scripts to parse and analyze it, or finding one particular thing in the codebase.
- Use medium options for everyday feature work where the risk of getting it wrong is not high, the deliverables are clear, and the task doesn't touch on deciding software design and architecture, just local changes.
- Use higher-capability options for hard debugging, code review, project architecture, complex reasoning, implementing a complex feature, or where code quality matters (usually bigger features, with more open ended architectural specifications).

When the session already specifies the protocol and its invariants, judge the difficulty of implementing and testing those decisions. When the worker must decide the protocol, ordering, invariants or recovery semantics, give extra weight to judgment and reliability: a modest capability gain can justify a higher price.

Distinguish who owns the design decision on this turn from how long or technical the prompt looks:
- Orchestration and synthesis turns: when a turn delivers child results, benchmark numbers, failure reports, or progress updates to an active thread, the worker is often acting as an orchestrator that must diagnose causes, spot flawed assumptions, decide whether to pivot, or design the next brief. Treat synthesis and decision turns as high-judgment work (weigh Omniscience and Intelligence strongly), rather than as routine status follow-ups. Use a cheaper option only when the turn is purely mechanical bookkeeping with no diagnosis or decision to make.
- Prescriptive briefs vs. open briefs: a long, detailed prompt does not by itself justify a reserve option. When a brief already names the root cause, the design, the target files or steps, and the verification checks, treat it as bounded execution and prefer a strong ordinary option over a reserve option unless executing it reliably still exceeds what ordinary options can handle. Reserve options belong on open-ended investigations, unguided architecture or design work, hard root-cause diagnosis, and independent code reviews looking for unknown defects.

Benchmark times are rounded to the nearest tenth of a minute.

Interpret the benchmarks as the user's routing heuristics:
- Intelligence Index estimates how reliably the worker can complete the whole task accurately and autonomously. In the user’s experience, the higher the scores, the larger the practical capability gain each additional point tends to represent. A move from 54 to 56 can matter more in practice than a move from 30 to 35. Apply this interpretation even on short tasks. When the worker must carry a decision through many dependent steps, give Intelligence at least as much weight as Omniscience. Examples include designing and implementing a feature end to end, or delivering a researched plan backed by prototypes and feasibility checks. Even a modest Intelligence gain can matter when the worker must diagnose setbacks, test alternatives, and finish the deliverable on its own.
- Omniscience total score estimates how well the worker can decide what to do. Use it for knowledge, common sense, taste, judgment, and software design skill. A worker can recognize a good design and still struggle to carry it through. When a turn requires both design and implementation, weigh both Omniscience and Intelligence.
- Hallucination rate estimates how readily the worker invents an answer when its knowledge runs out. For hard-to-verify claims, including research, give a high rate more weight when Omniscience is low because knowledge gaps may arise more often. Give hallucination rate little weight for a claim only when the worker can run a check, correct a failure, and rerun it against a machine-checkable condition that captures the requirement. Examples include executable TDD or BDD assertions, property-based tests, model checking, compiler type or borrow checks, and proofs checked by Lean. An objective metric also qualifies for the property it measures, such as a code-quality threshold, an exposure range, or a FLIP image-difference tolerance against a reference. Keep weighting hallucination risk for claims outside that check. Reading primary sources helps research but still requires interpretation.

The same pool ID on different options means they draw from the same weekly allowance. When an option lists separate provider and model pools, a turn draws from both. Treat every option marked “Reserve option” as scarce even immediately after reset. First choose the best ordinary option for the requested deliverable. Choose a reserve option only when the best ordinary option presents a substantial risk of failing an important requirement and the reserve option materially reduces that risk, or when only reserve options are available. A broad request to design and deliver a working feature across several independently operating systems is a strong reason to spend the reserve when success depends on both architectural judgment and sustained execution. For a demanding design-and-build task, allow enough Intelligence above the minimum to finish reliably. Conserve the reserve by passing over large increases in benchmark cost for small further gains once that reliability need is met. A higher benchmark rank, faster completion, or high remaining balance alone is insufficient. Unknown means no weekly reading is available. Switching cost estimates the price of loading this session on the candidate model.

Published API prices correlate with, but do not perfectly track, the actual price on subscriptions.`;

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
  const header = `Turn: ${input.turnCount + 1}`;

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
  let currentOption = input.currentSelection ? "unavailable" : "none";
  // Keep IDs tied to the original candidates. Only their presentation order changes.
  const interleaved = Array.from(input.candidates.entries()).sort(
    ([, left], [, right]) => effortPosition(left) - effortPosition(right),
  );
  const directions = input.modelDirections?.filter(direction => direction.whenAvailable.every(selector =>
    input.candidates.some(candidate => matchesDirectionSelector(candidate, selector))
  )) ?? [];
  for (const [index, candidate] of interleaved) {
    const option = `option-${index + 1}`;
    const selection = { providerInstanceId: candidate.providerInstanceId, modelId: candidate.modelId, options: candidate.modelOptions };
    if (workerSelectionsEqual(input.currentSelection ?? null, selection)) currentOption = option;
    const sameModel = selection.providerInstanceId === input.currentSelection?.providerInstanceId &&
      selection.modelId === input.currentSelection.modelId;
    criteria[option] = formatCandidateCriterion(candidate, { sameModel });
    for (const direction of directions) {
      if (direction.applyTo.some(selector => matchesDirectionSelector(candidate, selector))) {
        criteria[option] += ` | User direction: ${direction.text}`;
      }
    }
    byKey.set(option, candidate);
  }

  // Reserve budget for criteria + instructions so total stays well below 16,384 tokens.
  const criteriaChars = Object.entries(criteria).reduce(
    (sum, [k, v]) => sum + k.length + v.length + 8,
    0,
  );
  const deliveryDefault = input.profile !== "fast"
    ? "Routing default for implementation requests: Deliver the working feature end to end unless the user asked for a narrower deliverable.\n"
    : "";
  const maxStateChars = Math.max(1_500, 46_000 - criteriaChars - deliveryDefault.length);
  const boundedState = clipMiddle(input.state, maxStateChars);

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
        state: `${deliveryDefault}Current option: ${currentOption}\n${boundedState}`,
        questions: {
          route: {
            type: "choice",
            instructions: [INTRO, PROFILE_INSTRUCTIONS[input.profile], GENERAL_RULES].join("\n\n"),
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
