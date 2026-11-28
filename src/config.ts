import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelRule, ModelReference, RoutingPreferences } from "./routingPolicy.ts";

export interface ModelDirection {
  readonly whenAvailable: readonly string[];
  readonly applyTo: readonly string[];
  readonly text: string;
}

export type ArtificialAnalysisTier = "free" | "pro";

/** Resolved runtime configuration for t3-mammoth-router. */
export interface RouterConfig {
  readonly neuralwattApiKey: string | undefined;
  readonly neuralwattEndpoint: string;
  readonly neuralwattModel: string;
  readonly artificialAnalysisApiKey: string | undefined;
  readonly artificialAnalysisBaseUrl: string;
  readonly artificialAnalysisTier: ArtificialAnalysisTier;
  readonly modelsDevUrl: string;
  readonly cacheDir: string;
  readonly stateDir: string;
  readonly catalogTtlMs: number;
  readonly pollIntervalMs: number;
  readonly t3McpEndpoint: string | undefined;
  readonly t3McpAuthorization: string | undefined;
  readonly t3UsageServerOrigin: string | undefined;
  readonly t3UsageToken: string | undefined;
  readonly modelDirections: readonly ModelDirection[];
  readonly routingPreferences: RoutingPreferences;
}

export interface LoadConfigOptions {
  readonly env?: Record<string, string | undefined>;
  readonly configPath?: string;
  readonly homeDir?: string;
}

interface RawConfigFile {
  neuralwattApiKey?: string;
  neuralwattApiKeyFile?: string;
  neuralwattEndpoint?: string;
  neuralwattModel?: string;
  artificialAnalysisApiKey?: string;
  artificialAnalysisApiKeyFile?: string;
  artificialAnalysisBaseUrl?: string;
  artificialAnalysisTier?: string;
  modelsDevUrl?: string;
  cacheDir?: string;
  stateDir?: string;
  catalogTtlMs?: number;
  pollIntervalMs?: number;
  t3UsageServerOrigin?: string;
  t3UsageTokenFile?: string;
  modelDirections?: unknown;
  routingPreferences?: unknown;
}

const DEFAULT_NEURALWATT_ENDPOINT = "https://api.neuralwatt.com/v1/systemone";
const DEFAULT_NEURALWATT_MODEL = "mammoth-1";
const DEFAULT_AA_BASE_URL = "https://artificialanalysis.ai/api/v2";
const DEFAULT_MODELS_DEV_URL = "https://models.dev/api.json";
const DEFAULT_CATALOG_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_POLL_INTERVAL_MS = 500;

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

async function readSecretFile(path: string | undefined): Promise<string | undefined> {
  const cleanPath = nonEmpty(path);
  if (!cleanPath) return undefined;
  try {
    return nonEmpty(await readFile(cleanPath, "utf8"));
  } catch {
    return undefined;
  }
}

async function readJsonConfig(path: string): Promise<RawConfigFile> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as RawConfigFile) : {};
  } catch {
    return {};
  }
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseTier(raw: string | undefined): ArtificialAnalysisTier {
  return raw?.trim().toLowerCase() === "pro" ? "pro" : "free";
}

function readModelReference(value: unknown): ModelReference | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const ref = value as Partial<Record<keyof ModelReference, unknown>>;
  if (typeof ref.providerInstanceId !== "string" || typeof ref.modelId !== "string") return undefined;
  const providerInstanceId = nonEmpty(ref.providerInstanceId);
  const modelId = nonEmpty(ref.modelId);
  return providerInstanceId && modelId ? { providerInstanceId, modelId } : undefined;
}

function readModelRule(value: unknown): ModelRule | undefined {
  if (!value || typeof value !== "object") return undefined;
  const rule = value as { preferred?: unknown; over?: unknown; exception?: { whenUnavailable?: unknown; allowEfforts?: unknown } };
  const preferred = readModelReference(rule.preferred);
  const over = readModelReference(rule.over);
  if (!preferred || !over || (preferred.providerInstanceId === over.providerInstanceId && preferred.modelId === over.modelId)) return undefined;
  if (rule.exception === undefined) return { preferred, over };
  const whenUnavailable = readModelReference(rule.exception?.whenUnavailable);
  const allowEfforts = rule.exception?.allowEfforts;
  if (!whenUnavailable || !Array.isArray(allowEfforts) || !allowEfforts.every(e => typeof e === "string")) return undefined;
  return { preferred, over, exception: { whenUnavailable, allowEfforts } };
}

function readModelDirections(value: unknown): ModelDirection[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap(entry => {
    if (!entry || typeof entry !== "object" || typeof entry.text !== "string" || !entry.text.trim()) return [];
    const required = entry.whenAvailable === undefined ? [] : entry.whenAvailable;
    const validSelectors = (list: unknown): list is string[] =>
      Array.isArray(list) && list.every(selector => typeof selector === "string" &&
        /^[^|,\s]+\|[^|,\s]+(?:\|[^|,\s]+(?:,[^|,\s]+)*)?$/.test(selector));
    if (!validSelectors(required) || !validSelectors(entry.applyTo) || !entry.applyTo.length) return [];
    return [{ whenAvailable: required, applyTo: entry.applyTo, text: entry.text.trim() }];
  });
}

function readRoutingPreferences(value: unknown): RoutingPreferences {
  if (typeof value !== "object" || value === null) return { conserveQuotaFor: [] };
  const raw = value as { preferModel?: unknown; modelRules?: unknown; conserveQuotaFor?: unknown };
  const legacy = readModelRule(raw.preferModel);
  const modelRules = Array.isArray(raw.modelRules) ? raw.modelRules.map(readModelRule).filter(rule => rule !== undefined) : [];
  const conserveQuotaFor = Array.isArray(raw.conserveQuotaFor)
    ? raw.conserveQuotaFor.map(readModelReference).filter(model => model !== undefined)
    : [];
  return {
    conserveQuotaFor,
    ...(legacy ? { preferModel: legacy } : {}),
    ...(modelRules.length ? { modelRules } : {}),
  };
}

function localMcpOrigin(endpoint: string | undefined): string | undefined {
  if (!endpoint) return undefined;
  try {
    const url = new URL(endpoint);
    return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ? url.origin : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Load router configuration from environment variables, optional secret files,
 * and an optional JSON config file. Direct env vars win over key files, which
 * win over JSON config values.
 */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<RouterConfig> {
  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const configPath =
    options.configPath ??
    nonEmpty(env.T3_ROUTER_CONFIG) ??
    join(home, ".config", "t3-mammoth-router", "config.json");
  const fileCfg = await readJsonConfig(configPath);

  const neuralwattApiKey =
    nonEmpty(env.NEURALWATT_API_KEY) ??
    (await readSecretFile(env.NEURALWATT_API_KEY_FILE)) ??
    nonEmpty(fileCfg.neuralwattApiKey) ??
    (await readSecretFile(fileCfg.neuralwattApiKeyFile));

  const artificialAnalysisApiKey =
    nonEmpty(env.ARTIFICIAL_ANALYSIS_API_KEY) ??
    (await readSecretFile(env.ARTIFICIAL_ANALYSIS_API_KEY_FILE)) ??
    nonEmpty(fileCfg.artificialAnalysisApiKey) ??
    (await readSecretFile(fileCfg.artificialAnalysisApiKeyFile));

  const t3McpEndpoint = nonEmpty(env.T3_ACP_MCP_ENDPOINT);
  return {
    neuralwattApiKey,
    neuralwattEndpoint:
      nonEmpty(env.NEURALWATT_ENDPOINT) ??
      nonEmpty(fileCfg.neuralwattEndpoint) ??
      DEFAULT_NEURALWATT_ENDPOINT,
    neuralwattModel:
      nonEmpty(env.NEURALWATT_MODEL) ??
      nonEmpty(fileCfg.neuralwattModel) ??
      DEFAULT_NEURALWATT_MODEL,
    artificialAnalysisApiKey,
    artificialAnalysisBaseUrl:
      nonEmpty(env.ARTIFICIAL_ANALYSIS_BASE_URL) ??
      nonEmpty(fileCfg.artificialAnalysisBaseUrl) ??
      DEFAULT_AA_BASE_URL,
    artificialAnalysisTier: parseTier(
      env.ARTIFICIAL_ANALYSIS_TIER ?? fileCfg.artificialAnalysisTier,
    ),
    modelsDevUrl:
      nonEmpty(env.MODELS_DEV_URL) ?? nonEmpty(fileCfg.modelsDevUrl) ?? DEFAULT_MODELS_DEV_URL,
    cacheDir:
      nonEmpty(env.T3_ROUTER_CACHE_DIR) ??
      nonEmpty(fileCfg.cacheDir) ??
      join(home, ".cache", "t3-mammoth-router"),
    stateDir:
      nonEmpty(env.T3_ROUTER_STATE_DIR) ??
      nonEmpty(fileCfg.stateDir) ??
      join(home, ".local", "state", "t3-mammoth-router"),
    catalogTtlMs: parsePositiveInt(
      env.T3_ROUTER_CATALOG_TTL_MS,
      fileCfg.catalogTtlMs && fileCfg.catalogTtlMs > 0
        ? fileCfg.catalogTtlMs
        : DEFAULT_CATALOG_TTL_MS,
    ),
    pollIntervalMs: parsePositiveInt(
      env.T3_ROUTER_POLL_INTERVAL_MS,
      fileCfg.pollIntervalMs && fileCfg.pollIntervalMs > 0
        ? fileCfg.pollIntervalMs
        : DEFAULT_POLL_INTERVAL_MS,
    ),
    t3McpEndpoint,
    t3McpAuthorization: nonEmpty(env.T3_ACP_MCP_AUTHORIZATION),
    t3UsageServerOrigin: nonEmpty(env.T3_USAGE_SERVER_ORIGIN) ??
      nonEmpty(fileCfg.t3UsageServerOrigin) ?? localMcpOrigin(t3McpEndpoint),
    t3UsageToken: nonEmpty(env.T3_USAGE_TOKEN) ??
      await readSecretFile(env.T3_USAGE_TOKEN_FILE ?? fileCfg.t3UsageTokenFile),
    modelDirections: readModelDirections(fileCfg.modelDirections),
    routingPreferences: readRoutingPreferences(fileCfg.routingPreferences),
  };
}
