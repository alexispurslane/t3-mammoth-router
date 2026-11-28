import type { RoutingCandidate } from "./candidates.ts";
import type { RoutingProfile } from "./mammoth.ts";
import type { ProviderUsageSnapshots, ProviderUsageWindow } from "./t3UsageClient.ts";

export interface ModelReference {
  readonly providerInstanceId: string;
  readonly modelId: string;
}

export interface RoutingPreferences {
  readonly preferModel?: { readonly preferred: ModelReference; readonly over: ModelReference };
  readonly conserveQuotaFor: ReadonlyArray<ModelReference>;
}

const MINUTE_MS = 60_000;
const MAX_SNAPSHOT_AGE_MS = 15 * MINUTE_MS;
const RESERVED_QUOTA_PERCENT = 10;

function matches(model: ModelReference, candidate: ModelReference): boolean {
  return model.providerInstanceId === candidate.providerInstanceId && model.modelId === candidate.modelId;
}

function appliesToModel(window: ProviderUsageWindow, candidate: RoutingCandidate): boolean {
  if (candidate.driverKind === "antigravity") {
    const family = candidate.modelId.match(/^(gemini|claude|gpt)-/)?.[1];
    const pool = window.id.match(/^(gemini|claude|gpt|3p)-/)?.[1];
    return !pool || pool === family || (pool === "3p" && (family === "claude" || family === "gpt"));
  }
  if (candidate.driverKind === "claudeAgent") {
    if (window.id === "five_hour" || window.id === "seven_day") return true;
    const family = candidate.modelId.match(/^claude-(opus|sonnet|haiku|fable)(?:-|$)/)?.[1];
    return Boolean(family && window.id.startsWith("seven_day_") && window.id.split("_").includes(family));
  }
  if (candidate.driverKind === "opencode" && window.id.startsWith("go_")) {
    return candidate.modelId.startsWith("opencode-go/");
  }
  if (candidate.driverKind === "cursor") {
    // Cursor Auto can draw on either pool. Avoid excluding it for just one exhausted pool.
    if (/^(auto|default|grok|composer)/.test(candidate.modelId)) return false;
    return window.id === "apiPercentUsed";
  }
  return true;
}

function tightestWindow(
  candidate: RoutingCandidate,
  snapshots: ProviderUsageSnapshots,
  now: number,
): ProviderUsageWindow | undefined {
  const snapshot = snapshots.get(candidate.providerInstanceId);
  if (!snapshot || now - snapshot.checkedAt > MAX_SNAPSHOT_AGE_MS) return undefined;
  return snapshot.windows
    .filter(window => (window.resetsAt === null || window.resetsAt > now) && appliesToModel(window, candidate))
    .toSorted((left, right) =>
      right.usedPercent - left.usedPercent ||
      (right.resetsAt ?? 0) - (left.resetsAt ?? 0),
    )[0];
}

/** Apply real quota and saved preferences to the capability-filtered candidates for one turn. */
export function applyRoutingPolicy(input: {
  readonly candidates: ReadonlyArray<RoutingCandidate>;
  readonly snapshots: ProviderUsageSnapshots;
  readonly preferences?: RoutingPreferences;
  readonly profile: RoutingProfile;
  readonly now: number;
}): ReadonlyArray<RoutingCandidate> {
  const available = input.candidates.flatMap(candidate => {
    const window = tightestWindow(candidate, input.snapshots, input.now);
    if (!window) return [candidate];
    if (window.usedPercent === 100) return [];
    return [{
      ...candidate,
      subscriptionQuota: {
        remainingPercent: 100 - window.usedPercent,
        resetsInMinutes: window.resetsAt === null ? null : Math.ceil((window.resetsAt - input.now) / MINUTE_MS),
      },
    }];
  });

  const preference = input.preferences?.preferModel;
  const preferred = preference && available.some(candidate => matches(preference.preferred, candidate))
    ? available.filter(candidate => !matches(preference.over, candidate))
    : available;

  if (input.profile === "deep" || !input.preferences?.conserveQuotaFor.length) return preferred;
  const conserved = preferred.filter(candidate =>
    !input.preferences?.conserveQuotaFor.some(model => matches(model, candidate)) ||
    (candidate.subscriptionQuota?.remainingPercent ?? 0) > RESERVED_QUOTA_PERCENT,
  );
  return conserved.length ? conserved : preferred;
}
