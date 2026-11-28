import {
  extractBenchmarkRatings,
  findArtificialAnalysisEntry,
  findModelsDevModel,
  findOmniscience,
  type BenchmarkRatings,
  type LoadedCatalogs,
  type ModelsDevCost,
} from "./catalog.ts";

export type InputModality = "text" | "image" | "pdf" | "audio" | "video";

export interface CapabilityModelOption {
  readonly id: string;
  readonly values: ReadonlyArray<string | boolean | number>;
  readonly default?: string | boolean | number;
}

export interface CapabilityModel {
  readonly id: string;
  readonly label?: string;
  readonly options?: ReadonlyArray<CapabilityModelOption>;
  readonly favorite?: boolean;
}

export interface CapabilityProvider {
  readonly providerInstanceId: string;
  readonly driverKind: string;
  readonly displayName: string | null;
  readonly models: ReadonlyArray<CapabilityModel>;
  readonly canRunCrossProviderChildTask: boolean;
  readonly constraints?: ReadonlyArray<string>;
}

export interface OrchestratorCapabilities {
  readonly providers: ReadonlyArray<CapabilityProvider>;
  readonly runtimeMode?: string;
  readonly interactionMode?: string;
}

export interface SessionRoutingInput {
  readonly turnCount: number;
  readonly requiredModalities: ReadonlySet<InputModality>;
  readonly estimatedSessionInputTokens: number;
  readonly estimatedSessionOutputTokens: number;
  readonly outputHeadroomTokens?: number;
}

export interface SessionCostEstimate {
  readonly uncachedInputCostUsd: number | null;
  readonly sessionOutputCostUsd: number | null;
}

export interface RoutingCandidate {
  readonly key: string;
  readonly providerInstanceId: string;
  readonly driverKind: string;
  readonly providerDisplayName: string;
  readonly modelId: string;
  readonly modelName: string;
  readonly description: string | null;
  readonly contextLengthTokens: number | null;
  readonly effortOptionId: string | null;
  readonly effortValue: string | null;
  readonly modelOptions: Readonly<Record<string, string>>;
  readonly ratings: BenchmarkRatings | null;
  readonly ratingsEffortMatch: "exact" | "fallback" | "none";
  readonly sessionCosts: SessionCostEstimate;
  readonly omniscience?: ReturnType<typeof findOmniscience>;
  readonly weeklyQuota?: Partial<Record<"provider" | "model", {
    readonly pool: string;
    readonly remainingPercent: number;
    readonly resetsInMinutes: number | null;
  }>>;
}

export interface CandidateBuildResult {
  readonly candidates: ReadonlyArray<RoutingCandidate>;
  readonly relaxedFilter: boolean;
}

const EFFORT_OPTION_IDS: ReadonlySet<string> = new Set([
  "reasoningEffort",
  "effort",
  "thought_level",
  "variant",
]);

const DEFAULT_OUTPUT_HEADROOM_TOKENS = 8_192;

/**
 * Compute estimated uncached input cost and output cost (USD) for the given
 * token totals, honoring models.dev context-length pricing tiers when present.
 */
export function estimateSessionCosts(
  cost: ModelsDevCost | undefined,
  estimatedInputTokens: number,
  estimatedOutputTokens: number,
): SessionCostEstimate {
  if (!cost) {
    return { uncachedInputCostUsd: null, sessionOutputCostUsd: null };
  }

  let inputRate = cost.input;
  let outputRate = cost.output;

  if (cost.tiers && cost.tiers.length > 0) {
    let bestThreshold = -1;
    for (const tier of cost.tiers) {
      const size = tier.tier?.size;
      if (
        (tier.tier?.type === undefined || tier.tier.type === "context") &&
        typeof size === "number" &&
        estimatedInputTokens > size &&
        size > bestThreshold
      ) {
        bestThreshold = size;
        inputRate = tier.input;
        outputRate = tier.output;
      }
    }
  } else if (cost.context_over_200k && estimatedInputTokens > 200_000) {
    inputRate = cost.context_over_200k.input;
    outputRate = cost.context_over_200k.output;
  }

  return {
    uncachedInputCostUsd: (Math.max(0, estimatedInputTokens) / 1_000_000) * inputRate,
    sessionOutputCostUsd: (Math.max(0, estimatedOutputTokens) / 1_000_000) * outputRate,
  };
}

function findEffortOption(model: CapabilityModel): CapabilityModelOption | undefined {
  return model.options?.find((opt) => EFFORT_OPTION_IDS.has(opt.id));
}

function expandEffortValues(option: CapabilityModelOption | undefined): ReadonlyArray<string | null> {
  if (!option) return [null];
  const strings = option.values.filter((v): v is string => typeof v === "string");
  if (strings.length === 0) return [null];
  const concrete = strings.filter((v) => v !== "t3:default");
  return (concrete.length > 0 ? concrete : strings).filter(value => !/^ultra/i.test(value));
}

function requiredModalitiesForTurn(session: SessionRoutingInput): ReadonlySet<InputModality> {
  const required = new Set<InputModality>(session.requiredModalities);
  required.add("text");
  if (session.turnCount === 0) {
    // New sessions require image understanding alongside tool use by default.
    required.add("image");
  }
  return required;
}

/**
 * Build the filtered, effort-expanded routing candidate list from T3 Code
 * favorites, models.dev capability/cost metadata, and Artificial Analysis rows.
 */
export function buildRoutingCandidates(input: {
  readonly capabilities: OrchestratorCapabilities;
  readonly catalogs: LoadedCatalogs;
  readonly session: SessionRoutingInput;
}): CandidateBuildResult {
  const { capabilities, catalogs, session } = input;
  const headroom = session.outputHeadroomTokens ?? DEFAULT_OUTPUT_HEADROOM_TOKENS;
  const neededTokens = Math.max(0, session.estimatedSessionInputTokens) + headroom;
  const requiredModalities = requiredModalitiesForTurn(session);

  const strictMatches: RoutingCandidate[] = [];
  const contextOnlyMatches: RoutingCandidate[] = [];
  const allFavorites: RoutingCandidate[] = [];

  for (const provider of capabilities.providers) {
    if (!provider.canRunCrossProviderChildTask) continue;
    const providerDisplayName = provider.displayName ?? provider.providerInstanceId;

    for (const model of provider.models) {
      if (model.favorite !== true) continue;

      const md = findModelsDevModel(catalogs.modelsDev, {
        driverKind: provider.driverKind,
        modelId: model.id,
      });

      const contextLimit = md?.limit?.context ?? null;
      const inputLimit = md?.limit?.input ?? contextLimit;
      const fitsContext = inputLimit === null || inputLimit >= neededTokens;

      const supportsTools = md?.tool_call !== false;
      const inputModalities = new Set((md?.modalities?.input ?? []).map((m) => m.toLowerCase()));
      const supportsModalities =
        md?.modalities?.input === undefined ||
        [...requiredModalities].every((mod) => inputModalities.has(mod));

      const sessionCosts = estimateSessionCosts(
        md?.cost,
        session.estimatedSessionInputTokens,
        session.estimatedSessionOutputTokens,
      );

      const effortOpt = findEffortOption(model);
      const effortValues = expandEffortValues(effortOpt);

      for (const effortValue of effortValues) {
        const effortOptionId = effortValue !== null && effortOpt ? effortOpt.id : null;
        const modelOptions: Record<string, string> =
          effortOptionId !== null && effortValue !== null ? { [effortOptionId]: effortValue } : {};
        const key =
          effortOptionId !== null && effortValue !== null
            ? `${provider.providerInstanceId}|${model.id}|${effortOptionId}=${effortValue}`
            : `${provider.providerInstanceId}|${model.id}|default`;

        const aaMatch = findArtificialAnalysisEntry(catalogs.artificialAnalysis, {
          modelId: model.id,
          canonicalModelId: md?.canonical_model_id,
          effortValue: effortValue ?? undefined,
        });

        const candidate: RoutingCandidate = {
          key,
          providerInstanceId: provider.providerInstanceId,
          driverKind: provider.driverKind,
          providerDisplayName,
          modelId: model.id,
          modelName: model.label ?? md?.name ?? model.id,
          description: md?.description ?? null,
          contextLengthTokens: contextLimit,
          effortOptionId,
          effortValue,
          modelOptions,
          omniscience: findOmniscience(md?.canonical_model_id ?? model.id, effortValue) ?? findOmniscience(model.id, effortValue),
          ratings: aaMatch ? extractBenchmarkRatings(aaMatch.entry) : null,
          ratingsEffortMatch: aaMatch ? aaMatch.matchedEffort : "none",
          sessionCosts,
        };

        allFavorites.push(candidate);
        if (fitsContext) {
          contextOnlyMatches.push(candidate);
          if (supportsTools && supportsModalities) {
            strictMatches.push(candidate);
          }
        }
      }
    }
  }

  if (strictMatches.length > 0) {
    return { candidates: strictMatches, relaxedFilter: false };
  }
  if (contextOnlyMatches.length > 0) {
    return { candidates: contextOnlyMatches, relaxedFilter: true };
  }
  return { candidates: allFavorites, relaxedFilter: true };
}

function fmtUsd(value: number, decimals: number): string {
  return `$${value.toFixed(decimals)}`;
}

/**
 * Format one routing candidate into the compact criterion description sent to
 * Mammoth-1: effort, weekly allowances, context length, Artificial Analysis metrics,
 * and estimated session uncached read and output costs.
 */
export function formatCandidateCriterion(candidate: RoutingCandidate, { sameModel = false }: { sameModel?: boolean } = {}): string {
  const parts: string[] = [];

  if (candidate.contextLengthTokens !== null) {
    parts.push(`Context: ${candidate.contextLengthTokens.toLocaleString("en-US")} tokens`);
  }

  const r = candidate.ratings;
  if (r) {
    const metrics: string[] = [];
    if (r.intelligenceIndex !== null) {
      metrics.push(`Intelligence Index: ${r.intelligenceIndex.toFixed(1)}`);
    }
    if (r.codingIndex !== null) {
      metrics.push(`Coding Agent Index: ${r.codingIndex.toFixed(1)}`);
    }
    if (!candidate.omniscience && candidate.ratingsEffortMatch === "exact" && r.omniscienceAccuracy !== null) {
      metrics.push(`AA-Omniscience v1.1 Accuracy: ${r.omniscienceAccuracy.toFixed(1)}`);
    }
    if (r.costPerTaskUsd !== null) {
      metrics.push(`Cost/task: ${fmtUsd(r.costPerTaskUsd, 2)}`);
    }
    const seconds = r.timePerTaskSeconds ?? r.medianEndToEndSeconds;
    if (seconds !== null && Number.isFinite(seconds) && seconds >= 0) {
      const duration = seconds < 60 ? "under one minute" : `${Math.round(seconds / 60)} min`;
      metrics.push(`Benchmark time: ${duration}`);
    }
    if (metrics.length > 0) {
      const approxTag = candidate.ratingsEffortMatch === "fallback" ? " (approx variant)" : "";
      parts.push(`AA${approxTag}: ${metrics.join("; ")}`);
    }
  }

  if (candidate.omniscience) {
    const { accuracy, netScore, hallucinationRate } = candidate.omniscience;
    parts.push(
      `AA-Omniscience v1.1: ${(100 * accuracy).toFixed(1)}% correct; net score ${netScore.toFixed(1)}; ` +
      `hallucination rate among non-correct responses ${(100 * hallucinationRate).toFixed(1)}%`,
    );
  }

  for (const scope of ["provider", "model"] as const) {
    const quota = candidate.weeklyQuota?.[scope];
    const reset = quota?.resetsInMinutes == null ? "" : `, resets in ${quota.resetsInMinutes} min`;
    const balance = quota ? `${Math.round(quota.remainingPercent * 10) / 10}% remaining${reset} (${quota.pool})` : "unknown";
    parts.push(`Weekly ${scope} quota: ${balance}`);
  }

  const costParts: string[] = [];
  const switchingCost = sameModel ? 0 : candidate.sessionCosts.uncachedInputCostUsd;
  if (switchingCost !== null) {
    costParts.push(
      `Switching cost: ${fmtUsd(switchingCost, 4)}`,
    );
  }
  if (candidate.sessionCosts.sessionOutputCostUsd !== null) {
    costParts.push(
      `Session output cost: ${fmtUsd(candidate.sessionCosts.sessionOutputCostUsd, 4)}`,
    );
  }
  if (costParts.length > 0) {
    parts.push(costParts.join(", "));
  }

  return parts.join(" | ");
}
