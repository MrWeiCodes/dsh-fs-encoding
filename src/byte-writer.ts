/**
 * Byte-level atomic file replacement.
 *
 * The harness's `FileSystem` seam has `readBytes` but no `writeBytes`: its only
 * mutation entry point takes a `string` and encodes it as UTF-8 internally. To
 * preserve a file's original encoding this plugin must publish raw bytes, and
 * it must do so without losing the guarantees `ctx.fs.writeText` provides —
 * atomicity, permission preservation, and hard-link safety.
 *
 * That is what this module is: `ctx.fs.writeText`'s storage mechanics,
 * reimplemented over `Uint8Array`. It is deliberately the ONLY place in the
 * plugin that touches `node:fs` for writing.
 *
 * @module dsh-fs-encoding/byte-writer
 */

import { randomUUID } from "node:crypto";
import { mkdir, open, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";

/** Temp staging-directory prefix; the UUID suffix makes it recognizable and collision-free. */
const TEMP_PREFIX = ".tmp-";

/** Permission bits a new text file requests on POSIX; the process umask still applies. */
const NEW_FILE_MODE = 0o644;

/** The temp file stays owner-only while bytes are written into it. */
const TEMP_MODE = 0o600;

/** Matches exactly the temp names this module creates, so sweeping cannot delete a user file. */
const TEMP_UUID_RE = /^\.tmp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A crashed write's temp file is garbage after this long. */
const STALE_TEMP_MS = 60 * 60 * 1000;

/** Directories already swept this process — one pass per dir is enough. */
const sweptDirs = new Set<string>();

function errCode(error: unknown): string | undefined {
  return error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
}

/**
 * Remove temp entries this module left behind in an earlier crashed run.
 *
 * Only names matching {@link TEMP_UUID_RE} are candidates, and only when they
 * are older than an hour, so a concurrent write in another process is never
 * disturbed. A staging directory is removed with its contents; a temp file
 * matching the same pattern is removed on its own. Failures are swallowed:
 * sweeping is hygiene, not correctness.
 */
async function sweepStaleTemps(dir: string): Promise<void> {
  if (sweptDirs.has(dir)) return;
  sweptDirs.add(dir);
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const now = Date.now();
    for (const entry of entries) {
      if (!TEMP_UUID_RE.test(entry.name)) continue;
      if (!entry.isFile() && !entry.isDirectory()) continue;
      const candidate = join(dir, entry.name);
      try {
        const info = await stat(candidate);
        if (now - info.mtimeMs <= STALE_TEMP_MS) continue;
        await rm(candidate, { recursive: true, force: true });
      } catch {
        // Raced with another sweeper or a permission hiccup — not fatal.
      }
    }
  } catch {
    // Directory unreadable — nothing to sweep.
  }
}

/**
 * fsync the parent directory so the rename itself is durable.
 *
 * POSIX only: Windows cannot open a directory for `fsync`, and its rename is
 * already durable through the filesystem's own metadata journaling.
 */
async function syncDir(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  try {
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Best-effort durability; the rename already succeeded.
  }
}

/** What the target looked like before the write, when it existed. */
interface ExistingTarget {
  mode: number;
  /** Link count — above 1, a rename would silently detach the other names. */
  nlink: number;
}

async function statExisting(path: string): Promise<ExistingTarget | undefined> {
  try {
    const info = await stat(path);
    return { mode: info.mode & 0o7777, nlink: info.nlink };
  } catch (error) {
    if (errCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * Throw the cancellation error at a publication checkpoint.
 *
 * The error is named `AbortError` rather than carrying a filesystem code: this
 * module publishes bytes and knows nothing about the `dsh-fs` vocabulary, so the
 * name is what `io.writeFile` classifies — the same division the errno failures
 * take. Without a checkpoint inside the publisher, a cancelled write surfaces as
 * whatever the underlying `node:fs` call happened to raise, which is
 * indistinguishable from a real I/O failure and cannot be reported as an
 * uncertain outcome.
 *
 * @param signal - the calling execution's signal, when it has one.
 * @throws {Error} an `AbortError` once the signal has fired.
 */
function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return;
  const error = new Error("write aborted");
  error.name = "AbortError";
  throw error;
}

/**
 * Replace `path` with `bytes` atomically.
 *
 * Writes an exclusively created temp file inside a random-suffix staging
 * directory, then renames it over the target, so a reader observes either the
 * complete old content or the complete new content — never a partial write.
 * Three details are load-bearing and are each a bug that was already paid for
 * once in the harness's own implementation:
 *
 * 1. **Hard links are written in place.** `rename` would give the target a new
 *    inode and silently detach every other name pointing at the old one.
 * 2. **Permission bits are carried over** by `chmod`-ing the temp file's fd
 *    before the rename, so a private file does not become world-readable. A new
 *    file instead requests `0644` on POSIX, filtered by the process umask,
 *    matching the harness's default for a new text file through
 *    `ctx.fs.writeText`. The temp file stays owner-only inside a private
 *    staging directory until it is chmod-ed to that final mode, so bytes an
 *    abandoned write never publishes stay unreadable to other local users.
 * 3. **Windows `EPERM`/`EACCES`/`EBUSY` falls back to an in-place write.**
 *    Windows refuses to rename over a file another process holds open; the
 *    content still lands, just without the atomicity guarantee.
 *
 * Points 1 and 3 are the two paths that are NOT atomic: a failure part-way
 * through either leaves the target truncated or partially rewritten. That is why
 * the caller keeps the versions it observed before calling here — the error
 * alone cannot say how far the write got.
 *
 * @param path - absolute path to replace.
 * @param bytes - the complete new content.
 * @param signal - cancellation, checked at every point where publishing would
 *   still be safe to abandon.
 * @throws whatever the underlying filesystem raises, after cleaning up the staging directory.
 */
export async function writeBytesAtomic(
  path: string,
  bytes: Uint8Array,
  signal?: AbortSignal | undefined,
): Promise<void> {
  throwIfAborted(signal);
  const existing = await statExisting(path);

  // A rename would break the link, so a multiply-linked file is written through.
  if (existing !== undefined && existing.nlink > 1) {
    throwIfAborted(signal);
    await writeFile(path, bytes);
    return;
  }

  const dir = dirname(path);
  await mkdir(dir, { recursive: true });
  throwIfAborted(signal);
  await sweepStaleTemps(dir);

  const stagingDir = join(dir, `${TEMP_PREFIX}${randomUUID()}`);
  const tempPath = join(stagingDir, "payload");
  throwIfAborted(signal);
  // A new text file takes the harness's default: 0644 on POSIX, filtered by
  // the umask. A replacement keeps the target's bits, and Windows has no POSIX
  // mode to match, so the temp file opens owner-only inside a private staging
  // directory and is chmod-ed on its fd before the rename publishes it.
  const newText = existing === undefined && process.platform !== "win32";
  const finalMode = existing?.mode;
  let handle: FileHandle | undefined;
  let stagingCreated = false;
  try {
    await mkdir(stagingDir, { mode: 0o700 });
    stagingCreated = true;
    handle = await open(tempPath, "wx", newText ? NEW_FILE_MODE : TEMP_MODE);
    // The umask filters the mode at open only, so the granted bits are read
    // back before the temp file is narrowed for the write; publication
    // restores them with `chmod`, which the umask does not filter.
    const grantedMode = newText ? (await handle.stat()).mode & NEW_FILE_MODE : finalMode;
    if (newText) await handle.chmod(TEMP_MODE);
    // A Buffer is required for the byte path; a plain Uint8Array view is
    // accepted by the same call but keeping it explicit avoids an encoding
    // default ever creeping back in.
    throwIfAborted(signal);
    await handle.writeFile(Buffer.from(bytes));
    // The fd is chmod-ed rather than the published path, so a concurrent writer
    // that renames its own inode onto the target between our rename and chmod
    // cannot have its permissions overwritten. It runs before sync() so the
    // mode change is durable before the rename publishes the inode.
    if (grantedMode !== undefined) await handle.chmod(grantedMode);
    await handle.sync();
  } catch (error) {
    if (handle !== undefined) await handle.close().catch(() => undefined);
    if (stagingCreated)
      await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  try {
    await handle.close();
    // The last point where abandoning leaves the target untouched: after this
    // rename the write has landed.
    throwIfAborted(signal);
    await rename(tempPath, path);
    await syncDir(dir);
  } catch (error) {
    const code = errCode(error);
    if (
      process.platform === "win32" &&
      (code === "EPERM" || code === "EACCES" || code === "EBUSY")
    ) {
      try {
        throwIfAborted(signal);
        await writeFile(path, bytes);
        return;
      } finally {
        await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Test seam: forget which directories were swept. */
export function resetSweepCache(): void {
  sweptDirs.clear();
}
