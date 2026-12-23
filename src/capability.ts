import { debugLog, type PluginConfig } from "./config.ts";
import { isRecord } from "./guards.ts";

export interface HostAuthResult {
  ok: boolean;
  apiKey?: string;
  headers?: Record<string, string>;
  baseUrl?: string;
  error?: string;
}

export interface HostModel {
  id: string;
  provider?: string;
  api?: string;
  baseUrl?: string;
  headers?: Record<string, string | null>;
  input?: string[];
  compat?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface HostContext {
  cwd: string;
  model?: HostModel;
  modelRegistry?: {
    getApiKeyAndHeaders?: (model: HostModel) => Promise<HostAuthResult>;
  };
}

export interface CapabilityResult {
  supported: boolean;
  reason: string;
}

interface CacheEntry {
  expiresAt: number;
  result: CapabilityResult;
}

const MODEL_LOOKUP_TTL_MS = 60_000;
const DEFAULT_HEADERS: Record<string, string> = { Accept: "application/json" };

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function modelKey(model: HostModel): string {
  return model.provider ? `${model.provider}/${model.id}` : model.id;
}

function matchesPattern(pattern: string, model: HostModel): boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return false;
  const target = trimmed.includes("/") ? modelKey(model) : model.id;
  if (!trimmed.includes("*")) return trimmed === target;
  const expression = `^${trimmed.split("*").map(escapeRegExp).join(".*")}$`;
  return new RegExp(expression).test(target);
}

function matchesAny(patterns: string[], model: HostModel): boolean {
  return patterns.some(pattern => matchesPattern(pattern, model));
}

function getPath(value: unknown, keys: string[]): unknown {
  let current: unknown = value;
  for (const key of keys) {
    if (!isRecord(current)) return undefined;
    current = current[key];
  }
  return current;
}

const MODALITY_ARRAY_PATHS: string[][] = [
  ["input"],
  ["input_modalities"],
  ["modalities"],
  ["architecture", "input_modalities"],
  ["meta", "input_modalities"],
  ["metadata", "input_modalities"],
  ["capabilities", "input_modalities"],
  ["capabilities", "modalities"],
];

const VIDEO_BOOLEAN_PATHS: string[][] = [
  ["video"],
  ["supportsVideo"],
  ["supports_video"],
  ["video_input"],
  ["input_video"],
  ["capabilities", "video"],
  ["media", "video"],
];

function parseVideoMetadata(entry: unknown): CapabilityResult {
  let sawPositive = false;
  let sawNegative = false;

  for (const keys of MODALITY_ARRAY_PATHS) {
    const value = getPath(entry, keys);
    if (!Array.isArray(value)) continue;
    const modalities = value.filter((item): item is string => typeof item === "string").map(item => item.toLowerCase());
    if (modalities.includes("video")) {
      sawPositive = true;
    } else {
      sawNegative = true;
    }
  }

  for (const keys of VIDEO_BOOLEAN_PATHS) {
    const value = getPath(entry, keys);
    if (typeof value !== "boolean") continue;
    if (value) sawPositive = true;
    else sawNegative = true;
  }

  if (sawPositive && sawNegative) {
    return { supported: false, reason: "conflicting video capability metadata" };
  }
  if (sawPositive) {
    return { supported: true, reason: "endpoint advertises video input" };
  }
  return { supported: false, reason: "endpoint metadata does not advertise video input" };
}

function extractModelEntries(payload: unknown): unknown[] {
  if (Array.isArray(payload)) return payload;
  if (!isRecord(payload)) return [];
  if (Array.isArray(payload.data)) return payload.data;
  if (Array.isArray(payload.models)) return payload.models;
  return [];
}

function findModelEntry(payload: unknown, id: string): unknown | undefined {
  return extractModelEntries(payload).find(entry => {
    if (!isRecord(entry)) return false;
    return entry.id === id || entry.model === id || entry.name === id;
  });
}

function isLocalOrPrivateHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (host === "::1" || host.startsWith("fc") || host.startsWith("fd") || host.startsWith("fe80:")) return true;
  const parts = host.split(".").map(part => Number(part));
  if (parts.length !== 4 || parts.some(part => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a, b] = parts;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function validateBaseUrl(rawBaseUrl: string, allowInsecureHttp: boolean): { ok: true; baseUrl: string } | { ok: false; reason: string } {
  let url: URL;
  try {
    url = new URL(rawBaseUrl);
  } catch {
    return { ok: false, reason: "invalid baseUrl" };
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return { ok: false, reason: `unsupported protocol ${url.protocol}` };
  }
  if (url.username || url.password) {
    return { ok: false, reason: "baseUrl must not contain credentials" };
  }
  if (url.protocol === "http:" && !allowInsecureHttp && !isLocalOrPrivateHost(url.hostname)) {
    return {
      ok: false,
      reason: "refusing plaintext HTTP to a non-local endpoint; use HTTPS or set OMP_VIDEO_ALLOW_INSECURE_HTTP=1",
    };
  }
  return { ok: true, baseUrl: url.toString().replace(/\/+$/, "") };
}

function normalizeHeaders(
  model: HostModel,
  auth: HostAuthResult | undefined,
): Record<string, string> {
  const headers: Record<string, string> = { ...DEFAULT_HEADERS };
  const apply = (source: Record<string, string | null | undefined> | undefined): void => {
    if (!source) return;
    for (const [key, value] of Object.entries(source)) {
      if (value === null || value === undefined) {
        delete headers[key];
      } else {
        headers[key] = value;
      }
    }
  };
  apply(model.headers);
  apply(auth?.ok ? auth.headers : undefined);
  const hasAuthorization = Object.keys(headers).some(key => key.toLowerCase() === "authorization");
  if (!hasAuthorization && auth?.ok && auth.apiKey && auth.apiKey !== "N/A") {
    headers.Authorization = `Bearer ${auth.apiKey}`;
  }
  return headers;
}

function buildModelUrls(baseUrl: string): string[] {
  const base = baseUrl.replace(/\/+$/, "");
  const urls = [`${base}/models`];
  if (!/\/v1$/i.test(base)) {
    urls.push(`${base}/v1/models`);
  }
  return [...new Set(urls)];
}

function responseIsTooLarge(response: Response, maxBytes = 2 * 1024 * 1024): boolean {
  const raw = response.headers.get("content-length");
  if (!raw) return false;
  const length = Number(raw);
  return Number.isFinite(length) && length > maxBytes;
}

export class CapabilityResolver {
  readonly #config: PluginConfig;
  readonly #cache = new Map<string, CacheEntry>();
  readonly #inFlight = new Map<string, Promise<CapabilityResult>>();

  constructor(config: PluginConfig) {
    this.#config = config;
  }

  clear(): void {
    this.#cache.clear();
    this.#inFlight.clear();
  }

  async check(ctx: HostContext): Promise<CapabilityResult> {
    const model = ctx.model;
    if (!model) return { supported: false, reason: "no active model" };
    if (this.#config.disabled) return { supported: false, reason: "plugin disabled by OMP_VIDEO_DISABLED" };
    if (matchesAny(this.#config.denyModels, model)) {
      return { supported: false, reason: "model disabled by OMP_VIDEO_DENY_MODELS" };
    }
    if (model.api !== "openai-completions") {
      return { supported: false, reason: `API "${model.api ?? "unknown"}" is not openai-completions` };
    }
    if (matchesAny(this.#config.allowModels, model)) {
      const rawBaseUrl = model.baseUrl;
      if (!rawBaseUrl) {
        return { supported: false, reason: "model has no baseUrl for capability validation" };
      }
      const validated = validateBaseUrl(rawBaseUrl, this.#config.allowInsecureHttp);
      if (!validated.ok) return { supported: false, reason: validated.reason };
      return { supported: true, reason: "model allowed by OMP_VIDEO_MODELS" };
    }

    const key = `${modelKey(model)}\0${model.api}\0${model.baseUrl ?? ""}`;
    const cached = this.#cache.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.result;
    }
    const pending = this.#inFlight.get(key);
    if (pending) return pending;

    const promise = this.#discover(ctx, model)
      .then(result => {
        this.#cache.set(key, { expiresAt: Date.now() + MODEL_LOOKUP_TTL_MS, result });
        return result;
      })
      .finally(() => {
        this.#inFlight.delete(key);
      });
    this.#inFlight.set(key, promise);
    return promise;
  }

  async #discover(ctx: HostContext, model: HostModel): Promise<CapabilityResult> {
    let auth: HostAuthResult | undefined;
    try {
      auth = await ctx.modelRegistry?.getApiKeyAndHeaders?.(model);
    } catch (error) {
      auth = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }

    const rawBaseUrl = auth?.ok && auth.baseUrl ? auth.baseUrl : model.baseUrl;
    if (!rawBaseUrl) {
      return { supported: false, reason: "model has no baseUrl for capability discovery" };
    }
    const validated = validateBaseUrl(rawBaseUrl, this.#config.allowInsecureHttp);
    if (!validated.ok) return { supported: false, reason: validated.reason };

    const headers = normalizeHeaders(model, auth);
    const urls = buildModelUrls(validated.baseUrl);
    let lastError = "capability discovery failed";

    for (const url of urls) {
      try {
        const response = await fetch(url, {
          method: "GET",
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(this.#config.capabilityTimeoutMs),
        });
        if (response.status === 404) {
          lastError = `GET ${url} returned HTTP 404`;
          continue;
        }
        if (!response.ok) {
          lastError = `GET ${url} returned HTTP ${response.status}`;
          continue;
        }
        if (responseIsTooLarge(response)) {
          lastError = "capability discovery response is too large";
          continue;
        }
        const text = await response.text();
        if (text.length > 2 * 1024 * 1024) {
          lastError = "capability discovery response is too large";
          continue;
        }
        let payload: unknown;
        try {
          payload = JSON.parse(text);
        } catch {
          lastError = "capability discovery returned invalid JSON";
          continue;
        }
        const entry = findModelEntry(payload, model.id);
        if (entry === undefined) {
          lastError = `active model "${model.id}" not found in /models response`;
          continue;
        }
        const result = parseVideoMetadata(entry);
        debugLog(
          this.#config,
          `capability ${modelKey(model)}: ${result.supported ? "video" : "no-video"} (${result.reason})`,
        );
        return result;
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error);
      }
    }

    debugLog(this.#config, `capability ${modelKey(model)} failed: ${lastError}`);
    return { supported: false, reason: lastError };
  }
}

export function getModelLabel(model: HostModel | undefined): string {
  if (!model) return "no active model";
  return model.provider ? `${model.provider}/${model.id}` : model.id;
}

