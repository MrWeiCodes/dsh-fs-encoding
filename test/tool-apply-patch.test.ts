/**
 * The `apply_patch` tool end to end, over the real filesystem and sandbox.
 *
 * Three things only an integration test can prove, and each is the reason the
 * tool exists:
 *
 * 1. **Encoding survives.** Every file the patch touches is read and written
 *    through this plugin's path, so a GBK file stays GBK and a UTF-8 file keeps
 *    its BOM. The built-in `apply_patch` does neither — it refuses a legacy file
 *    with `FS_NOT_TEXT` and strips the BOM from a UTF-8 file it edits, both
 *    measured against the shipped tool.
 * 2. **The two phases are real.** A patch with one bad hunk must leave every
 *    file untouched, including the operations that would have succeeded.
 * 3. **A stopped commit keeps what it did.** Once applying starts, a failure
 *    leaves the completed operations in place and reports the rest as skipped —
 *    the contract the tool description states to the model.
 *
 * The parser is loaded once at collection time through `loadPatchKit`, the same
 * loader the plugin uses. `@deepseek-ai/dsh-fs-patch` is an OPTIONAL dependency,
 * so a checkout installed without optional dependencies has no `apply_patch` to
 * test: that case skips the suites below instead of failing the file, matching
 * the deployment, where the tool is never registered either.
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import iconv from "iconv-lite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { FsError } from "@deepseek-ai/dsh-fs";
import { SandboxedFileSystem } from "@deepseek-ai/dsh-fs-sandbox";
import * as observationPolicy from "@deepseek-ai/dsh-fs-observation-policy";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";
import { resetConfigCache } from "../src/config.js";
import { clearEncodingState } from "../src/encoding-state.js";
import { readFile as readFileFromPlugin } from "../src/io.js";
import { loadPatchKit, resetPatchKitForTests, setPatchKitForTests } from "../src/patch-kit.js";
import type { PatchKitModule } from "../src/patch-kit.js";
import { EncodingSandbox } from "../src/sandbox.js";
import { buildApplyPatchTool } from "../src/tool-apply-patch.js";

let dir: string;
/** A throwaway `$DSH_HOME`, so the effective config is the test's, not the developer's. */
let home: string;
let savedHome: string | undefined;
let savedEnv: Record<string, string | undefined>;
let root: Context;
let tool: ReturnType<typeof buildApplyPatchTool>;
let exec: ToolRunContext;

const utf8 = (s: string) => Buffer.from(s, "utf8");
const gbkBytes = (s: string) => Buffer.from(iconv.encode(s, "gbk"));
const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** Wrap `body` in the patch envelope the tool's grammar requires. */
function patch(...lines: string[]): string {
  return ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
}

/** One `*** Update File:` operation replacing `from` with `to` in one hunk. */
function update(path: string, from: string, to: string): string[] {
  return [`*** Update File: ${path}`, "@@", `-${from}`, `+${to}`];
}

/**
 * The real parser, loaded through the deployment's own module path.
 *
 * Loaded here, at collection time, rather than in `beforeEach`: `skipIf` below
 * is evaluated while the suites are declared, so the answer has to exist by
 * then. `loadPatchKit` rather than a bare `import` because it turns an absent
 * or unusable optional dependency into `undefined` — the same answer the plugin
 * gets — instead of throwing during collection.
 */
let realKit: PatchKitModule | undefined = await loadPatchKit(() => undefined);

/**
 * `describe` for the suites that drive the tool through the real parser.
 *
 * Skipped rather than failed when the optional dependency is absent: such a
 * checkout has no `apply_patch` to drive, and the suite's contract is about
 * this plugin, not about proving DSH is installed beside it.
 */
const describeWithKit = describe.skipIf(realKit === undefined);

/**
 * Add the `deleteFile` member a newer backend ships.
 *
 * The dev dependencies pin `dsh-fs-local` 0.1.5, which predates `deleteFile`,
 * while every deployment that has `apply_patch` at all has a backend that can
 * delete. Without this stub the delete and move cases returned early and passed
 * without exercising a single line of the code they name — which is how a move
 * that dropped its source encoding stayed green.
 *
 * The shape mirrors the published contract: the optional expected version is a
 * CAS guard, and the outcome carries the removed text as its `before` basis.
 *
 * @param ctx - the context whose filesystem is being extended.
 * @param calls - receives the guard of every removal, for the assertions.
 */
function installDeleteFile(
  ctx: Context,
  calls: Array<{ expected?: { version: string } }>,
): void {
  const fs = ctx.fs as unknown as Record<string, unknown>;
  fs["deleteFile"] = async (
    target: { displayPath: string },
    expected?: { version: string },
  ): Promise<{ before: string | null }> => {
    calls.push({ ...(expected === undefined ? {} : { expected }) });
    if (failDeleteOn !== undefined && target.displayPath.endsWith(failDeleteOn)) {
      throw new FsError(
        `cannot delete "${target.displayPath}": simulated I/O failure`,
        "FS_IO_ERROR",
      );
    }
    if (mutateThenFailOn !== undefined && target.displayPath.endsWith(mutateThenFailOn)) {
      // The publisher's in-place fallback rewrites the target and only THEN
      // fails, so the error cannot say whether the removal landed. Reproducing
      // that shape is the only way to reach `unchanged()`'s "the disk moved"
      // answer.
      await writeFile(target.displayPath, utf8("partially rewritten\n"));
      throw new FsError(
        `cannot delete "${target.displayPath}": simulated I/O failure`,
        "FS_IO_ERROR",
      );
    }
    const before = await readFile(target.displayPath).catch(() => undefined);
    if (expected !== undefined) {
      const info = await ctx.fs.stat(await ctx.fs.resolve(target.displayPath));
      if (info?.version !== expected.version) {
        throw new FsError(
          `cannot delete "${target.displayPath}": file changed since it was read`,
          "FS_STALE_VERSION",
        );
      }
    }
    await rm(target.displayPath, { force: true });
    if (abortAfterDeleteOn !== undefined && target.displayPath.endsWith(abortAfterDeleteOn)) {
      deleteAbort?.abort();
    }
    return { before: before === undefined ? null : before.toString("utf8") };
  };
}

/**
 * The file whose removal must fail, when a test needs a COMMIT-phase failure.
 *
 * The only way to reach `commit`'s catch is a failure after preflight accepted
 * every operation, and the removal is the one step that can be made to fail
 * without also changing the bytes preflight read. A version mismatch would not
 * do: preflight compares versions itself, so it would refuse before any write.
 */
let failDeleteOn: string | undefined;

/**
 * The file whose removal must fail AFTER it has changed on disk.
 *
 * Separate from {@link failDeleteOn} because the two land on opposite sides of
 * `unchanged()`: a failure that leaves the bytes alone is a settled `failed`,
 * while one that moved them cannot be reported as unchanged.
 */
let mutateThenFailOn: string | undefined;

/** The file whose successful removal cancels the call, for the loop-top check. */
let abortAfterDeleteOn: string | undefined;
let deleteAbort: AbortController | undefined;

/** The guard of every removal, in order. */
let deleteCalls: Array<{ expected?: { version: string } }>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fs-encoding-patch-"));
  // Point `$DSH_HOME` at a throwaway directory and drop every config override
  // BEFORE anything reads the config. These files are GBK and UTF-16 and the
  // assertions name their bytes, so a machine that enabled `normalizeToUtf8` —
  // the documented migration setting — would have every write converted to
  // UTF-8 and report "the encoding was not preserved" as mojibake. The
  // environment outranks the config file, so the `DSH_FS_ENCODING_*` keys are
  // cleared too, by prefix rather than by name: a key added later would reopen
  // the same hole. Same isolation as `migration.test.ts`.
  home = await mkdtemp(join(tmpdir(), "fs-encoding-patch-home-"));
  savedHome = process.env["DSH_HOME"];
  process.env["DSH_HOME"] = home;
  savedEnv = {};
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith("DSH_FS_ENCODING_")) continue;
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetConfigCache();
  root = new Context();
  root.provide("sandboxPolicy", {
    defaultMode: "workspace-write",
    resolve: () => ({ mode: "workspace-write", workspaceRoot: dir }),
  });
  new SandboxedFileSystem(root, { cwd: dir, diffBasisMaxBytes: 10 * 1024 * 1024 });
  observationPolicy.apply(root);
  deleteCalls = [];
  failDeleteOn = undefined;
  mutateThenFailOn = undefined;
  abortAfterDeleteOn = undefined;
  deleteAbort = undefined;
  installDeleteFile(root, deleteCalls);
  const sandbox = new EncodingSandbox(root);
  resetPatchKitForTests();
  setPatchKitForTests(realKit);
  if (realKit !== undefined) tool = buildApplyPatchTool(root, sandbox, realKit);
  exec = {
    name: "apply_patch",
    callId: "call-1",
    agent: { session: { id: `s-${Math.random().toString(36).slice(2)}`, header: { cwd: dir } } },
  } as unknown as ToolRunContext;
  clearEncodingState();
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedHome === undefined) delete process.env["DSH_HOME"];
  else process.env["DSH_HOME"] = savedHome;
  resetConfigCache();
  resetPatchKitForTests();
  await rm(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

/** The tool result's model-facing text. */
function textOf(args: unknown, value: unknown): string {
  const fn = tool.output?.render as
    | ((a: unknown, v: unknown) => Array<{ text: string }>)
    | undefined;
  if (fn === undefined) throw new Error("tool has no render");
  return fn(args, value).map((b) => b.text).join("");
}

/**
 * Establish a legacy file's encoding the way the model does: read it once.
 *
 * A file with no BOM cannot be admitted blind — the plugin refuses rather than
 * guess, because a wrong guess would be written back under the wrong encoding.
 * That refusal is shared with `edit`, `write` and `insert`; `apply_patch` is not
 * special-cased around it, so the suite has to take the same first step a model
 * takes.
 *
 * @param path - the file, relative to the test's temp directory.
 * @param encoding - the encoding to name in the re-read.
 */
async function readFirst(path: string, encoding: string): Promise<void> {
  await readFileFromPlugin(root, path, dir, { encodingHint: encoding, exec });
}
describeWithKit("apply_patch: encoding is preserved", () => {
  it("keeps a GBK file's encoding when a hunk changes it", async () => {
    await writeFile(join(dir, "gbk.txt"), gbkBytes("第一行\n中文内容 here\n第三行\n"));
    // The model has to establish the encoding before any write, exactly as for
    // `edit`: a legacy file with no BOM cannot be admitted blind, because a
    // wrong guess would be written back under the wrong encoding.
    await readFirst("gbk.txt", "gbk");

    await tool.execute(
      { input: patch(...update("gbk.txt", "中文内容 here", "替换后的内容 there")) },
      exec,
    );

    const bytes = await readFile(join(dir, "gbk.txt"));
    // Re-decoding as GBK is what proves the bytes are still GBK: a UTF-8 write
    // would round-trip through this decoder as mojibake.
    expect(iconv.decode(bytes, "gbk")).toBe("第一行\n替换后的内容 there\n第三行\n");
    expect(bytes.includes(utf8("替换后的内容").subarray(0, 3))).toBe(false);
  });

  it("keeps a UTF-8 BOM when a hunk changes the file", async () => {
    await writeFile(join(dir, "bom.txt"), Buffer.concat([BOM, utf8("alpha\nbeta\ngamma\n")]));
    await readFirst("bom.txt", "utf8bom");

    await tool.execute({ input: patch(...update("bom.txt", "beta", "BETA")) }, exec);

    const bytes = await readFile(join(dir, "bom.txt"));
    expect(bytes.subarray(0, 3).equals(BOM)).toBe(true);
    expect(bytes.subarray(3).toString("utf8")).toBe("alpha\nBETA\ngamma\n");
  });

  it("keeps a UTF-16LE file's encoding", async () => {
    const body = "one\ntwo\nthree\n";
    const encoded = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from(body, "utf16le"),
    ]);
    await writeFile(join(dir, "u16.txt"), encoded);
    await readFirst("u16.txt", "utf16le");

    await tool.execute({ input: patch(...update("u16.txt", "two", "TWO")) }, exec);

    const bytes = await readFile(join(dir, "u16.txt"));
    expect(bytes.subarray(0, 2).equals(Buffer.from([0xff, 0xfe]))).toBe(true);
    expect(bytes.subarray(2).toString("utf16le")).toBe("one\nTWO\nthree\n");
  });
});

describeWithKit("apply_patch: the two phases", () => {
  it("leaves every file untouched when one hunk does not match", async () => {
    await writeFile(join(dir, "a.txt"), utf8("one\ntwo\n"));
    await writeFile(join(dir, "b.txt"), utf8("three\nfour\n"));
    await readFirst("a.txt", "utf8");
    await readFirst("b.txt", "utf8");

    await expect(
      tool.execute(
        {
          input: patch(
            // This one would succeed on its own.
            ...update("a.txt", "one", "ONE"),
            // This one cannot match anything.
            ...update("b.txt", "not-present", "X"),
          ),
        },
        exec,
      ),
    ).rejects.toThrow(/rejected before any change/i);

    // The whole point: the first operation did NOT land.
    expect((await readFile(join(dir, "a.txt"))).toString("utf8")).toBe("one\ntwo\n");
    expect((await readFile(join(dir, "b.txt"))).toString("utf8")).toBe("three\nfour\n");
  });

  it("rejects a patch whose add targets an existing file", async () => {
    await writeFile(join(dir, "exists.txt"), utf8("here\n"));

    await expect(
      tool.execute({ input: patch("*** Add File: exists.txt", "+new") }, exec),
    ).rejects.toThrow(/already exists/);

    expect((await readFile(join(dir, "exists.txt"))).toString("utf8")).toBe("here\n");
  });

  it("rejects a patch whose delete targets a missing file", async () => {
    await expect(
      tool.execute({ input: patch("*** Delete File: gone.txt") }, exec),
    ).rejects.toThrow(/not found/);
  });

  it("reports an undecodable file as a refusal, not as a bare error", async () => {
    // The encoding failures are not `FsError`s, and the preflight catch used to
    // rethrow anything that was not one. For a single operation that is only a
    // wording difference; for a patch with several it is the difference between
    // "nothing was written" and "something was, and the error does not say
    // which". Preflight is atomic, so the refusal is the truthful answer, and it
    // is the same shape the commit produces for the same error.
    await writeFile(join(dir, "a.txt"), utf8("one\n"));
    await readFirst("a.txt", "utf8");
    // Never read, so its encoding is unknown and admission refuses it.
    await writeFile(join(dir, "gbk.txt"), gbkBytes("中文内容\n"));

    await expect(
      tool.execute(
        {
          input: patch(
            ...update("a.txt", "one", "ONE"),
            ...update("gbk.txt", "中文内容", "替换"),
          ),
        },
        exec,
      ),
    ).rejects.toThrow(/rejected before any change/i);

    // The first operation must NOT have landed: the whole point of reporting a
    // refusal rather than a bare error is that this is what it means.
    expect((await readFile(join(dir, "a.txt"))).toString("utf8")).toBe("one\n");
    expect(iconv.decode(await readFile(join(dir, "gbk.txt")), "gbk")).toBe("中文内容\n");
  });

  it("reports a syntax error without touching anything", async () => {
    await writeFile(join(dir, "a.txt"), utf8("one\n"));

    await expect(tool.execute({ input: "not a patch at all" }, exec)).rejects.toThrow();

    expect((await readFile(join(dir, "a.txt"))).toString("utf8")).toBe("one\n");
  });
});

describeWithKit("apply_patch: the committed result", () => {
  it("applies an add and an update in one patch", async () => {
    await writeFile(join(dir, "edit.txt"), utf8("old\n"));
    await readFirst("edit.txt", "utf8");

    const value = (await tool.execute(
      {
        input: patch(
          "*** Add File: created.txt",
          "+brand new",
          ...update("edit.txt", "old", "new"),
        ),
      },
      exec,
    )) as { operations: Array<{ kind: string; status: string }>; affectedPaths: string[] };

    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual([
      "add:completed",
      "update:completed",
    ]);
    expect((await readFile(join(dir, "created.txt"))).toString("utf8")).toBe("brand new\n");
    expect((await readFile(join(dir, "edit.txt"))).toString("utf8")).toBe("new\n");
  });

  it("deletes a file when the backend can remove one", async () => {
    await writeFile(join(dir, "remove.txt"), utf8("bye\n"));
    await readFirst("remove.txt", "utf8");

    const value = (await tool.execute(
      { input: patch("*** Delete File: remove.txt") },
      exec,
    )) as { operations: Array<{ kind: string; status: string }>; affectedPaths: string[] };

    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual(["delete:completed"]);
    expect(value.affectedPaths).toEqual([join(dir, "remove.txt")]);
    // The removal is guarded by the version preflight read, not unconditional:
    // a file that changed after that read must not be deleted.
    expect(deleteCalls[0]?.expected?.version).toBeDefined();
    await expect(readFile(join(dir, "remove.txt"))).rejects.toThrow();
  });

  it("moves a file, keeping its encoding", async () => {
    await writeFile(join(dir, "src.txt"), gbkBytes("第一行\n第二行\n"));
    await readFirst("src.txt", "gbk");

    await tool.execute(
      {
        input: patch(
          "*** Update File: src.txt",
          "*** Move to: dst.txt",
          "@@",
          "-第二行",
          "+第二行改",
        ),
      },
      exec,
    );

    await expect(readFile(join(dir, "src.txt"))).rejects.toThrow();
    expect(iconv.decode(await readFile(join(dir, "dst.txt")), "gbk")).toBe("第一行\n第二行改\n");
  });

  it("moves a file onto a read destination of another encoding", async () => {
    await writeFile(join(dir, "src.txt"), gbkBytes("第一行\n第二行\n"));
    await writeFile(join(dir, "dst.txt"), utf8("old\n"));
    await readFirst("src.txt", "gbk");
    // The destination has an encoding record of its own, which describes the
    // bytes this move REPLACES rather than the content taking their place. The
    // source's state has to win: encoding from the destination's record writes
    // UTF-8 over a GBK source, and the source is then removed, so those bytes are
    // gone. Both files are read here precisely to create that record.
    await readFirst("dst.txt", "utf8");

    await tool.execute(
      {
        input: patch(
          "*** Update File: src.txt",
          "*** Move to: dst.txt",
          "@@",
          "-第二行",
          "+第二行改",
        ),
      },
      exec,
    );

    await expect(readFile(join(dir, "src.txt"))).rejects.toThrow();
    const bytes = await readFile(join(dir, "dst.txt"));
    expect(iconv.decode(bytes, "gbk")).toBe("第一行\n第二行改\n");
    expect(bytes.includes(utf8("第二行改").subarray(0, 3))).toBe(false);
  });

  it("moves out of a file this patch created, keeping the created encoding", async () => {
    await writeFile(join(dir, "dst.txt"), gbkBytes("旧内容\n"));
    await readFirst("dst.txt", "gbk");

    // The source of the move does not exist on disk: this patch's own `Add File`
    // produced it, so there is no read to derive an encoding from. Left without a
    // state, the move fell through to the DESTINATION's record and wrote the added
    // text as GBK — silently transcoding what the add had just created as UTF-8 —
    // or failed outright on a character GBK cannot hold. A created file is UTF-8
    // with no BOM, and the two-call spelling of the same edit (add, read, move)
    // already produced UTF-8, so the one-call form has to agree with it.
    const value = (await tool.execute(
      {
        input: patch(
          "*** Add File: new.txt",
          "+中文😀",
          "*** Update File: new.txt",
          "*** Move to: dst.txt",
          "@@",
          "-中文😀",
          "+中文😀!",
        ),
      },
      exec,
    )) as { operations: Array<{ kind: string; status: string }> };

    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual([
      "add:completed",
      "move:completed",
    ]);
    const bytes = await readFile(join(dir, "dst.txt"));
    expect(bytes.toString("utf8")).toBe("中文😀!\n");
    // Re-decoding as UTF-8 alone would also pass for ASCII, so the byte prefix is
    // what names the page: e4b8ad is UTF-8 for 「中」 and would be d6d0 under GBK.
    expect([...bytes.subarray(0, 3)]).toEqual([0xe4, 0xb8, 0xad]);
  });

  it("renders a success message naming every completed file", async () => {
    await writeFile(join(dir, "a.txt"), utf8("one\n"));
    await readFirst("a.txt", "utf8");

    const args = { input: patch(...update("a.txt", "one", "ONE")) };
    const value = await tool.execute(args, exec);

    expect(textOf(args, value)).toContain("M a.txt");
  });

  it("reports the changed region in the diff metadata", async () => {
    await writeFile(join(dir, "a.txt"), utf8("one\ntwo\nthree\n"));
    await readFirst("a.txt", "utf8");

    const args = { input: patch(...update("a.txt", "two", "TWO")) };
    const value = (await tool.execute(args, exec)) as Record<string, never>;
    const meta = tool.output.presentationMeta?.(args, value) as
      | { diffs: Array<{ path: string; oldText: string | null; newText: string }> }
      | undefined;

    expect(meta?.diffs).toHaveLength(1);
    // The card carries the canonical process path, matching the built-in: the
    // diff names the file the write actually reached, not the relative spelling
    // the model used.
    expect(meta?.diffs[0]?.path).toBe(join(dir, "a.txt"));
    expect(meta?.diffs[0]?.oldText).toContain("two");
    expect(meta?.diffs[0]?.newText).toContain("TWO");
  });
});

describeWithKit("apply_patch: a commit that stops part-way", () => {
  it("keeps the completed operation and reports the rest as not executed", async () => {
    await writeFile(join(dir, "a.txt"), utf8("one\n"));
    await writeFile(join(dir, "b.txt"), utf8("bye\n"));
    await writeFile(join(dir, "c.txt"), utf8("later\n"));
    await readFirst("a.txt", "utf8");
    await readFirst("b.txt", "utf8");
    await readFirst("c.txt", "utf8");
    // Every operation passes preflight, so this failure happens in `commit` — the
    // only way to reach that catch. Without this case the whole branch was
    // unexercised, and a regression that discarded the completed write (telling
    // the model the file was untouched) would still have been green.
    failDeleteOn = "b.txt";

    const args = {
      input: patch(
        ...update("a.txt", "one", "ONE"),
        "*** Delete File: b.txt",
        "*** Delete File: c.txt",
      ),
    };
    const value = (await tool.execute(args, exec)) as {
      operations: Array<{ kind: string; status: string; code?: string }>;
      affectedPaths: string[];
    };

    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual([
      "update:completed",
      "delete:failed",
      "delete:skipped",
    ]);
    // The first write really landed, and `affectedPaths` names only it: claiming
    // the failed removal as affected would send the model after a file that is
    // still there.
    expect((await readFile(join(dir, "a.txt"))).toString("utf8")).toBe("ONE\n");
    expect(value.affectedPaths).toEqual([join(dir, "a.txt")]);
    expect(await readFile(join(dir, "b.txt")).then(() => true, () => false)).toBe(true);
    // c.txt was never attempted. Reporting it as failed would tell the model a
    // removal it never tried had gone wrong; the render must name it apart.
    expect(await readFile(join(dir, "c.txt")).then(() => true, () => false)).toBe(true);
    const text = textOf(args, value);
    expect(text).toContain("Patch stopped after 1 of 3 operations.");
    expect(text).toContain("Not executed:");
  });

  it("reports a move's destination when only the source removal fails", async () => {
    await writeFile(join(dir, "src.txt"), utf8("alpha\nbeta\n"));
    await readFirst("src.txt", "utf8");
    // The destination is written first and the source removed second, so this is
    // the half-applied state: the destination is on disk and the source is not
    // gone. Reporting only "failed" made the model believe nothing had changed
    // and retry into `cannot overwrite existing <destination>`.
    failDeleteOn = "src.txt";

    const args = {
      input: patch("*** Update File: src.txt", "*** Move to: dst.txt", "@@", "-alpha", "+ALPHA"),
    };
    const value = (await tool.execute(args, exec)) as {
      operations: Array<{ kind: string; status: string; code?: string; changes?: unknown[] }>;
      affectedPaths: string[];
    };

    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual(["move:failed"]);
    expect(value.affectedPaths).toEqual([join(dir, "dst.txt")]);
    expect((await readFile(join(dir, "dst.txt"))).toString("utf8")).toBe("ALPHA\nbeta\n");
    expect(await readFile(join(dir, "src.txt")).then(() => true, () => false)).toBe(true);
    expect(textOf(args, value)).toContain(
      "destination dst.txt was written; source src.txt remains",
    );
  });

  it("reports a cancelled commit as an unknown outcome", async () => {
    await writeFile(join(dir, "a.txt"), utf8("one\ntwo\n"));
    await readFirst("a.txt", "utf8");
    // Cancellation has to arrive INSIDE the commit, after preflight accepted the
    // operation: an already-aborted signal fails preflight instead, and the
    // publisher's checkpoint is then never reached. The hook is the fence's own
    // re-resolve, which `writeFile` calls with the canonical (absolute) path —
    // preflight resolves the relative spelling — so aborting there lands exactly
    // between the commit's cancellation check and the publish.
    //
    // Unlike every other commit failure this one cannot say whether the bytes
    // landed, and reporting it as `failed` would assert the file is unchanged —
    // the one thing the model must not be told here.
    const controller = new AbortController();
    const fs = root.fs as unknown as Record<string, unknown>;
    const resolve = fs["resolve"] as (path: string, opts?: unknown) => Promise<unknown>;
    fs["resolve"] = async (path: string, opts?: unknown) => {
      if (path.endsWith("a.txt") && (await import("node:path")).isAbsolute(path)) {
        controller.abort();
      }
      return resolve.call(root.fs, path, opts);
    };
    const cancelled = { ...exec, signal: controller.signal } as ToolRunContext;

    const args = { input: patch(...update("a.txt", "two", "TWO")) };
    const value = (await tool.execute(args, cancelled)) as {
      operations: Array<{ kind: string; status: string; code?: string; message?: string }>;
    };

    expect(value.operations.map((o) => `${o.kind}:${o.status}:${o.code}`)).toEqual([
      "update:unknown:FS_ABORTED",
    ]);
    expect(value.operations[0]?.message).toContain("re-read the affected files");
    expect((await readFile(join(dir, "a.txt"))).toString("utf8")).toBe("one\ntwo\n");
  });

  it("records an encoding failure against the operation instead of discarding the patch", async () => {
    // The commit's other recorded family: the plugin's own `UnmappableError`.
    // It escapes `writeFile` unchanged (it is not an `FsError`), so a commit that
    // only recognised `FsError` rethrew it out of the whole call — the model then
    // saw a bare error and was never told which operation failed or that the
    // earlier ones had landed.
    await writeFile(join(dir, "a.txt"), utf8("one\n"));
    await writeFile(join(dir, "gbk.txt"), gbkBytes("中文内容\n"));
    await readFirst("a.txt", "utf8");
    await readFirst("gbk.txt", "gbk");

    const args = {
      input: patch(...update("a.txt", "one", "ONE"), ...update("gbk.txt", "中文内容", "中文😀")),
    };
    const value = (await tool.execute(args, exec)) as {
      operations: Array<{ kind: string; status: string; code?: string }>;
      affectedPaths: string[];
    };

    expect(value.operations.map((o) => `${o.kind}:${o.status}:${o.code ?? ""}`)).toEqual([
      "update:completed:",
      "update:failed:UnmappableError",
    ]);
    // The GBK file is untouched — `encodeForSave` refuses before publishing — and
    // the first operation is reported as done rather than silently rolled back.
    expect(iconv.decode(await readFile(join(dir, "gbk.txt")), "gbk")).toBe("中文内容\n");
    expect((await readFile(join(dir, "a.txt"))).toString("utf8")).toBe("ONE\n");
    expect(value.affectedPaths).toEqual([join(dir, "a.txt")]);
  });

  it("reports cancelled when the signal fires between operations", async () => {
    await writeFile(join(dir, "first.txt"), utf8("one\n"));
    await writeFile(join(dir, "second.txt"), utf8("two\n"));
    await readFirst("first.txt", "utf8");
    await readFirst("second.txt", "utf8");
    // Cancellation between operations is the loop-top check, a different branch
    // from the publisher's own checkpoint: the first removal SUCCEEDS, the flag
    // is set on the way into the second iteration, and the second operation is
    // never started. `cancelled` is a required field of the output schema, so a
    // build that broke the flag would report a clean-looking patch that actually
    // stopped early.
    const controller = new AbortController();
    deleteAbort = controller;
    abortAfterDeleteOn = "first.txt";
    const cancelled = { ...exec, signal: controller.signal } as ToolRunContext;

    const args = {
      input: patch("*** Delete File: first.txt", "*** Delete File: second.txt"),
    };
    const value = (await tool.execute(args, cancelled)) as {
      cancelled: boolean;
      operations: Array<{ kind: string; status: string }>;
    };

    expect(value.cancelled).toBe(true);
    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual([
      "delete:completed",
      "delete:skipped",
    ]);
    // The first removal really landed and the second file is still there — the
    // half-applied state the flag exists to report.
    await expect(readFile(join(dir, "first.txt"))).rejects.toThrow();
    expect(await readFile(join(dir, "second.txt")).then(() => true, () => false)).toBe(true);
    expect(textOf(args, value)).toContain("Not executed:");
  });

  it("reports an I/O failure as unknown when the disk changed underneath it", async () => {
    // The publisher is not atomic on its in-place fallbacks (a multiply-linked
    // file, Windows refusing the rename), so a failure part-way through can leave
    // the target rewritten. `unchanged()` is what tells that case apart from a
    // clean failure, and the difference is what the model acts on: "failed" means
    // retry, "unknown" means re-read first.
    await writeFile(join(dir, "moved.txt"), utf8("original\n"));
    await readFirst("moved.txt", "utf8");
    mutateThenFailOn = "moved.txt";

    const args = { input: patch("*** Delete File: moved.txt") };
    const changed = (await tool.execute(args, exec)) as {
      operations: Array<{ status: string; code?: string; message?: string }>;
    };

    // `unknown`, not `failed`: the bytes moved under the removal, so the tool
    // cannot claim the file is unchanged. It is deliberately NOT restated as a
    // preflight refusal either — that would assert nothing had happened.
    expect(changed.operations.map((o) => `${o.status}:${o.code}`)).toEqual([
      "unknown:FS_IO_ERROR",
    ]);
    expect(changed.operations[0]?.message).toContain("re-read the affected files");
    expect(textOf(args, changed)).toContain("Outcome unknown:");

    // The control: the same failure with the bytes left alone is a settled
    // `failed`, and must NOT be dressed up as uncertain.
    await writeFile(join(dir, "intact.txt"), utf8("original\n"));
    await readFirst("intact.txt", "utf8");
    failDeleteOn = "intact.txt";

    const settled = (await tool.execute(
      { input: patch("*** Delete File: intact.txt") },
      exec,
    ).catch((error: unknown) => error)) as Error;

    expect(settled).toBeInstanceOf(Error);
    expect((settled as Error).message).not.toContain("re-read the affected files");
  });
});

describe("apply_patch: the parser is optional", () => {
  it("answers undefined when no parser can be loaded", async () => {
    const { loadPatchKit } = await import("../src/patch-kit.js");
    resetPatchKitForTests();
    // With no injection the loader imports the real package, which this
    // deployment HAS; what is asserted here is only that a failure to import
    // degrades to `undefined` rather than throwing. The unavailable branch is
    // covered by the message it reports.
    const reasons: string[] = [];
    const kit = await loadPatchKit((reason) => reasons.push(reason));
    // Either the package resolved (a DSH installation is present) or the load
    // degraded with a reason — never a throw.
    expect(kit !== undefined || reasons.length === 1).toBe(true);
  });

  it("reports whether the backend can remove a file", () => {
    // This is the gate that keeps the tool uninstalled: a backend without
    // `deleteFile` cannot run a `*** Delete File:` operation, so `apply_patch`
    // must stay the built-in's (and, on such a release, there is no built-in
    // either). Both answers are asserted, because the suite's own backend is
    // extended with the member: the shipped 0.1.5 one answers `false` and the
    // extended one answers `true`, and a gate that always said either would
    // install the tool where it cannot work (or leave it out where it can).
    const bare = new Context();
    bare.provide("sandboxPolicy", {
      defaultMode: "workspace-write",
      resolve: () => ({ mode: "workspace-write", workspaceRoot: dir }),
    });
    new SandboxedFileSystem(bare, { cwd: dir, diffBasisMaxBytes: 10 * 1024 * 1024 });
    expect(new EncodingSandbox(bare).canDelete()).toBe(false);
    expect(new EncodingSandbox(root).canDelete()).toBe(true);
  });
});
