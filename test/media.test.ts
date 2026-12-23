import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { loadConfig } from "../src/config.ts";
import { prepareVideo, readCachedVideo } from "../src/media.ts";

const ffmpegAvailable = (() => {
  const result = spawnSync("ffmpeg", ["-version"], { stdio: "ignore" });
  return result.status === 0;
})();

const maybeTest = ffmpegAvailable ? test : test.skip;

describe("video preparation", () => {
  let workDir = "";
  let videoPath = "";

  beforeAll(async () => {
    workDir = await mkdtemp(path.join(tmpdir(), "omp-video-test-"));
    videoPath = path.join(workDir, "sample.mp4");
    const result = spawnSync(
      "ffmpeg",
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-y",
        "-f",
        "lavfi",
        "-i",
        "testsrc2=size=160x120:rate=10:duration=2",
        "-pix_fmt",
        "yuv420p",
        "-c:v",
        "libx264",
        videoPath,
      ],
      { encoding: "utf8" },
    );
    if (result.status !== 0) {
      throw new Error(`failed to create test video: ${result.stderr}`);
    }
  });

  afterAll(async () => {
    if (workDir) await rm(workDir, { recursive: true, force: true });
  });

  maybeTest("normalizes, caches privately, and validates integrity", async () => {
    const cacheDir = path.join(workDir, "cache-main");
    const config = loadConfig({
      ...process.env,
      OMP_VIDEO_CACHE_DIR: cacheDir,
    });
    const prepared = await prepareVideo(videoPath, workDir, config);
    expect(prepared.mimeType).toBe("video/mp4");
    expect(prepared.width).toBe(160);
    expect(prepared.height).toBe(120);
    expect(prepared.durationSec).toBeGreaterThan(1.5);
    expect(prepared.normalizedBytes).toBeGreaterThan(0);

    const dirStat = await lstat(cacheDir);
    expect(dirStat.mode & 0o777).toBe(0o700);
    const cachePath = path.join(cacheDir, `${prepared.cacheKey}.mp4`);
    const fileStat = await lstat(cachePath);
    expect(fileStat.mode & 0o777).toBe(0o600);

    const loaded = await readCachedVideo(config, prepared.cacheKey, prepared.outputSha256);
    expect(loaded.ok).toBe(true);
    expect(loaded.bytes).toBe(prepared.normalizedBytes);

    await writeFile(cachePath, "tampered");
    const tampered = await readCachedVideo(config, prepared.cacheKey, prepared.outputSha256);
    expect(tampered.ok).toBe(false);

    // A fresh preparation repairs an invalid cache entry.
    const repaired = await prepareVideo(videoPath, workDir, config);
    expect(repaired.cacheKey).toBe(prepared.cacheKey);
    expect((await readCachedVideo(config, repaired.cacheKey, repaired.outputSha256)).ok).toBe(true);
  });

  maybeTest("rejects symlinked cache entries", async () => {
    const cacheDir = path.join(workDir, "cache-symlink");
    const config = loadConfig({
      ...process.env,
      OMP_VIDEO_CACHE_DIR: cacheDir,
    });
    const prepared = await prepareVideo(videoPath, workDir, config);
    const evilKey = "f".repeat(64);
    const evilSha = "e".repeat(64);
    await symlink("/etc/hostname", path.join(cacheDir, `${evilKey}.mp4`));
    const result = await readCachedVideo(config, evilKey, evilSha);
    expect(result.ok).toBe(false);
    expect((await readCachedVideo(config, prepared.cacheKey, prepared.outputSha256)).ok).toBe(true);
  });

  maybeTest("accepts a symlinked source video", async () => {
    const cacheDir = path.join(workDir, "cache-source-link");
    const linkPath = path.join(workDir, "link.mp4");
    await symlink(videoPath, linkPath);
    const config = loadConfig({
      ...process.env,
      OMP_VIDEO_CACHE_DIR: cacheDir,
    });
    const prepared = await prepareVideo(linkPath, workDir, config);
    expect(prepared.normalizedBytes).toBeGreaterThan(0);
  });

  maybeTest("enforces extension, size, duration, and media validity", async () => {
    const cacheDir = path.join(workDir, "cache-limits");
    const baseEnv = { ...process.env, OMP_VIDEO_CACHE_DIR: cacheDir };

    await expect(
      prepareVideo("/etc/hostname", workDir, loadConfig(baseEnv)),
    ).rejects.toThrow(/unsupported file extension/);

    await expect(
      prepareVideo(path.join(workDir, "missing.mp4"), workDir, loadConfig(baseEnv)),
    ).rejects.toThrow(/not found/);

    await expect(
      prepareVideo(
        videoPath,
        workDir,
        loadConfig({ ...baseEnv, OMP_VIDEO_MAX_BYTES: "1000" }),
      ),
    ).rejects.toThrow(/OMP_VIDEO_MAX_BYTES/);

    await expect(
      prepareVideo(
        videoPath,
        workDir,
        loadConfig({ ...baseEnv, OMP_VIDEO_MAX_DURATION: "1" }),
      ),
    ).rejects.toThrow(/exceeds OMP_VIDEO_MAX_DURATION/);

    const fakeVideo = path.join(workDir, "fake.mp4");
    await writeFile(fakeVideo, "not a video\n");
    await expect(
      prepareVideo(fakeVideo, workDir, loadConfig(baseEnv)),
    ).rejects.toThrow();
  });
});
