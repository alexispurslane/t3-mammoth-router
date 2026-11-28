import type { RoutingCandidate } from "./candidates.ts";
import type { RoutingProfile } from "./mammoth.ts";
import type { ProviderUsageSnapshots, ProviderUsageWindow } from "./t3UsageClient.ts";

export interface ModelReference {
  readonly providerInstanceId: string;
  readonly modelId: string;
}

export interface ModelRule {
  readonly preferred: ModelReference;
  readonly over: ModelReference;
  readonly exception?: { readonly whenUnavailable: ModelReference; readonly allowEfforts: readonly string[] };
}

export interface RoutingPreferences {
  readonly modelRules?: readonly ModelRule[];
  readonly preferModel?: { readonly preferred: ModelReference; readonly over: ModelReference };
  readonly conserveQuotaFor: ReadonlyArray<ModelReference>;
}

const MINUTE_MS = 60_000;
const MAX_SNAPSHOT_AGE_MS = 15 * MINUTE_MS;
const RESERVED_QUOTA_PERCENT = 10;

function matches(model: ModelReference, candidate: ModelReference): boolean {
  return model.providerInstanceId === candidate.providerInstanceId && model.modelId === candidate.modelId;
}

function quotaScope(window: ProviderUsageWindow, candidate: RoutingCandidate): "provider" | "model" | undefined {
  if (candidate.driverKind === "antigravity") {
    const family = candidate.modelId.match(/^(gemini|claude|gpt)-/)?.[1];
    const pool = window.id.match(/^(gemini|claude|gpt|3p)-/)?.[1];
    if (!pool) return "provider";
    const sharedThirdPartyPool = pool === "3p" && (family === "claude" || family === "gpt");
    return pool === family || sharedThirdPartyPool ? "model" : undefined;
  }
  if (candidate.driverKind === "claudeAgent") {
    if (window.id === "five_hour" || window.id === "seven_day") return "provider";
    const scope = window.id.replace(/^seven_day_/, "").replaceAll("_", "-");
    const model = candidate.modelId.replace(/^claude-/, "");
    return window.id.startsWith("seven_day_") && (model === scope || model.startsWith(scope + "-")) ? "model" : undefined;
  }
  if (candidate.driverKind === "opencode" && window.id.startsWith("go_")) {
    return candidate.modelId.startsWith("opencode-go/") ? "model" : undefined;
  }
  if (candidate.driverKind === "cursor") {
    // Cursor Auto can draw on either pool. Avoid excluding it for just one exhausted pool.
    if (/^(auto|default|grok|composer)/.test(candidate.modelId)) return undefined;
    return window.id === "apiPercentUsed" ? "model" : undefined;
  }
  return "provider";
}

/** Apply real quota and saved preferences to the capability-filtered candidates for one turn. */
export function applyRoutingPolicy(input: {
  readonly candidates: ReadonlyArray<RoutingCandidate>;
  readonly snapshots: ProviderUsageSnapshots;
  readonly preferences?: RoutingPreferences;
  readonly profile: RoutingProfile;
  readonly now: number;
}): ReadonlyArray<RoutingCandidate> {
  const poolAliases = new Map<string, string>();
  const available = input.candidates.flatMap(candidate => {
    const snapshot = input.snapshots.get(candidate.providerInstanceId);
    if (!snapshot || input.now - snapshot.checkedAt > MAX_SNAPSHOT_AGE_MS) return [candidate];
    const weeklyQuota: NonNullable<RoutingCandidate["weeklyQuota"]> = {};
    for (const window of snapshot.windows) {
      if (window.resetsAt !== null && window.resetsAt <= input.now) continue;
      const scope = quotaScope(window, candidate);
      if (!scope) continue;
      if (window.usedPercent === 100) return [];
      const remainingPercent = 100 - window.usedPercent;
      if (window.weekly && remainingPercent < (weeklyQuota[scope]?.remainingPercent ?? Infinity)) {
        const poolKey = JSON.stringify([candidate.driverKind, snapshot.credentialFingerprint ?? candidate.providerInstanceId, window.id]);
        const pool = poolAliases.get(poolKey) ?? `pool-${poolAliases.size + 1}`;
        poolAliases.set(poolKey, pool);
        weeklyQuota[scope] = {
          pool,
          remainingPercent,
          resetsInMinutes: window.resetsAt === null ? null : Math.ceil((window.resetsAt - input.now) / MINUTE_MS),
        };
      }
    }
    return [{ ...candidate, weeklyQuota }];
  });

  const rules: ModelRule[] = [...(input.preferences?.modelRules ?? [])];
  if (input.preferences?.preferModel) rules.push(input.preferences.preferModel);
  const isAvailable = (model: ModelReference) => available.some(candidate => matches(model, candidate));
  const activeRules = rules.filter(rule => isAvailable(rule.preferred));
  const preferred = available.filter(candidate => activeRules.every(rule => {
    if (!matches(rule.over, candidate)) return true;
    const exception = rule.exception;
    return exception !== undefined && !isAvailable(exception.whenUnavailable) &&
      exception.allowEfforts.includes(candidate.effortValue ?? "");
  }));

  if (input.profile === "deep" || !input.preferences?.conserveQuotaFor.length) return preferred;
  const reservedModels = input.preferences.conserveQuotaFor;
  const conserved = preferred.filter(candidate => {
    if (!reservedModels.some(model => matches(model, candidate))) return true;
    const allowances = Object.values(candidate.weeklyQuota ?? {});
    return allowances.length > 0 && allowances.every(quota => quota.remainingPercent > RESERVED_QUOTA_PERCENT);
  });
  return conserved.length ? conserved : preferred;
}
