import { createHash } from "node:crypto";
import { constants } from "node:fs";
import type { Stats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import {
  access,
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  open,
  readdir,
  realpath,
  rm,
  stat,
  unlink,
} from "node:fs/promises";
import * as path from "node:path";

const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const PRIVATE_DIR_MODE = 0o700;
const PRIVATE_FILE_MODE = 0o600;

export class SecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SecurityError";
  }
}

function currentUid(): number | undefined {
  return typeof process.getuid === "function" ? process.getuid() : undefined;
}

function assertOwner(st: Stats, label: string): void {
  const uid = currentUid();
  if (uid === undefined) return;
  if (st.uid !== uid) {
    throw new SecurityError(`${label} is not owned by the current user`);
  }
}

function assertRegular(st: Stats, label: string): void {
  if (!st.isFile()) {
    throw new SecurityError(`${label} is not a regular file`);
  }
}

function assertAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("The operation was aborted", "AbortError");
  }
}

export async function ensurePrivateDir(dir: string): Promise<void> {
  const target = path.resolve(dir);
  await mkdir(target, { recursive: true, mode: PRIVATE_DIR_MODE });
  const st = await lstat(target);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new SecurityError(`cache directory is not a regular directory: ${target}`);
  }
  assertOwner(st, "cache directory");
  if ((st.mode & 0o077) !== 0) {
    await chmod(target, PRIVATE_DIR_MODE);
  }
}

export async function makeTempDir(parent: string): Promise<string> {
  await ensurePrivateDir(parent);
  const dir = await mkdtemp(path.join(path.resolve(parent), "tmp-"));
  await chmod(dir, PRIVATE_DIR_MODE);
  const st = await lstat(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new SecurityError("temporary directory is not a regular directory");
  }
  assertOwner(st, "temporary directory");
  return dir;
}

export async function removeTempDir(dir: string): Promise<void> {
  await rm(dir, { recursive: true, force: true }).catch(() => {});
}

async function writeAll(handle: FileHandle, data: Buffer): Promise<void> {
  let offset = 0;
  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset);
    if (bytesWritten <= 0) {
      throw new Error("failed to write temporary file");
    }
    offset += bytesWritten;
  }
}

export async function readOwnedFile(
  filePath: string,
  maxBytes: number,
  expectedSha256?: string,
): Promise<Buffer> {
  const handle = await open(filePath, constants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await handle.stat();
    assertRegular(st, "cache file");
    assertOwner(st, "cache file");
    if (st.size > maxBytes) {
      throw new SecurityError("cache file exceeds size limit");
    }

    const chunks: Buffer[] = [];
    let total = 0;
    const chunk = Buffer.allocUnsafe(512 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new SecurityError("cache file exceeds size limit");
      }
      chunks.push(Buffer.from(chunk.subarray(0, bytesRead)));
    }
    const data = Buffer.concat(chunks, total);
    if (data.length === 0) {
      throw new SecurityError("cache file is empty");
    }
    if (expectedSha256) {
      const actual = createHash("sha256").update(data).digest("hex");
      if (actual !== expectedSha256) {
        throw new SecurityError("cache file failed integrity check");
      }
    }
    return data;
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function hashFile(
  filePath: string,
  maxBytes: number,
  options: { requireOwner?: boolean } = {},
): Promise<{ bytes: number; sha256: string }> {
  const handle = await open(filePath, constants.O_RDONLY | O_NOFOLLOW);
  try {
    const st = await handle.stat();
    assertRegular(st, "file");
    if (options.requireOwner !== false) assertOwner(st, "file");
    if (st.size > maxBytes) {
      throw new SecurityError("file exceeds size limit");
    }
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new SecurityError("file exceeds size limit");
      }
      hash.update(chunk.subarray(0, bytesRead));
    }
    return { bytes: total, sha256: hash.digest("hex") };
  } finally {
    await handle.close().catch(() => {});
  }
}

export async function copyToTempWithHash(
  sourcePath: string,
  destPath: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<{ resolvedPath: string; bytes: number; sha256: string }> {
  const resolvedPath = await realpath(sourcePath);
  const source = await open(resolvedPath, constants.O_RDONLY | O_NOFOLLOW);
  let destination: FileHandle | undefined;
  try {
    const st = await source.stat();
    assertRegular(st, "input video");
    if (st.size > maxBytes) {
      throw new SecurityError("input video exceeds size limit");
    }

    destination = await open(
      destPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | O_NOFOLLOW,
      PRIVATE_FILE_MODE,
    );
    const hash = createHash("sha256");
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let total = 0;
    for (;;) {
      assertAborted(signal);
      const { bytesRead } = await source.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      total += bytesRead;
      if (total > maxBytes) {
        throw new SecurityError("input video exceeds size limit");
      }
      hash.update(chunk.subarray(0, bytesRead));
      await writeAll(destination, chunk.subarray(0, bytesRead));
    }
    if (total === 0) {
      throw new Error("input video is empty");
    }
    await destination.close();
    destination = undefined;
    return { resolvedPath, bytes: total, sha256: hash.digest("hex") };
  } finally {
    if (destination) await destination.close().catch(() => {});
    await source.close().catch(() => {});
  }
}

export async function pruneCache(dir: string, maxAgeMs: number): Promise<void> {
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return;
  }
  const cutoff = Date.now() - maxAgeMs;
  for (const name of names) {
    if (name.startsWith("tmp-")) continue;
    const target = path.join(dir, name);
    try {
      const st = await lstat(target);
      if (!st.isFile() || st.isSymbolicLink()) continue;
      if (st.mtimeMs < cutoff) {
        await unlink(target);
      }
    } catch {
      // A cache entry disappearing concurrently is harmless.
    }
  }
}

export async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    const st = await stat(filePath);
    if (!st.isFile()) return false;
    await access(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
