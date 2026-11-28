import omniscience from "./data/aa-omniscience-v1.1.json";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ArtificialAnalysisTier } from "./config.ts";

export interface ModelsDevCostTier {
  readonly input: number;
  readonly output: number;
  readonly cache_read?: number;
  readonly cache_write?: number;
  readonly tier?: {
    readonly type?: string;
    readonly size?: number;
  };
}

export interface ModelsDevCost {
  readonly input: number;
  readonly output: number;
  readonly cache_read?: number;
  readonly cache_write?: number;
  readonly tiers?: ReadonlyArray<ModelsDevCostTier>;
  readonly context_over_200k?: {
    readonly input: number;
    readonly output: number;
  };
}

export interface ModelsDevModel {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly family?: string;
  readonly canonical_model_id?: string;
  readonly attachment?: boolean;
  readonly reasoning?: boolean;
  readonly tool_call?: boolean;
  readonly structured_output?: boolean;
  readonly modalities?: {
    readonly input?: ReadonlyArray<string>;
    readonly output?: ReadonlyArray<string>;
  };
  readonly limit?: {
    readonly context?: number;
    readonly input?: number;
    readonly output?: number;
  };
  readonly cost?: ModelsDevCost;
}

export interface ModelsDevProviderEntry {
  readonly models?: Record<string, ModelsDevModel>;
}

export type ModelsDevCatalog = Record<string, ModelsDevProviderEntry>;

export interface ArtificialAnalysisEntry {
  readonly id: string;
  readonly name: string;
  readonly slug: string;
  readonly release_date?: string | null;
  readonly evaluations?: {
    readonly artificial_analysis_intelligence_index?: number | null;
    readonly artificial_analysis_coding_index?: number | null;
    readonly artificial_analysis_agentic_index?: number | null;
    readonly artificial_analysis_engineering_index?: number | null;
    readonly aa_omniscience_accuracy?: number | null;
    readonly artificial_analysis_omniscience_accuracy?: number | null;
  } | null;
  readonly artificial_analysis_intelligence_index_cost?: {
    readonly total_cost?: number | null;
    readonly cost_per_task?: {
      readonly total_cost?: number | null;
    } | null;
  } | null;
  readonly performance?: {
    readonly median_output_tokens_per_second?: number | null;
    readonly median_time_to_first_token_seconds?: number | null;
    readonly median_time_to_first_answer_token_seconds?: number | null;
    readonly median_end_to_end_response_time_seconds?: number | null;
  } | null;
  readonly performance_v3?: {
    readonly mean_output_tokens_per_second?: number | null;
    readonly time_per_task_seconds?: number | null;
  } | null;
}

export interface BenchmarkRatings {
  readonly intelligenceIndex: number | null;
  readonly codingIndex: number | null;
  readonly engineeringIndex: number | null;
  readonly omniscienceAccuracy: number | null;
  readonly costPerTaskUsd: number | null;
  readonly timePerTaskSeconds: number | null;
  readonly medianEndToEndSeconds: number | null;
  readonly medianOutputTokensPerSecond: number | null;
}

export interface LoadedCatalogs {
  readonly modelsDev: ModelsDevCatalog;
  readonly artificialAnalysis: ReadonlyArray<ArtificialAnalysisEntry>;
}

export interface CatalogStoreOptions {
  readonly cacheDir: string;
  readonly modelsDevUrl: string;
  readonly artificialAnalysisBaseUrl: string;
  readonly artificialAnalysisApiKey: string | undefined;
  readonly artificialAnalysisTier: ArtificialAnalysisTier;
  readonly ttlMs: number;
  readonly fetchFn?: typeof fetch;
  readonly nowFn?: () => number;
}

interface DiskCacheEnvelope<T> {
  readonly fetchedAt: number;
  readonly data: T;
}

const DRIVER_TO_MODELS_DEV_PROVIDER: Readonly<Record<string, string>> = {
  codex: "openai",
  claudeAgent: "anthropic",
  antigravity: "google",
  grok: "xai",
  opencode: "opencode",
  cursor: "cursor",
  pi: "pi",
};

/**
 * Look up a T3 Code `(driverKind, modelId)` pair inside the models.dev catalog.
 * Prefers explicit `prefix/slug` lookup, then first-party driver mapping, then
 * canonical_model_id or exact-id scan.
 */
export function findModelsDevModel(
  catalog: ModelsDevCatalog,
  query: { readonly driverKind: string; readonly modelId: string },
): ModelsDevModel | undefined {
  const slashIdx = query.modelId.indexOf("/");
  if (slashIdx > 0) {
    const prefix = query.modelId.slice(0, slashIdx);
    const slug = query.modelId.slice(slashIdx + 1);
    const prefixedHit = catalog[prefix]?.models?.[slug];
    if (prefixedHit) return prefixedHit;
  }

  const mappedProvider = DRIVER_TO_MODELS_DEV_PROVIDER[query.driverKind];
  if (mappedProvider) {
    const directHit = catalog[mappedProvider]?.models?.[query.modelId];
    if (directHit) return directHit;
  }

  const bareSlug = slashIdx > 0 ? query.modelId.slice(slashIdx + 1) : query.modelId;
  const bareLower = bareSlug.toLowerCase();
  for (const provider of Object.values(catalog)) {
    const models = provider.models;
    if (!models) continue;
    const byId = models[bareSlug];
    if (byId) return byId;
    for (const model of Object.values(models)) {
      if (model.canonical_model_id?.toLowerCase().endsWith(`/${bareLower}`)) {
        return model;
      }
    }
  }
  return undefined;
}

function normalizeAaSlug(raw: string): string {
  const withoutPrefix = raw.includes("/") ? raw.slice(raw.lastIndexOf("/") + 1) : raw;
  return withoutPrefix.toLowerCase().replaceAll(".", "-").replaceAll("_", "-");
}

const factualScores = new Map(Object.entries(omniscience.scores));

/** Only use an observation for the same release and effort. Scores are fractions except net score. */
export function findOmniscience(modelId: string, effort: string | null) {
  return factualScores.get(`${normalizeAaSlug(modelId)}|${effort ?? "default"}`);
}

function effortNameHintMatches(entryName: string, effortValue: string): boolean {
  const lower = entryName.toLowerCase();
  const effort = effortValue.toLowerCase();
  if (effort === "none") return lower.includes("non-reasoning");
  if (effort === "max" || effort === "xhigh" || effort === "high" || effort === "medium" || effort === "low") {
    return (
      lower.includes(`(${effort})`) ||
      lower.includes(`(${effort},`) ||
      lower.includes(` ${effort})`)
    );
  }
  return false;
}

function effortSlugSuffixes(effortValue: string): ReadonlyArray<string> {
  const effort = effortValue.toLowerCase();
  if (effort === "none") return ["-non-reasoning", "-none"];
  if (effort === "low" || effort === "medium" || effort === "high" || effort === "xhigh" || effort === "max") {
    return [`-${effort}`];
  }
  return [];
}

/**
 * Match a `(modelId, canonicalModelId, effortValue)` entry against Artificial Analysis
 * model rows, returning whether the effort variant matched exactly or fell back.
 */
export function findArtificialAnalysisEntry(
  entries: ReadonlyArray<ArtificialAnalysisEntry>,
  query: {
    readonly modelId: string;
    readonly canonicalModelId?: string | undefined;
    readonly effortValue?: string | undefined;
  },
): { readonly entry: ArtificialAnalysisEntry; readonly matchedEffort: "exact" | "fallback" } | undefined {
  const bySlug = new Map<string, ArtificialAnalysisEntry>();
  for (const entry of entries) {
    bySlug.set(entry.slug.toLowerCase(), entry);
  }

  const baseSlugs: string[] = [];
  if (query.canonicalModelId) {
    baseSlugs.push(normalizeAaSlug(query.canonicalModelId));
  }
  const primarySlug = normalizeAaSlug(query.modelId);
  if (!baseSlugs.includes(primarySlug)) {
    baseSlugs.push(primarySlug);
  }

  const effort = query.effortValue?.toLowerCase();

  if (effort) {
    for (const base of baseSlugs) {
      for (const suffix of effortSlugSuffixes(effort)) {
        const hit = bySlug.get(`${base}${suffix}`);
        if (hit) return { entry: hit, matchedEffort: "exact" };
      }
      const baseHit = bySlug.get(base);
      if (baseHit && effortNameHintMatches(baseHit.name, effort)) {
        return { entry: baseHit, matchedEffort: "exact" };
      }
    }
  }

  // Fallback: prefer scored base slug, or any scored variant sharing the base slug.
  for (const base of baseSlugs) {
    const baseHit = bySlug.get(base);
    if (baseHit && hasAnyScore(baseHit)) {
      return { entry: baseHit, matchedEffort: effort ? "fallback" : "exact" };
    }
  }
  for (const base of baseSlugs) {
    const scoredVariant = entries.find(
      (entry) => entry.slug.toLowerCase().startsWith(`${base}-`) && hasAnyScore(entry),
    );
    if (scoredVariant) {
      return { entry: scoredVariant, matchedEffort: "fallback" };
    }
  }
  for (const base of baseSlugs) {
    const baseHit = bySlug.get(base);
    if (baseHit) {
      return { entry: baseHit, matchedEffort: effort ? "fallback" : "exact" };
    }
  }
  return undefined;
}

function hasAnyScore(entry: ArtificialAnalysisEntry): boolean {
  const ev = entry.evaluations;
  return (
    ev?.artificial_analysis_intelligence_index != null ||
    ev?.artificial_analysis_engineering_index != null ||
    ev?.artificial_analysis_coding_index != null
  );
}

/** Extract normalized benchmark ratings from one Artificial Analysis row. */
export function extractBenchmarkRatings(entry: ArtificialAnalysisEntry): BenchmarkRatings {
  const ev = entry.evaluations;
  return {
    intelligenceIndex: ev?.artificial_analysis_intelligence_index ?? null,
    codingIndex: ev?.artificial_analysis_coding_index ?? null,
    engineeringIndex: ev?.artificial_analysis_engineering_index ?? null,
    omniscienceAccuracy:
      ev?.aa_omniscience_accuracy ?? ev?.artificial_analysis_omniscience_accuracy ?? null,
    costPerTaskUsd: entry.artificial_analysis_intelligence_index_cost?.cost_per_task?.total_cost ?? null,
    timePerTaskSeconds: entry.performance_v3?.time_per_task_seconds ?? null,
    medianEndToEndSeconds: entry.performance?.median_end_to_end_response_time_seconds ?? null,
    medianOutputTokensPerSecond: entry.performance?.median_output_tokens_per_second ?? null,
  };
}

async function readDiskCache<T>(path: string): Promise<DiskCacheEnvelope<T> | undefined> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as DiskCacheEnvelope<T>;
    if (typeof parsed.fetchedAt === "number" && parsed.data !== undefined) {
      return parsed;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

async function writeDiskCache<T>(path: string, cacheDir: string, data: T, now: number): Promise<void> {
  await mkdir(cacheDir, { recursive: true });
  const tmpPath = `${path}.${process.pid}.${now}.tmp`;
  await writeFile(tmpPath, JSON.stringify({ fetchedAt: now, data }), "utf8");
  await rename(tmpPath, path);
}

interface AaPageResponse {
  readonly pagination?: {
    readonly has_more?: boolean;
  };
  readonly data?: ReadonlyArray<ArtificialAnalysisEntry>;
}

/**
 * Owns disk-cached fetching of models.dev and Artificial Analysis v2 catalogs.
 * Fresh caches return with zero network I/O; stale caches trigger refresh and
 * degrade gracefully on network errors.
 */
export class CatalogStore {
  private readonly options: CatalogStoreOptions;
  private readonly fetchFn: typeof fetch;
  private readonly nowFn: () => number;
  private inMemory: LoadedCatalogs | undefined;

  constructor(options: CatalogStoreOptions) {
    this.options = options;
    this.fetchFn = options.fetchFn ?? fetch;
    this.nowFn = options.nowFn ?? Date.now;
  }

  async load(): Promise<LoadedCatalogs> {
    const [modelsDev, artificialAnalysis] = await Promise.all([
      this.loadModelsDev(),
      this.loadArtificialAnalysis(),
    ]);
    this.inMemory = { modelsDev, artificialAnalysis };
    return this.inMemory;
  }

  private async loadModelsDev(): Promise<ModelsDevCatalog> {
    const cachePath = join(this.options.cacheDir, "models-dev.json");
    const cached = await readDiskCache<ModelsDevCatalog>(cachePath);
    const now = this.nowFn();
    if (cached && now - cached.fetchedAt < this.options.ttlMs) {
      return cached.data;
    }
    try {
      const response = await this.fetchFn(this.options.modelsDevUrl, {
        headers: { "User-Agent": "t3-mammoth-router/0.1" },
      });
      if (!response.ok) {
        throw new Error(`models.dev HTTP ${response.status}`);
      }
      const data = (await response.json()) as ModelsDevCatalog;
      await writeDiskCache(cachePath, this.options.cacheDir, data, now);
      return data;
    } catch (error) {
      console.error(`[catalog] models.dev fetch failed: ${String(error)}`);
      return cached?.data ?? {};
    }
  }

  private async loadArtificialAnalysis(): Promise<ReadonlyArray<ArtificialAnalysisEntry>> {
    const cachePath = join(this.options.cacheDir, "artificial-analysis.json");
    const cached = await readDiskCache<ReadonlyArray<ArtificialAnalysisEntry>>(cachePath);
    const now = this.nowFn();
    if (cached && now - cached.fetchedAt < this.options.ttlMs) {
      return cached.data;
    }
    if (!this.options.artificialAnalysisApiKey) {
      return cached?.data ?? [];
    }

    const endpointPath =
      this.options.artificialAnalysisTier === "pro"
        ? "/language/models"
        : "/language/models/free";
    const base = this.options.artificialAnalysisBaseUrl.replace(/\/$/, "");

    try {
      const rows: ArtificialAnalysisEntry[] = [];
      for (let page = 1; page <= 20; page += 1) {
        const url = `${base}${endpointPath}?page=${page}&page_size=200`;
        const response = await this.fetchFn(url, {
          headers: {
            "x-api-key": this.options.artificialAnalysisApiKey,
            "User-Agent": "t3-mammoth-router/0.1",
          },
        });
        if (!response.ok) {
          throw new Error(`Artificial Analysis HTTP ${response.status} on page ${page}`);
        }
        const payload = (await response.json()) as AaPageResponse;
        if (payload.data) {
          rows.push(...payload.data);
        }
        if (!payload.pagination?.has_more) {
          break;
        }
      }
      await writeDiskCache(cachePath, this.options.cacheDir, rows, now);
      return rows;
    } catch (error) {
      console.error(`[catalog] Artificial Analysis fetch failed: ${String(error)}`);
      return cached?.data ?? [];
    }
  }
}
