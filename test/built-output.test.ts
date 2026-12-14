/**
 * End-to-end: the shipped `lib/` build, against the real DSH service stack.
 *
 * Every other suite imports `src/`, so a build-only defect — a module that
 * fails to load, an export that `tsc` emitted differently — would pass there and
 * fail in a deployment. This suite imports the BUILT output and drives the tool
 * through the same services the profile mounts.
 *
 * The parser is NOT injected here: this is the one place that proves the real
 * `@deepseek-ai/dsh-fs-patch` resolves from the built plugin's own location,
 * which is the failure mode a profile install would hit first.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import iconv from "iconv-lite";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { Context } from "@deepseek-ai/cordis";
import { SandboxedFileSystem } from "@deepseek-ai/dsh-fs-sandbox";
import * as observationPolicy from "@deepseek-ai/dsh-fs-observation-policy";
import type { ToolRunContext } from "@deepseek-ai/dsh-tools";

/**
 * The BUILT modules, imported by path.
 *
 * `../lib/` rather than `../src/`, so this suite exercises what a deployment
 * actually loads. The imports are dynamic because `lib/` is generated: a
 * checkout that has not run `npm run build` would otherwise fail to typecheck
 * against files that do not exist yet.
 */
/**
 * Import one built module by path.
 *
 * The specifier is a variable so TypeScript does not try to resolve it: the
 * `lib/` modules are generated without colocated `.d.ts` (declarations go to
 * `lib/types`), and `tsconfig.test.json` deliberately excludes `lib`. What this
 * suite proves is that the emitted JavaScript LOADS and runs, which a type
 * cannot.
 *
 * @param specifier - the `../lib/*.js` path to import.
 * @returns the module namespace.
 */
const load = (specifier: string): Promise<Record<string, unknown>> =>
  import(/* @vite-ignore */ specifier) as Promise<Record<string, unknown>>;

/** The repository root, one level above this suite. */
const ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * The mtime of one path, or `undefined` when it is not there.
 *
 * @param path - the path to stat.
 * @returns its mtime in milliseconds, or `undefined`.
 */
async function mtimeOf(path: string): Promise<number | undefined> {
  return (await stat(path).catch(() => undefined))?.mtimeMs;
}

/**
 * Why `lib/` is not a build of the current `src/`, or `undefined` when it is.
 *
 * Compared per module — the `.js` `tsc` emits for each `src/*.ts` — rather than
 * by directory: `tsc` never deletes the output of a source file that has since
 * been removed, and a leftover module would otherwise pin this check to a build
 * that no `npm run build` can produce.
 *
 * @returns the reason, or `undefined` when the build is current.
 */
async function staleBuildReason(): Promise<string | undefined> {
  const names = await readdir(join(ROOT, "src")).catch(() => undefined);
  if (names === undefined || names.length === 0) return "src/ could not be listed";
  const stale: string[] = [];
  for (const name of names.filter((entry) => entry.endsWith(".ts"))) {
    const source = await mtimeOf(join(ROOT, "src", name));
    const emitted = await mtimeOf(join(ROOT, "lib", name.replace(/\.ts$/, ".js")));
    if (source === undefined) continue;
    if (emitted === undefined) {
      stale.push(`${name} has no emitted module`);
    } else if (emitted < source) {
      stale.push(`${name} is newer than its emitted module`);
    }
  }
  return stale.length === 0
    ? undefined
    : `lib/ is not a build of the current src/: ${stale.slice(0, 3).join(", ")}` +
        `${stale.length > 3 ? ` and ${stale.length - 3} more` : ""}`;
}

/**
 * Build `lib/` when it is missing or stale, and fail when it still is.
 *
 * This suite runs the EMITTED modules, so a stale `lib/` turns it into a green
 * light for code that is no longer in the repository: every assertion below then
 * describes a previous revision, and a defect introduced after that build passes
 * unmentioned.
 *
 * Built here rather than from a `pretest` script because `npm test` is not the
 * only entry point: a filtered run is normally spelled `vitest run <file>`,
 * which skips npm lifecycle scripts entirely and would reach the stale build.
 */
async function ensureFreshBuild(): Promise<void> {
  const reason = await staleBuildReason();
  if (reason === undefined) return;
  const instruction =
    "test/built-output.test.ts runs the emitted modules and needs a build of the current src/";
  await new Promise<void>((resolve, reject) => {
    execFile(
      process.execPath,
      [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", "tsconfig.json"],
      { cwd: ROOT },
      (error) =>
        error === null
          ? resolve()
          : reject(
              new Error(`${instruction}, but \`npm run build\` failed: ${error.message}`),
            ),
    );
  });
  const remaining = await staleBuildReason();
  if (remaining !== undefined) {
    throw new Error(`${instruction}, but ${remaining}. Run \`npm run build\` and re-run.`);
  }
}

const loadBuilt = async (): Promise<{
  EncodingSandbox: new (ctx: Context) => { canDelete(): boolean };
  buildApplyPatchTool: (
    ctx: Context,
    sandbox: unknown,
    kit: unknown,
  ) => { execute(args: unknown, exec: unknown): Promise<unknown> };
  loadPatchKit: (
    onUnavailable: (reason: string) => void,
  ) => Promise<unknown | undefined>;
  resetPatchKitForTests: () => void;
}> => {
  const [sandboxMod, toolMod, kitMod] = await Promise.all([
    load("../lib/sandbox.js"),
    load("../lib/tool-apply-patch.js"),
    load("../lib/patch-kit.js"),
  ]);
  return {
    EncodingSandbox: sandboxMod["EncodingSandbox"] as new (
      ctx: Context,
    ) => { canDelete(): boolean },
    buildApplyPatchTool: toolMod["buildApplyPatchTool"] as (
      ctx: Context,
      sandbox: unknown,
      kit: unknown,
    ) => { execute(args: unknown, exec: unknown): Promise<unknown> },
    loadPatchKit: kitMod["loadPatchKit"] as (
      onUnavailable: (reason: string) => void,
    ) => Promise<unknown | undefined>,
    resetPatchKitForTests: kitMod["resetPatchKitForTests"] as () => void,
  };
};

let dir: string;
/** A throwaway `$DSH_HOME`, so the effective config is the test's, not the developer's. */
let home: string;
let savedHome: string | undefined;
let savedEnv: Record<string, string | undefined>;
/**
 * `lib/config.js`'s cache, which is a DIFFERENT module instance from `src/`'s.
 *
 * This suite loads the emitted modules by path, so `src/config.ts` is not on its
 * import graph at all: clearing that module's memo would leave the built copy
 * holding the configuration it read on its first call. Looked up here, after
 * `ensureFreshBuild`, because the file only exists once `lib/` has been built.
 */
let resetBuiltConfigCache: () => void;

// Before anything is imported: a stale build would make every assertion below
// describe code that is no longer in the repository.
beforeAll(async () => {
  await ensureFreshBuild();
  resetBuiltConfigCache = (await load("../lib/config.js"))["resetConfigCache"] as () => void;
}, 120_000);

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "fs-encoding-built-"));
  // Point `$DSH_HOME` at a throwaway directory and drop every config override
  // BEFORE the built plugin reads the config. The cases below name GBK bytes,
  // so a machine that enabled `normalizeToUtf8` — the documented migration
  // setting — would have each write converted to UTF-8 and report "the encoding
  // was not preserved" as mojibake. The environment outranks the config file, so
  // the `DSH_FS_ENCODING_*` keys are cleared too, by prefix rather than by name:
  // a key added later would reopen the same hole. Same isolation as
  // `migration.test.ts`.
  home = await mkdtemp(join(tmpdir(), "fs-encoding-built-home-"));
  savedHome = process.env["DSH_HOME"];
  process.env["DSH_HOME"] = home;
  savedEnv = {};
  for (const key of Object.keys(process.env)) {
    if (!key.startsWith("DSH_FS_ENCODING_")) continue;
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  resetBuiltConfigCache();
});

afterEach(async () => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  if (savedHome === undefined) delete process.env["DSH_HOME"];
  else process.env["DSH_HOME"] = savedHome;
  resetBuiltConfigCache();
  await rm(dir, { recursive: true, force: true });
  await rm(home, { recursive: true, force: true });
});

/**
 * The built tool, wired to the services a profile mounts.
 *
 * The backend is extended with `deleteFile` the way `test/tool-apply-patch.test.ts`
 * extends it: the pinned `dsh-fs-local` predates that member, so without the stub
 * every move and delete fails at the removal — after the destination was already
 * written — and a case that names those operations would assert on a deployment
 * shape the tool refuses to install into (`EncodingSandbox.canDelete`).
 *
 * @param sessionId - the session id the observation policy keys its state by.
 * @param mountPolicy - whether to mount the observation policy. Without it the
 *   `fs/*-intent` events have no listener, so the guards they would supply are
 *   `undefined` and whatever still reaches the backend came from the CALLER.
 *   That is what makes the caller-supplied versions observable.
 * @returns the tool, its execution, the plugin's own `read`, and the guards the
 *   backend was handed.
 */
async function openBuilt(
  sessionId: string,
  mountPolicy = true,
): Promise<{
  tool: { execute(args: unknown, exec: unknown): Promise<unknown> };
  exec: ToolRunContext;
  read: (path: string, encoding: string) => Promise<unknown>;
  /** The guard of every removal, in order. */
  deleteCalls: Array<{ expected?: { version: string } }>;
  /** The context the tool runs against, for a caller-supplied write gate. */
  root: Context;
}> {
  const built = await loadBuilt();
  built.resetPatchKitForTests();
  const kit = await built.loadPatchKit(() => undefined);
  if (kit === undefined) throw new Error("the real patch parser did not load");

  const root = new Context();
  root.provide("sandboxPolicy", {
    defaultMode: "workspace-write",
    resolve: () => ({ mode: "workspace-write", workspaceRoot: dir }),
  });
  new SandboxedFileSystem(root, { cwd: dir, diffBasisMaxBytes: 10 * 1024 * 1024 });
  if (mountPolicy) observationPolicy.apply(root);

  const deleteCalls: Array<{ expected?: { version: string } }> = [];
  const fs = root.fs as unknown as Record<string, unknown>;
  fs["deleteFile"] = async (
    target: { displayPath: string },
    expected?: { version: string },
  ) => {
    deleteCalls.push({ ...(expected === undefined ? {} : { expected }) });
    const before = await readFile(target.displayPath).catch(() => undefined);
    await rm(target.displayPath, { force: true });
    return { before: before === undefined ? null : before.toString("utf8") };
  };

  const exec = {
    name: "apply_patch",
    callId: "c1",
    signal: new AbortController().signal,
    agent: { session: { id: sessionId, header: { cwd: dir } } },
  } as unknown as ToolRunContext;

  const readPlugin = (await load("../lib/io.js"))["readFile"] as (
    ctx: Context,
    path: string,
    cwd: string,
    opts: unknown,
  ) => Promise<unknown>;

  return {
    tool: built.buildApplyPatchTool(root, new built.EncodingSandbox(root), kit),
    exec,
    read: (path, encoding) => readPlugin(root, path, dir, { encodingHint: encoding, exec }),
    deleteCalls,
    root,
  };
}

describe("the built plugin", () => {
  it("resolves the real patch parser from its own location", async () => {
    const built = await loadBuilt();
    built.resetPatchKitForTests();
    const reasons: string[] = [];
    const kit = await built.loadPatchKit((reason) => reasons.push(reason));

    // This is the assertion that matters for a profile install: the package is
    // an optional dependency of THIS plugin, and npm does not hoist the copy
    // that `dsh-tool-fs` carries, so a missing declaration shows up here as
    // `undefined` plus a reason.
    expect(reasons).toEqual([]);
    expect(kit).toBeDefined();
  });

  it("patches a GBK file through the built output", async () => {
    const built = await loadBuilt();
    built.resetPatchKitForTests();
    const kit = await built.loadPatchKit(() => undefined);
    expect(kit).toBeDefined();

    const root = new Context();
    root.provide("sandboxPolicy", {
      defaultMode: "workspace-write",
      resolve: () => ({ mode: "workspace-write", workspaceRoot: dir }),
    });
    new SandboxedFileSystem(root, { cwd: dir, diffBasisMaxBytes: 10 * 1024 * 1024 });
    observationPolicy.apply(root);

    const sandbox = new built.EncodingSandbox(root);
    const tool = built.buildApplyPatchTool(root, sandbox, kit);
    const exec = {
      name: "apply_patch",
      callId: "c1",
      signal: new AbortController().signal,
      agent: { session: { id: "built-1", header: { cwd: dir } } },
    } as unknown as ToolRunContext;

    await writeFile(join(dir, "gbk.txt"), iconv.encode("第一行\n中文内容\n第三行\n", "gbk"));
    // Establish the encoding the way the model does; a BOM-less legacy file
    // cannot be admitted blind.
    const readPlugin = (await load("../lib/io.js"))["readFile"] as (
      ctx: Context,
      path: string,
      cwd: string,
      opts: unknown,
    ) => Promise<unknown>;
    await readPlugin(root, "gbk.txt", dir, { encodingHint: "gbk", exec });

    await tool.execute(
      {
        input:
          "*** Begin Patch\n*** Update File: gbk.txt\n@@\n-中文内容\n+替换内容\n*** End Patch",
      },
      exec,
    );

    const bytes = await readFile(join(dir, "gbk.txt"));
    expect(iconv.decode(bytes, "gbk")).toBe("第一行\n替换内容\n第三行\n");
  });

  it("moves onto a destination this session has read", async () => {
    const { tool, exec, read } = await openBuilt("built-move");
    await writeFile(join(dir, "src.txt"), iconv.encode("第一行\n第二行\n", "gbk"));
    await writeFile(join(dir, "dst.txt"), iconv.encode("旧内容\n", "gbk"));
    await read("src.txt", "gbk");
    // Reading the destination is what makes the move an overwrite of a file the
    // session has SEEN, which `fs/write-intent` answers `replaceIfVersion` for.
    // The distinction is the whole case: a destination never read answers
    // `createIfAbsent`, and refusing THAT one is correct.
    await read("dst.txt", "gbk");

    const value = (await tool.execute(
      {
        input:
          "*** Begin Patch\n*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-第二行\n+第二行改\n*** End Patch",
      },
      exec,
    )) as { operations: Array<{ kind: string; status: string }>; affectedPaths: string[] };

    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual(["move:completed"]);
    expect(value.affectedPaths).toEqual([join(dir, "dst.txt"), join(dir, "src.txt")]);
    await expect(readFile(join(dir, "src.txt"))).rejects.toThrow();
    expect(iconv.decode(await readFile(join(dir, "dst.txt")), "gbk")).toBe("第一行\n第二行改\n");
  });

  it("still refuses a destination this session has not read", async () => {
    const { tool, exec, read } = await openBuilt("built-move-blind");
    await writeFile(join(dir, "src.txt"), iconv.encode("第一行\n第二行\n", "gbk"));
    await writeFile(join(dir, "dst.txt"), iconv.encode("旧内容\n", "gbk"));
    await read("src.txt", "gbk");

    // The other half of the dispatch: with the destination unseen the answer is
    // `createIfAbsent`, and overwriting it blind must stay refused. Without this
    // case a regression that let every move overwrite would still pass above.
    await expect(
      tool.execute(
        {
          input:
            "*** Begin Patch\n*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-第二行\n+第二行改\n*** End Patch",
        },
        exec,
      ),
    ).rejects.toThrow(/without reading it first/);

    expect(iconv.decode(await readFile(join(dir, "dst.txt")), "gbk")).toBe("旧内容\n");
    expect(iconv.decode(await readFile(join(dir, "src.txt")), "gbk")).toBe("第一行\n第二行\n");
  });

  it("keeps a legacy source's encoding when a move creates the destination", async () => {
    const { tool, exec, read } = await openBuilt("built-rename");
    await writeFile(join(dir, "src.txt"), iconv.encode("第一行\n第二行\n", "gbk"));
    await read("src.txt", "gbk");

    // The destination does not exist and was never read, so the session holds no
    // encoding record for it: `inheritState` is the ONLY thing that can make the
    // written bytes GBK.
    const value = (await tool.execute(
      {
        input:
          "*** Begin Patch\n*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-第二行\n+第二行改\n*** End Patch",
      },
      exec,
    )) as { operations: Array<{ kind: string; status: string }> };

    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual(["move:completed"]);
    const bytes = await readFile(join(dir, "dst.txt"));
    expect(iconv.decode(bytes, "gbk")).toBe("第一行\n第二行改\n");
    // Re-decoding as GBK alone would also pass if the file had been written as
    // UTF-8 and happened to round-trip; the byte prefix is what names the page
    // the text actually landed in. 0xb5 0xda is GBK for 「第」.
    expect([...bytes.subarray(0, 2)]).toEqual([0xb5, 0xda]);
  });

  it("guards a removal with the version preflight observed", async () => {
    // No observation policy: `fs/delete-intent` then has no listener, so the
    // version the backend receives can only be the one the CALLER carried from
    // preflight. With the policy mounted its own answer would supply the guard
    // and a build that dropped `targetVersion` would still look correct.
    const { tool, exec, read, deleteCalls } = await openBuilt("built-delete", false);
    await writeFile(join(dir, "gone.txt"), iconv.encode("甲\n乙\n", "gbk"));
    await read("gone.txt", "gbk");

    const value = (await tool.execute(
      { input: "*** Begin Patch\n*** Delete File: gone.txt\n*** End Patch" },
      exec,
    )) as { operations: Array<{ kind: string; status: string }> };

    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual(["delete:completed"]);
    expect(deleteCalls[0]?.expected?.version).toBeDefined();
    await expect(readFile(join(dir, "gone.txt"))).rejects.toThrow();
  });

  it("reuses the destination version preflight observed instead of asking the gate twice", async () => {
    const { tool, exec, read, root } = await openBuilt("built-move-guard", false);
    await writeFile(join(dir, "src.txt"), iconv.encode("甲\n乙\n", "gbk"));
    await writeFile(join(dir, "dst.txt"), iconv.encode("旧\n", "gbk"));
    await read("src.txt", "gbk");
    await read("dst.txt", "gbk");

    // With no policy mounted this listener is the only writer of
    // `fs/write-intent`. It answers correctly ONCE — preflight's own consultation
    // — and a version that can never match every time after. A commit that
    // carried preflight's answer never asks again and completes; a commit that
    // dropped `destinationVersion` asks a second time and is refused. The count
    // alone would not do: preflight legitimately consults the gate.
    const version = (await root.fs.stat(await root.fs.resolve(join(dir, "dst.txt"))))?.version;
    expect(version).toBeDefined();
    let consultations = 0;
    root.on(
      "fs/write-intent" as never,
      (() =>
        ++consultations === 1
          ? { kind: "replaceIfVersion", version }
          : { kind: "replaceIfVersion", version: "0:0:0:0:0" }) as never,
    );

    const value = (await tool.execute(
      {
        input:
          "*** Begin Patch\n*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-乙\n+乙改\n*** End Patch",
      },
      exec,
    )) as { operations: Array<{ kind: string; status: string }> };

    expect(value.operations.map((o) => `${o.kind}:${o.status}`)).toEqual(["move:completed"]);
    expect(consultations).toBe(1);
    expect(iconv.decode(await readFile(join(dir, "dst.txt")), "gbk")).toBe("甲\n乙改\n");
  });

  it("reports an existing undecodable file as already present, not as a decode failure", async () => {
    const { tool, exec } = await openBuilt("built-add");
    // These bytes decode under no supported page, so the plugin's own `read`
    // refuses them. Presence is a stat fact, so the refusal must name the
    // collision; deciding it by whether the bytes decoded reports `E_NOT_TEXT`
    // instead, and the remedy that error names — re-read with a candidate
    // encoding — cannot make an add succeed. A file that merely CONTAINS a NUL
    // cannot tell the two paths apart: it decodes fine, so both report the
    // collision.
    const bytes = Buffer.from([0x81, 0x30, 0x81, 0x30]);
    await writeFile(join(dir, "binary.bin"), bytes);

    await expect(
      tool.execute(
        { input: "*** Begin Patch\n*** Add File: binary.bin\n+x\n*** End Patch" },
        exec,
      ),
    ).rejects.toThrow(/already exists/);

    expect([...(await readFile(join(dir, "binary.bin")))]).toEqual([...bytes]);
  });

  it("refuses to delete a file that changed after this session read it", async () => {
    // The policy IS mounted here, unlike the case above: the staleness answer
    // this refuses on comes from `fs/delete-intent`, and with no listener the
    // guard is `undefined`, so the comparison is skipped and the removal
    // proceeds. That is the other half of the delete guard — carrying the
    // version to the backend is not enough, preflight has to compare it first.
    const { tool, exec, read } = await openBuilt("built-delete-stale");
    await writeFile(join(dir, "gone.txt"), iconv.encode("原始\n", "gbk"));
    await read("gone.txt", "gbk");
    // A different write between the session's read and the patch. The version
    // the policy holds is now stale, and removing the file would discard content
    // this session never saw.
    await writeFile(join(dir, "gone.txt"), iconv.encode("别人改的\n", "gbk"));

    await expect(
      tool.execute(
        { input: "*** Begin Patch\n*** Delete File: gone.txt\n*** End Patch" },
        exec,
      ),
    ).rejects.toThrow(/file changed since it was read/);

    expect(iconv.decode(await readFile(join(dir, "gone.txt")), "gbk")).toBe("别人改的\n");
  });

  it("refuses to move onto a destination that changed after this session read it", async () => {
    // The `replaceIfVersion` half of the move's destination dispatch. The case
    // that refuses an unseen destination proves the CREATE half; this one proves
    // the guard that compares the version the policy observed against what is on
    // disk. Without it a move silently overwrites content this session never saw.
    const { tool, exec, read } = await openBuilt("built-move-stale");
    await writeFile(join(dir, "src.txt"), iconv.encode("第一行\n第二行\n", "gbk"));
    await writeFile(join(dir, "dst.txt"), iconv.encode("旧\n", "gbk"));
    await read("src.txt", "gbk");
    await read("dst.txt", "gbk");
    await writeFile(join(dir, "dst.txt"), iconv.encode("别人改的内容\n", "gbk"));

    await expect(
      tool.execute(
        {
          input:
            "*** Begin Patch\n*** Update File: src.txt\n*** Move to: dst.txt\n@@\n-第二行\n+第二行改\n*** End Patch",
        },
        exec,
      ),
    ).rejects.toThrow(/file changed since it was read/);

    // Both sides intact: the destination kept the external write, the source was
    // not removed. A build that skipped the comparison reports `move:completed`
    // and loses the external content permanently.
    expect(iconv.decode(await readFile(join(dir, "dst.txt")), "gbk")).toBe("别人改的内容\n");
    expect(iconv.decode(await readFile(join(dir, "src.txt")), "gbk")).toBe("第一行\n第二行\n");
  });
});
