import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, realpath, rename, stat } from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { debugLog, type PluginConfig } from "./config.ts";
import {
  copyToTempWithHash,
  ensurePrivateDir,
  hashFile,
  isExecutableFile,
  makeTempDir,
  pruneCache,
  readOwnedFile,
  removeTempDir,
} from "./files.ts";

const VIDEO_EXTENSIONS: Record<string, true> = {
  ".mp4": true,
  ".m4v": true,
  ".mov": true,
  ".webm": true,
  ".mkv": true,
  ".avi": true,
  ".mpeg": true,
  ".mpg": true,
  ".ts": true,
  ".mts": true,
  ".m2ts": true,
  ".3gp": true,
  ".flv": true,
};

const CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_STDOUT_BYTES = 2 * 1024 * 1024;

export interface PreparedVideo {
  cacheKey: string;
  outputSha256: string;
  displayPath: string;
  mimeType: "video/mp4";
  sourceBytes: number;
  normalizedBytes: number;
  durationSec: number;
  width: number;
  height: number;
}

export interface CachedVideoResult {
  ok: boolean;
  data?: Buffer;
  bytes?: number;
  error?: string;
}

interface ProcessBinaries {
  ffmpeg: string;
  ffprobe: string;
}

interface ProcessResult {
  stdout: string;
  stderr: string;
}

interface RunProcessOptions {
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  maxStdoutBytes?: number;
}

interface VideoMetadata {
  durationSec: number;
  width: number;
  height: number;
}

function expandHome(rawPath: string): string {
  if (rawPath === "~") return os.homedir();
  if (rawPath.startsWith("~/")) return path.join(os.homedir(), rawPath.slice(2));
  return rawPath;
}

function resolveInputPath(rawPath: string, cwd: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) throw new Error("path must not be empty");
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    throw new Error("remote URLs are not supported; download the video to a local file first");
  }
  return path.resolve(cwd, expandHome(trimmed));
}

function displayPathFor(inputPath: string, cwd: string): string {
  const relative = path.relative(cwd, inputPath);
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    return relative;
  }
  return path.basename(inputPath);
}

function minimalEnv(cwd: string): Record<string, string> {
  return {
    PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
    LC_ALL: "C",
    LANG: "C",
    TMPDIR: cwd,
  };
}

function filterForNormalization(config: PluginConfig): string {
  const edge = config.maxEdge;
  // Scale down only; never upscale small sources. -2 keeps both dimensions even.
  return (
    `fps=${config.fps},` +
    `scale='if(gt(iw,ih),min(${edge},iw),-2)':'if(gt(iw,ih),-2,min(${edge},ih))',` +
    "format=yuv420p"
  );
}

function runProcess(command: string, args: string[], options: RunProcessOptions): Promise<ProcessResult> {
  const { promise, resolve, reject } = Promise.withResolvers<ProcessResult>();
  const child = spawn(command, args, {
    cwd: options.cwd,
    env: options.env,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let settled = false;
  let timedOut = false;
  let aborted = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const killChild = (): void => {
    try {
      child.kill("SIGKILL");
    } catch {
      // The process may already have exited.
    }
  };

  const cleanup = (): void => {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
  };

  const rejectOnce = (error: Error): void => {
    if (settled) return;
    settled = true;
    cleanup();
    killChild();
    reject(error);
  };

  const onAbort = (): void => {
    aborted = true;
    killChild();
  };

  if (options.signal?.aborted) {
    onAbort();
  } else {
    options.signal?.addEventListener("abort", onAbort, { once: true });
  }
  timer = setTimeout(() => {
    timedOut = true;
    killChild();
  }, options.timeoutMs);

  const maxStdout = options.maxStdoutBytes ?? MAX_STDOUT_BYTES;
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.length;
    if (stdoutBytes > maxStdout) {
      rejectOnce(new Error("command output exceeded limit"));
      return;
    }
    stdout += chunk.toString("utf8");
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
    if (stderr.length > 16 * 1024) {
      stderr = stderr.slice(-16 * 1024);
    }
  });
  child.on("error", error => {
    rejectOnce(error instanceof Error ? error : new Error(String(error)));
  });
  child.on("close", (code, signal) => {
    cleanup();
    if (settled) return;
    settled = true;
    if (timedOut) {
      reject(new Error(`timed out after ${options.timeoutMs}ms`));
      return;
    }
    if (aborted || options.signal?.aborted) {
      reject(new DOMException("The operation was aborted", "AbortError"));
      return;
    }
    if (code !== 0) {
      const detail = stderr.trim().slice(-2000);
      reject(new Error(`exited with code ${code ?? "null"}${signal ? ` (${signal})` : ""}${detail ? `: ${detail}` : ""}`));
      return;
    }
    resolve({ stdout, stderr });
  });
  return promise;
}

async function resolveBinary(
  config: PluginConfig,
  kind: "ffmpeg" | "ffprobe",
  sibling?: string,
): Promise<string> {
  const explicit = kind === "ffmpeg" ? config.ffmpegPath : config.ffprobePath;
  if (explicit) {
    const resolved = path.resolve(expandHome(explicit));
    if (await isExecutableFile(resolved)) return resolved;
    throw new Error(`configured ${kind} is not an executable file: ${resolved}`);
  }

  const candidates: string[] = [];
  if (sibling) candidates.push(sibling);
  if (kind === "ffmpeg") {
    candidates.push("/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg", "/opt/homebrew/bin/ffmpeg", "/opt/local/bin/ffmpeg");
  } else {
    candidates.push("/usr/bin/ffprobe", "/usr/local/bin/ffprobe", "/opt/homebrew/bin/ffprobe", "/opt/local/bin/ffprobe");
  }
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    candidates.push(path.join(dir, kind));
  }

  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  throw new Error(`${kind} executable not found; install ffmpeg or set OMP_VIDEO_FFMPEG / OMP_VIDEO_FFPROBE`);
}

async function resolveBinaries(config: PluginConfig): Promise<ProcessBinaries> {
  const ffmpeg = await resolveBinary(config, "ffmpeg");
  const sibling = path.join(path.dirname(ffmpeg), "ffprobe");
  const ffprobe = await resolveBinary(config, "ffprobe", sibling);
  return { ffmpeg, ffprobe };
}

function parseProbeOutput(stdout: string): VideoMetadata {
  let payload: unknown;
  try {
    payload = JSON.parse(stdout);
  } catch {
    throw new Error("ffprobe returned invalid JSON");
  }
  if (typeof payload !== "object" || payload === null) {
    throw new Error("ffprobe returned an invalid payload");
  }
  const record = payload as Record<string, unknown>;
  const streams = Array.isArray(record.streams) ? record.streams : [];
  const video = streams.find(stream => {
    return typeof stream === "object" && stream !== null && (stream as Record<string, unknown>).codec_type === "video";
  }) as Record<string, unknown> | undefined;
  if (!video) {
    throw new Error("input does not contain a video stream");
  }
  const format = typeof record.format === "object" && record.format !== null
    ? (record.format as Record<string, unknown>)
    : {};
  const durationRaw = format.duration ?? video.duration;
  const durationSec = Number(durationRaw);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    throw new Error("could not determine video duration");
  }
  const width = Number(video.width);
  const height = Number(video.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error("could not determine video dimensions");
  }
  return { durationSec, width, height };
}

async function probeVideo(
  inputPath: string,
  config: PluginConfig,
  binaries: ProcessBinaries,
  signal?: AbortSignal,
): Promise<VideoMetadata> {
  const result = await runProcess(
    binaries.ffprobe,
    [
      "-v",
      "error",
      "-protocol_whitelist",
      "file",
      "-select_streams",
      "v:0",
      "-show_entries",
      "format=duration:stream=codec_type,width,height,duration",
      "-of",
      "json",
      inputPath,
    ],
    {
      cwd: config.cacheDir,
      env: minimalEnv(config.cacheDir),
      timeoutMs: config.ffprobeTimeoutMs,
      signal,
    },
  );
  return parseProbeOutput(result.stdout);
}

async function transcodeVideo(
  inputPath: string,
  outputPath: string,
  config: PluginConfig,
  binaries: ProcessBinaries,
  signal?: AbortSignal,
): Promise<void> {
  const result = await runProcess(
    binaries.ffmpeg,
    [
      "-hide_banner",
      "-loglevel",
      "error",
      "-nostdin",
      "-y",
      "-protocol_whitelist",
      "file",
      "-i",
      inputPath,
      "-map",
      "0:v:0",
      "-an",
      "-sn",
      "-dn",
      "-vf",
      filterForNormalization(config),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-maxrate",
      "4M",
      "-bufsize",
      "8M",
      "-movflags",
      "+faststart",
      "-f",
      "mp4",
      outputPath,
    ],
    {
      cwd: config.cacheDir,
      env: minimalEnv(config.cacheDir),
      timeoutMs: config.ffmpegTimeoutMs,
      signal,
    },
  );
  if (result.stderr.trim()) {
    debugLog(config, `ffmpeg stderr: ${result.stderr.trim().slice(-1000)}`);
  }
}

export async function prepareVideo(
  rawPath: string,
  cwd: string,
  config: PluginConfig,
  signal?: AbortSignal,
): Promise<PreparedVideo> {
  const inputPath = resolveInputPath(rawPath, cwd);
  let resolvedInput: string;
  try {
    resolvedInput = await realpath(inputPath);
  } catch {
    throw new Error(`video file not found: ${displayPathFor(inputPath, cwd)}`);
  }

  const extension = path.extname(resolvedInput).toLowerCase() || path.extname(inputPath).toLowerCase();
  if (VIDEO_EXTENSIONS[extension] !== true) {
    throw new Error(
      `unsupported file extension "${extension || "(none)"}"; supported: ${Object.keys(VIDEO_EXTENSIONS).join(", ")}`,
    );
  }

  const st = await stat(resolvedInput);
  if (!st.isFile()) {
    throw new Error("input path is not a regular file");
  }
  if (st.size > config.maxSourceBytes) {
    throw new Error(
      `video is ${st.size} bytes, exceeding OMP_VIDEO_MAX_BYTES=${config.maxSourceBytes}`,
    );
  }

  const displayPath = displayPathFor(inputPath, cwd);
  await ensurePrivateDir(config.cacheDir);
  const tmpDir = await makeTempDir(config.cacheDir);
  const snapshotPath = path.join(tmpDir, "source.bin");

  try {
    const snapshot = await copyToTempWithHash(resolvedInput, snapshotPath, config.maxSourceBytes, signal);
    const binaries = await resolveBinaries(config);
    const metadata = await probeVideo(snapshotPath, config, binaries, signal);
    if (metadata.durationSec > config.maxDurationSec + 0.05) {
      throw new Error(
        `video duration ${metadata.durationSec.toFixed(1)}s exceeds OMP_VIDEO_MAX_DURATION=${config.maxDurationSec}`,
      );
    }

    const cacheKey = createHash("sha256")
      .update(`${snapshot.sha256}|v2|edge=${config.maxEdge}|fps=${config.fps}`)
      .digest("hex");
    const cachePath = path.join(config.cacheDir, `${cacheKey}.mp4`);

    try {
      const cached = await readOwnedFile(cachePath, config.maxNormalizedBytes);
      const outputSha256 = createHash("sha256").update(cached).digest("hex");
      return {
        cacheKey,
        outputSha256,
        displayPath,
        mimeType: "video/mp4",
        sourceBytes: snapshot.bytes,
        normalizedBytes: cached.length,
        durationSec: metadata.durationSec,
        width: metadata.width,
        height: metadata.height,
      };
    } catch {
      // Cache miss or an invalid cache entry: transcode again below.
    }

    const outputPath = path.join(tmpDir, "normalized.mp4");
    await transcodeVideo(snapshotPath, outputPath, config, binaries, signal);
    const outputInfo = await hashFile(outputPath, config.maxNormalizedBytes);
    if (outputInfo.bytes === 0) {
      throw new Error("ffmpeg produced an empty output");
    }
    await chmod(outputPath, 0o600);
    await rename(outputPath, cachePath);
    await pruneCache(config.cacheDir, CACHE_MAX_AGE_MS).catch(() => {});

    debugLog(
      config,
      `prepared ${displayPath}: ${snapshot.bytes} -> ${outputInfo.bytes} bytes, ` +
        `${metadata.width}x${metadata.height}, ${metadata.durationSec.toFixed(1)}s, cache=${cacheKey.slice(0, 12)}`,
    );

    return {
      cacheKey,
      outputSha256: outputInfo.sha256,
      displayPath,
      mimeType: "video/mp4",
      sourceBytes: snapshot.bytes,
      normalizedBytes: outputInfo.bytes,
      durationSec: metadata.durationSec,
      width: metadata.width,
      height: metadata.height,
    };
  } finally {
    await removeTempDir(tmpDir);
  }
}

export async function readCachedVideo(
  config: PluginConfig,
  cacheKey: string,
  outputSha256: string,
): Promise<CachedVideoResult> {
  if (!SHA256_RE.test(cacheKey) || !SHA256_RE.test(outputSha256)) {
    return { ok: false, error: "invalid video reference" };
  }
  try {
    await ensurePrivateDir(config.cacheDir);
    const data = await readOwnedFile(
      path.join(config.cacheDir, `${cacheKey}.mp4`),
      config.maxNormalizedBytes,
      outputSha256,
    );
    return { ok: true, data, bytes: data.length };
  } catch {
    return { ok: false, error: "cached video is unavailable or failed integrity check; call read_video again" };
  }
}
