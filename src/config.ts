import * as os from "node:os";
import * as path from "node:path";

export interface PluginConfig {
  disabled: boolean;
  maxSourceBytes: number;
  maxNormalizedBytes: number;
  maxRequestBytes: number;
  maxDurationSec: number;
  maxEdge: number;
  fps: number;
  ffmpegTimeoutMs: number;
  ffprobeTimeoutMs: number;
  capabilityTimeoutMs: number;
  cacheDir: string;
  ffmpegPath?: string;
  ffprobePath?: string;
  allowModels: string[];
  denyModels: string[];
  allowInsecureHttp: boolean;
  debug: boolean;
}

const MiB = 1024 * 1024;

function envInt(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
  min: number,
  max: number,
): number {
  const raw = env[name]?.trim();
  if (!raw) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  if (rounded < min || rounded > max) return fallback;
  return rounded;
}

function envBool(env: NodeJS.ProcessEnv, name: string): boolean {
  const raw = env[name]?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes" || raw === "on";
}

function envList(env: NodeJS.ProcessEnv, name: string): string[] {
  const raw = env[name];
  if (!raw) return [];
  return raw
    .split(",")
    .map(value => value.trim())
    .filter(Boolean);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): PluginConfig {
  const home = env.HOME || os.homedir();
  const cacheBase = env.XDG_CACHE_HOME || path.join(home, ".cache");
  const cacheDir = path.resolve(
    env.OMP_VIDEO_CACHE_DIR || path.join(cacheBase, "omp-video-input"),
  );

  return {
    disabled: envBool(env, "OMP_VIDEO_DISABLED"),
    maxSourceBytes: envInt(env, "OMP_VIDEO_MAX_BYTES", 64 * MiB, 1, 1024 * MiB),
    maxNormalizedBytes: envInt(env, "OMP_VIDEO_MAX_NORMALIZED_BYTES", 64 * MiB, 1, 1024 * MiB),
    maxRequestBytes: envInt(env, "OMP_VIDEO_REQUEST_MAX_BYTES", 64 * MiB, 1, 1024 * MiB),
    maxDurationSec: envInt(env, "OMP_VIDEO_MAX_DURATION", 120, 1, 3600),
    maxEdge: envInt(env, "OMP_VIDEO_MAX_EDGE", 768, 64, 2048),
    fps: envInt(env, "OMP_VIDEO_FPS", 10, 1, 30),
    ffmpegTimeoutMs: envInt(env, "OMP_VIDEO_FFMPEG_TIMEOUT_MS", 120_000, 1000, 900_000),
    ffprobeTimeoutMs: envInt(env, "OMP_VIDEO_FFPROBE_TIMEOUT_MS", 15_000, 1000, 120_000),
    capabilityTimeoutMs: envInt(env, "OMP_VIDEO_CAPABILITY_TIMEOUT_MS", 5_000, 500, 30_000),
    cacheDir,
    ffmpegPath: env.OMP_VIDEO_FFMPEG?.trim() || undefined,
    ffprobePath: env.OMP_VIDEO_FFPROBE?.trim() || undefined,
    allowModels: envList(env, "OMP_VIDEO_MODELS"),
    denyModels: envList(env, "OMP_VIDEO_DENY_MODELS"),
    allowInsecureHttp: envBool(env, "OMP_VIDEO_ALLOW_INSECURE_HTTP"),
    debug: envBool(env, "OMP_VIDEO_DEBUG"),
  };
}

export function debugLog(config: PluginConfig, message: string): void {
  if (!config.debug) return;
  process.stderr.write(`[omp-video-input] ${message}\n`);
}
