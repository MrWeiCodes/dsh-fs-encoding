/**
 * The encoding-governed `apply_patch` tool.
 *
 * Contract-compatible with the built-in: same `input` argument, same
 * `*** Begin Patch` grammar, same two-phase semantics (a rejected patch changes
 * nothing; a commit that starts runs in order, stops at the first failure, and is
 * not rolled back), same canonical output value, and the same `card: "diff"`
 * presentation. The difference is entirely in the storage path: every file is
 * read and written under its recorded encoding, so a patch that touches a GBK
 * file leaves it a GBK file, and a UTF-8 file with a BOM keeps its BOM.
 *
 * The built-in is UTF-8-only by construction — its preflight calls
 * `ctx.fs.readText`, which is strict UTF-8, and its writes go through
 * `patchText` / `writeText` / `deleteFile`, none of which know about encodings.
 * Measured: it refuses a GBK file outright with `FS_NOT_TEXT`, and it silently
 * strips the BOM from a UTF-8 file it edits.
 *
 * @module dsh-fs-encoding/tool-apply-patch
 */

import type { Context } from "@deepseek-ai/cordis";
import { FsError } from "@deepseek-ai/dsh-fs";
import type { FsInfo, FsTarget, FsVersion } from "@deepseek-ai/dsh-fs";
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";
import type { PatchHunk, PatchOperation } from "./patch-kit.js";
import type { SandboxExecutionPolicy } from "@deepseek-ai/dsh-sandbox";
import { computeHunkDiffs } from "./diff-hunks.js";
import { DecodeError, UnmappableError, type FileEncodingState } from "./encoding-state.js";
import { readFile, writeFile } from "./io.js";
import { detectEnding, toLF } from "./line-endings.js";
import type { PatchKitModule } from "./patch-kit.js";
import { APPLY_PATCH_DESCRIPTION } from "./prompts.js";
import type { EncodingSandbox, FsEscalationArgs } from "./sandbox.js";
import { resolveWorkspace } from "./workspace-context.js";

/**
 * A filesystem refusal carrying a code the installed `dsh-fs` may not declare.
 *
 * `FS_PATCH_MISMATCH` and `FS_SAME_TARGET` arrived with the patch API in
 * 0.2.2-alpha.3, and `PATCH_SYMLINK_SOURCE` is the patch tool's own code rather
 * than a filesystem one — none of the three is in the `FsErrorCode` union of the
 * dev dependencies this plugin compiles against. The codes still have to travel
 * verbatim, because a caller that branches on them (and the model, which reads
 * them) is talking about the same vocabulary the built-in uses.
 */
class PatchRefusal extends FsError {
  constructor(message: string, code: string) {
    super(message, code as FsError["code"]);
  }
}

/** The `PATCH_SYMLINK_SOURCE` code, kept apart because it is not a filesystem one. */
const PATCH_SYMLINK_SOURCE = "PATCH_SYMLINK_SOURCE";

/** The `FS_PATCH_MISMATCH` code, absent from the older `FsErrorCode` union. */
const FS_PATCH_MISMATCH = "FS_PATCH_MISMATCH";

/** The `FS_SAME_TARGET` code, absent from the older `FsErrorCode` union. */
const FS_SAME_TARGET = "FS_SAME_TARGET";

/** One changed file, in the shape the diff card reads back out of the metadata. */
interface PatchChange {
  path: string;
  before: string | null;
  after: string | null;
}

/** One planned operation and what became of it. */
interface OperationOutcome {
  index: number;
  kind: "add" | "update" | "delete" | "move";
  path: string;
  destination?: string;
  patchLine: number;
  status: "completed" | "failed" | "unknown" | "skipped";
  code?: string;
  message?: string;
  hunkLine?: number;
  changes?: PatchChange[];
}

/** The canonical result value, matching the built-in's schema field for field. */
interface PatchValue {
  phase: "commit";
  cancelled: boolean;
  affectedPaths: string[];
  operations: OperationOutcome[];
}

/**
 * One operation with its paths already resolved.
 *
 * `content` is the decoded, LF-normalized text the operation will produce — the
 * preflight writes it here so the commit phase never re-reads a file. That is
 * what keeps the two phases consistent when one patch touches the same file
 * twice.
 */
interface Planned {
  record: {
    index: number;
    kind: OperationOutcome["kind"];
    path: string;
    destination?: string;
    patchLine: number;
  };
  /** Absolute target the operation reads or removes. */
  target: FsTarget;
  /** Resolved destination, for a move. */
  destination?: FsTarget;
  /** The text to publish for an add or an update, LF-normalized and BOM-free. */
  content?: string;
  /** Hunks for an update or a move, already applied into `content`. */
  hunks?: readonly PatchHunk[];
  /** The text the operation replaced, for the diff card. */
  before?: string | null;
  /**
   * The text a move's destination held, when it replaced an existing file.
   *
   * Separate from {@link before}, which is the SOURCE's text: a move has two
   * sides and they are different files. Carrying the destination's own text is
   * what keeps the diff card from showing an existing file as a creation. Absent
   * means the destination was absent, or its bytes could not be decoded — the
   * same `null` basis the built-in reports.
   */
  destinationBefore?: string;
  /**
   * The version preflight observed for `target`, used as the commit's guard.
   *
   * Preflight is the read that establishes freshness here: the hunk was matched
   * against these exact bytes, so the write must fail if the file moved since.
   * Carrying it is also what keeps the commit from consulting `fs/edit-intent`,
   * which a preflight read deliberately does not satisfy.
   */
  targetVersion?: FsVersion | undefined;
  /**
   * The version preflight observed for a move's destination, used as its guard.
   *
   * The destination is written by its own `writeFile` call, which would
   * otherwise ask `fs/write-intent` a second time — after preflight already
   * compared that answer against the bytes it read. Carrying the version makes
   * the commit fail if the destination changed in between, which is the same
   * check, taken once.
   */
  destinationVersion?: FsVersion | undefined;
  /**
   * The encoding state preflight read the source under, carried to the commit.
   *
   * A move publishes the source's text at the destination and removes the
   * source, so the destination has to be written in the encoding the source was
   * read in. Without this the destination is a new file, and a new file is UTF-8
   * with LF — which silently transcodes every legacy source a move touches.
   */
  sourceState?: FileEncodingState | undefined;
}

/** A refusal found before any byte was written. */
interface Refusal {
  operation: Planned["record"];
  failure: { code: string; message: string; hunkLine?: number };
}

/**
 * What the patch has established about one path so far.
 *
 * The text is what a later operation is matched against; the state is the
 * encoding that text is destined to be written in. Both have to travel
 * together: a move whose source was produced by an earlier operation in the
 * same patch has no on-disk encoding to read, and re-deriving one from the
 * destination would fall back to the new-file default.
 */
interface SimulatedFile {
  /** The text the patch established for this path, or `null` when it is gone. */
  text: string | null;
  /** The encoding state that text was read or written under. */
  state?: FileEncodingState | undefined;
}

/** The outcome of running one patch: a syntax failure, a pre-write refusal, or the committed value. */
type RunResult =
  | { phase: "syntax"; code: string; message: string }
  | { phase: "refusal"; refusals: Refusal[] }
  | { phase: "commit"; value: PatchValue };

/** Parse and validate the tool arguments. */
function parseArgs(args: Record<string, unknown>): { patch: string } {
  const input = args["input"];
  if (typeof input !== "string" || input.length === 0) {
    throw new Error('[E_BAD_PAYLOAD] apply_patch: "input" must be a non-empty string.');
  }
  return { patch: input };
}

/**
 * Whether a target is one this plugin may publish to.
 *
 * A delete or a move must not silently follow a symlink: `resolve` already
 * followed it, so removing the resolved target would remove whatever the link
 * pointed at, which is not what the patch said. The built-in refuses the same
 * case with `PATCH_SYMLINK_SOURCE`, and the code is kept so a caller that
 * retries on it behaves identically here.
 */
async function symlinkSource(
  ctx: Context,
  path: string,
  cwd: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const info = await ctx.fs.lstat(
    path,
    { cwd, ...(signal === undefined ? {} : { signal }) },
    signal,
  );
  return info?.type === "symlink";
}

/**
 * Build the encoding-governed `apply_patch` tool.
 *
 * @param ctx - the plugin's host context.
 * @param sandbox - the fence and `fs/*` event gate.
 * @param kit - the loaded patch parser.
 */
export function buildApplyPatchTool(
  ctx: Context,
  sandbox: EncodingSandbox,
  kit: PatchKitModule,
) {
  return defineTool({
    name: "apply_patch",
    description: APPLY_PATCH_DESCRIPTION,
    parameters: {
      input: {
        type: "string",
        required: true,
        description:
          "Patch text: start with *** Begin Patch and end with *** End Patch. " +
          "Use *** Add File: path with + lines; *** Update File: path, optionally " +
          "followed by *** Move to: path, with @@ or @@ context and space-prefixed " +
          "context, + added, or - removed lines; *** End of File anchors the last hunk " +
          "to the file end. Use *** Delete File: path to delete. Paths are relative to " +
          "the Session working directory.",
      },
      ...(sandbox.escalationModes.length > 0 ? sandbox.schemaFields() : {}),
    },
    output: {
      schema: {
        type: "object",
        additionalProperties: false,
        properties: {
          phase: { type: "string", const: "commit", required: true },
          cancelled: { type: "boolean", required: true },
          operations: {
            type: "array",
            required: true,
            items: {
              type: "object",
              additionalProperties: false,
              properties: {
                index: { type: "integer", required: true },
                kind: {
                  type: "string",
                  enum: ["add", "update", "delete", "move"],
                  required: true,
                },
                path: { type: "string", required: true },
                destination: { type: "string" },
                patchLine: { type: "integer", required: true },
                status: {
                  type: "string",
                  enum: ["completed", "failed", "unknown", "skipped"],
                  required: true,
                },
                code: { type: "string" },
                message: { type: "string" },
                hunkLine: { type: "integer" },
                changes: {
                  type: "array",
                  items: {
                    type: "object",
                    additionalProperties: false,
                    properties: {
                      path: { type: "string", required: true },
                      before: {
                        required: true,
                        oneOf: [{ type: "string" }, { type: "null" }],
                      },
                      after: {
                        required: true,
                        oneOf: [{ type: "string" }, { type: "null" }],
                      },
                    },
                  },
                },
              },
            },
          },
          affectedPaths: {
            type: "array",
            items: { type: "string" },
            required: true,
          },
        },
      },
      render: (_args, value) => [
        { type: "text" as const, text: renderPatch(value as PatchValue) },
      ],
      presentationMeta: (_args, value) => patchPresentationMeta(value as PatchValue),
    },
    async execute(args, exec: ToolExecution) {
      const input = parseArgs((args ?? {}) as Record<string, unknown>);
      const cwd = await resolveWorkspace(ctx, exec);
      const policy = await sandbox.resolvePolicy(
        "apply_patch",
        (args ?? {}) as FsEscalationArgs,
        exec,
      );

      let run: RunResult;
      try {
        run = await executePatch(ctx, sandbox, kit, exec, policy, cwd, input.patch);
      } catch (error) {
        if (error instanceof DecodeError || error instanceof UnmappableError) {
          throw new Error(error.message);
        }
        throw sandbox.mapError(error, policy);
      }

      if (run.phase === "syntax") {
        // The parser's message IS the diagnostic; wrapping it in the refusal
        // format would prepend a fabricated operation line (`update ` with an
        // empty path and the constant "patch line 1") that points the model at
        // the wrong line and claims a whole-patch check that never ran.
        throw new PatchRefusal(run.message, run.code);
      }
      if (run.phase === "refusal") {
        const first = run.refusals[0]!;
        const lines = run.refusals.map(
          ({ operation, failure }) =>
            `- operation ${operation.index + 1} (${operation.kind} ${operation.path}, ` +
            `patch line ${operation.patchLine}): ${failure.message}`,
        );
        // The first refusal's code, which is the same choice the built-in makes.
        throw new PatchRefusal(
          `Patch rejected before any change (${run.refusals.length} problem` +
            `${run.refusals.length === 1 ? "" : "s"}):\n${lines.join("\n")}`,
          first.failure.code,
        );
      }
      return run.value;
    },
  });
}

/**
 * Plan, preflight, then commit one patch.
 *
 * The two phases are not an optimisation — they are the contract the tool
 * description states, and the built-in implements it the same way. Preflight
 * resolves every path, reads every file it will touch, and applies every hunk in
 * memory; ANY refusal there means nothing on disk changes. Only a patch that
 * preflights clean is committed, and the commit itself stops at the first
 * failure without rolling back.
 *
 * @param ctx - the plugin's host context.
 * @param sandbox - the fence and `fs/*` event gate.
 * @param kit - the loaded patch parser.
 * @param exec - the calling execution.
 * @param policy - the resolved sandbox policy.
 * @param cwd - the session's current directory.
 * @param patch - the raw patch text.
 * @returns the refusals, or the committed value.
 */
async function executePatch(
  ctx: Context,
  sandbox: EncodingSandbox,
  kit: PatchKitModule,
  exec: ToolExecution,
  policy: SandboxExecutionPolicy | undefined,
  cwd: string,
  patch: string,
): Promise<RunResult> {
  let operations: readonly PatchOperation[];
  try {
    operations = kit.parsePatch(patch);
  } catch (error) {
    if (error instanceof kit.PatchParseError) {
      // A syntax failure is not a preflight refusal: nothing was planned, so
      // there is no operation to name. The parser's own message already carries
      // the real patch line and reason, and the built-in surfaces it verbatim.
      return { phase: "syntax", code: "PATCH_SYNTAX", message: error.message };
    }
    throw error;
  }

  const planned: Planned[] = [];
  const refusals: Refusal[] = [];
  // Simulated state, keyed by canonical target key, so a patch that touches one
  // file twice has its second operation checked against the first one's result
  // rather than against what is still on disk. This is the whole reason
  // preflight exists; without it a two-hunk patch could pass preflight and fail
  // at commit on the second operation.
  const simulated = new Map<string, SimulatedFile>();

  for (const [index, operation] of operations.entries()) {
    const record = {
      index,
      kind: operation.kind,
      path: operation.path,
      patchLine: operation.lineNumber,
      ...(operation.kind === "update" && operation.moveTo !== undefined
        ? { destination: operation.moveTo, kind: "move" as const }
        : {}),
    };
    try {
      const one = await planOne(ctx, sandbox, kit, exec, cwd, operation, record, simulated);
      planned.push(one.planned);
    } catch (error) {
      // The same two families the commit records: filesystem refusals and the
      // plugin's own encoding failures. The encoding pair is not an `FsError`,
      // and letting it escape here reported it as a bare error — which, for a
      // patch with several operations, cannot say whether anything was written.
      // Preflight is atomic, so the answer is always "nothing", and a refusal is
      // what states that; a bare error leaves the model guessing between "the
      // whole patch was rejected" and "it stopped part-way with earlier
      // operations already on disk".
      if (!isRecordedFailure(error)) throw error;
      refusals.push({
        operation: record,
        failure: {
          code: error instanceof FsError ? error.code : codeOfEncodingFailure(error),
          message: error.message,
          ...(hunkLineOf(error) === undefined ? {} : { hunkLine: hunkLineOf(error)! }),
        },
      });
    }
  }

  if (refusals.length > 0) return { phase: "refusal", refusals };

  const value = await commit(ctx, sandbox, exec, policy, planned);
  // A commit whose FIRST operation failed without recording any change, and whose
  // successors were never started, is indistinguishable on disk from a patch that
  // never ran — so it rejects like a preflight refusal. That is what the built-in
  // does, and it is what puts the failure's code (a sandbox denial, a stale
  // version, a missing encoding record) on `result.error` instead of returning a
  // success value whose `code` no caller looks at. A later failure keeps the
  // value: earlier operations did land, and the model has to be told.
  const [first, ...rest] = value.operations;
  if (
    first?.status === "failed" &&
    (first.changes ?? []).length === 0 &&
    rest.every((outcome) => outcome.status === "skipped")
  ) {
    return { phase: "refusal", refusals: [refusalOf(first)] };
  }
  return { phase: "commit", value };
}

/**
 * Restate a recorded operation failure as a preflight-style refusal.
 *
 * The rendering is shared with {@link executePatch}'s own refusals, so a
 * first-operation failure and a preflight refusal reach the model in the same
 * shape with the same code — which is the whole point of rejecting here.
 *
 * @param outcome - the failed first operation.
 * @returns the refusal to report.
 */
function refusalOf(outcome: OperationOutcome): Refusal {
  return {
    operation: {
      index: outcome.index,
      kind: outcome.kind,
      path: outcome.path,
      ...(outcome.destination === undefined ? {} : { destination: outcome.destination }),
      patchLine: outcome.patchLine,
    },
    failure: {
      code: outcome.code ?? "FS_IO_ERROR",
      message: outcome.message ?? "",
      ...(outcome.hunkLine === undefined ? {} : { hunkLine: outcome.hunkLine }),
    },
  };
}

/**
 * The refusal for a target that changed after this session read it.
 *
 * One constructor for all three preflight comparisons (a delete's source, an
 * update's source, a move's destination), because the message is the model's
 * only instruction for getting out of the state: repeating the same patch cannot
 * help, since the session's observation is still the stale version and the
 * comparison fails identically. Only a re-read moves that observation forward,
 * so the remedy is stated — the same sentence `io.ts` and `sandbox.ts` append to
 * `FS_STALE_VERSION`, and the built-in's own `remediateFsError` wording.
 *
 * The verb is the caller's, not `kind`'s: a move refuses through the verb of the
 * half that failed ("write" for the destination), matching the wording the same
 * code carries on the plain write path.
 *
 * @param verb - the operation named in the message ("delete", "patch", "write").
 * @param displayPath - the target that moved on.
 * @returns the error to throw.
 */
function staleVersionRefusal(verb: string, displayPath: string): FsError {
  return new FsError(
    `cannot ${verb} "${displayPath}": file changed since it was read. ` +
      `The content on disk is no longer the one this session saw, so re-read the ` +
      `file to pick up the current content, then retry.`,
    "FS_STALE_VERSION",
  );
}

/**
 * The patch line of a hunk mismatch, when the error carries one.
 *
 * `applyHunks` reports the failing hunk by its patch line, and the built-in
 * surfaces it both in the message and as a separate `hunkLine` field. Recovering
 * it from the message keeps this plugin's error path identical without threading
 * a second return channel through every caller.
 */
function hunkLineOf(error: Error): number | undefined {
  const match = /hunk at patch line (\d+)/.exec(error.message);
  return match === null ? undefined : Number(match[1]);
}

/**
 * Resolve one operation and simulate it against the patch's own accumulated state.
 *
 * @param ctx - the plugin's host context.
 * @param sandbox - the fence and `fs/*` event gate.
 * @param kit - the loaded patch parser.
 * @param exec - the calling execution.
 * @param cwd - the session's current directory.
 * @param operation - the parsed operation.
 * @param record - the outcome record this operation will be reported under.
 * @param simulated - the patch's own view of every touched path so far.
 * @returns the planned operation, ready to commit.
 * @throws {FsError} any refusal the operation would hit.
 */
async function planOne(
  ctx: Context,
  sandbox: EncodingSandbox,
  kit: PatchKitModule,
  exec: ToolExecution,
  cwd: string,
  operation: PatchOperation,
  record: Planned["record"],
  simulated: Map<string, SimulatedFile>,
): Promise<{ planned: Planned }> {
  const signal = exec.signal;
  const resolveOpts = { cwd, ...(signal === undefined ? {} : { signal }) };

  const target = await ctx.fs.resolve(operation.path, resolveOpts);
  const targetKey = keyOfTarget(target);

  if (operation.kind === "add") {
    // Presence is a stat question, not a read question. Deciding it by whether
    // the bytes decode made an existing file that this plugin cannot decode
    // (a legacy code page, a binary, one over `maxFileBytes`) report the decode
    // failure instead of "already exists" — and the remedy that message names
    // (change the encoding, raise the cap) cannot make an add succeed.
    const existing = simulated.has(targetKey)
      ? simulated.get(targetKey)!.text !== null
      : (await statTarget(ctx, target, signal)) !== undefined;
    if (existing) {
      throw new FsError(
        `cannot add "${target.displayPath}": file already exists`,
        "FS_NOT_OBSERVED",
      );
    }
    const content = operation.content;
    // The new file's encoding state, established here rather than left absent.
    // A later operation in the same patch can take this text as its SOURCE — a
    // move out of the file just added — and the destination then has to be
    // written in the encoding this text was created under. Leaving `state`
    // undefined made that move fall through to whatever record the destination
    // itself held (or to the UTF-8 new-file default), so the add's own bytes
    // were silently transcoded by the move that followed it, or the move failed
    // outright on a character the destination's page could not hold. A file
    // created with no encoding named is UTF-8 with no BOM, and its line ending
    // is the one its content actually carries — the same rule `writeFile`
    // records for a created file.
    const createdState: FileEncodingState = {
      encoding: "utf8",
      hasBOM: false,
      lineEnding: detectEnding(content),
      version: undefined,
      decided: "utf8",
    };
    simulated.set(targetKey, { text: content, state: createdState });
    return {
      planned: {
        record,
        target,
        content,
        before: null,
      },
    };
  }

  if (operation.kind === "delete") {
    if (await symlinkSource(ctx, operation.path, cwd, signal)) {
      throw new PatchRefusal(
        `cannot delete "${target.displayPath}": path is a symbolic link — operate on its ` +
          `target path instead`,
        PATCH_SYMLINK_SOURCE,
      );
    }
    const touched = simulated.has(targetKey);
    // A delete removes a path; it never needs the bytes. Reading them here would
    // make removal depend on decoding, which a binary file cannot satisfy and an
    // over-limit one cannot either — while the built-in's preflight only stats
    // the target. So the decision below is stat + gate only, and the read that
    // follows is a best-effort BASIS for the diff card, never a precondition.
    if (touched) {
      const text = simulated.get(targetKey)!.text;
      if (text === null) {
        throw new FsError(`cannot delete "${target.displayPath}": not found`, "FS_NOT_FOUND");
      }
      simulated.set(targetKey, { text: null });
      return { planned: { record, target, before: text } };
    }
    const info = await ctx.fs.stat(target, signal);
    if (info === undefined) {
      throw new FsError(`cannot delete "${target.displayPath}": not found`, "FS_NOT_FOUND");
    }
    if (info.type !== "file") {
      throw new FsError(
        `cannot patch "${target.displayPath}": not a regular file`,
        "FS_NOT_REGULAR_FILE",
      );
    }
    // The gate answers "may this session remove it at all?" — a file that was
    // never read is refused, exactly as the built-in's preflight refuses it.
    // Asked after the stat so a genuinely missing file reports "not found"
    // rather than a read-before-write complaint, and compared against the
    // version just observed so a file changed since the model's own read is
    // refused instead of silently removed.
    const guard = await sandbox.takeDeleteIntent(target, exec);
    if (guard !== undefined && guard.version !== info.version) {
      throw staleVersionRefusal("delete", target.displayPath);
    }
    // Only now, and only for the card. The gate above already admitted the
    // removal, so a read that cannot decode (a binary file), exceeds the limit,
    // or loses a race must not turn an admitted removal into a refusal — it only
    // costs the preview. The commit then falls back to the removal's own
    // `before`, which is the built-in's basis for the same files.
    //
    // Read at all because the removal's basis is raw UTF-8: showing it for a GBK
    // file would put mojibake in the diff card, and the decoded text is only
    // available here, before the bytes are gone.
    //
    // Cancellation is the one failure that is NOT absorbed: the signal says this
    // call must stop, not that a basis is unavailable.
    let preview: string | undefined;
    try {
      preview = (await readCurrentText(ctx, target, cwd, exec))?.text;
    } catch (error) {
      if (exec.signal?.aborted === true) throw error;
    }
    simulated.set(targetKey, { text: null });
    return {
      planned: {
        record,
        target,
        ...(preview === undefined ? {} : { before: preview }),
        targetVersion: info.version,
      },
    };
  }

  // update / move: read, apply hunks, and record the result.
  if (operation.kind === "update" && operation.moveTo !== undefined) {
    if (await symlinkSource(ctx, operation.path, cwd, signal)) {
      throw new PatchRefusal(
        `cannot move "${target.displayPath}": path is a symbolic link — operate on its ` +
          `target path instead`,
        PATCH_SYMLINK_SOURCE,
      );
    }
  }

  // The edit gate, asked the way the built-in's preflight asks it: a file this
  // session never read is refused rather than rewritten. Asked after the read,
  // so a genuinely missing file reports "not found" rather than a
  // read-before-write complaint — the more actionable of the two. Only for a
  // path read from disk in this call: a path the patch itself already touched
  // was observed by that earlier operation, whose own gate covered it.
  const touched = simulated.has(targetKey);

  const read = touched
    ? { text: simulated.get(targetKey)!.text, version: undefined, state: undefined }
    : await readCurrentText(ctx, target, cwd, exec);
  const current = read?.text;
  if (current === null || current === undefined) {
    throw new FsError(`cannot patch "${target.displayPath}": not found`, "FS_NOT_FOUND");
  }
  // The gate answers "may this session rewrite it at all?" — a file that was
  // never read is refused, exactly as the built-in's preflight refuses it — and
  // the version it returns is the one the model's own read observed, so a file
  // that changed since then is refused rather than rewritten from a stale basis.
  // Same rule as the delete branch above, and as the built-in's `source()`.
  if (!touched) {
    const intent = await sandbox.takeEditIntent(target, exec);
    if (intent !== undefined && intent.version !== read?.version) {
      throw staleVersionRefusal("patch", target.displayPath);
    }
  }

  // The version guard only exists for a path read from disk in THIS call. A path
  // whose text came from the patch's own simulation has no on-disk version to
  // match — it was already written by an earlier operation in the same patch —
  // so no guard is taken and the earlier operation's own guard covered it.
  const readVersion: FsVersion | undefined = touched ? undefined : (read?.version ?? undefined);
  // The encoding the patch's text is destined for, from the read that produced
  // it or from the operation that wrote it earlier in this patch.
  const sourceState = touched ? simulated.get(targetKey)!.state : read?.state;

  // A NUL byte means the bytes are not text, and re-encoding them would destroy
  // whatever they are. The check cannot live in `readCurrentText`: a delete only
  // reads content for its diff basis, so refusing there would forbid deleting a
  // binary file the built-in happily removes. It belongs here, where the text is
  // about to be rewritten — the same place, and the same rule, as the built-in's
  // preflight.
  //
  // Gated on `!touched` to match that preflight exactly: it checks the NUL only
  // on the read that brings the text in from disk, not on text an earlier
  // operation in the same patch produced. A file whose bytes this patch itself
  // built is this patch's own business; a file read from disk is not.
  if (!touched && current.includes("\0")) {
    throw new FsError(`cannot patch "${target.displayPath}": binary file`, "FS_NOT_TEXT");
  }

  const applied = kit.applyHunks(current, operation.hunks);
  if (!applied.ok) {
    const first = applied.failure.pattern.slice(0, 1).join("");
    const characters = Array.from(first);
    const preview =
      characters.length > 80 ? `${characters.slice(0, 80).join("")}…` : first;
    throw new PatchRefusal(
      `cannot patch "${target.displayPath}": hunk at patch line ` +
        `${applied.failure.hunkLineNumber} (${applied.failure.stage}) does not match — ${preview}`,
      FS_PATCH_MISMATCH,
    );
  }

  simulated.set(targetKey, { text: applied.after, state: sourceState });

  if (operation.moveTo === undefined) {
    return {
      planned: {
        record,
        target,
        content: applied.after,
        hunks: operation.hunks,
        before: current,
        ...(readVersion === undefined ? {} : { targetVersion: readVersion }),
      },
    };
  }

  const destination = await ctx.fs.resolve(operation.moveTo, resolveOpts);
  const destinationKey = keyOfTarget(destination);
  if (destinationKey === targetKey) {
    throw new PatchRefusal(
      `cannot move "${target.displayPath}" to itself`,
      FS_SAME_TARGET,
    );
  }
  // The destination guard, dispatched the way the built-in's preflight dispatches
  // it: `fs/write-intent` answers `createIfAbsent` for a path this session never
  // read and `replaceIfVersion` for one it did, and the two answers mean opposite
  // things about an existing file. Deciding by "did the bytes decode to text"
  // made the second answer unreachable — an observed destination was refused as
  // if it had never been read, so a move the built-in performs could not be
  // expressed here at all — and made a destination that cannot be decoded report
  // its decode error instead of this refusal.
  //
  // Presence comes from `stat`, never from the read: the read is what fails on a
  // file whose encoding is unknown or whose size is over the cap, and neither
  // failure is an answer to "does this path exist?".
  const destinationTouched = simulated.has(destinationKey);
  const destinationInfo = destinationTouched
    ? undefined
    : await statTarget(ctx, destination, signal);
  if (!destinationTouched) {
    const intent = await sandbox.takeWriteIntent(destination, exec);
    if (intent?.kind === "createIfAbsent" && destinationInfo !== undefined) {
      throw new FsError(
        `cannot overwrite existing "${destination.displayPath}" without reading it first`,
        "FS_NOT_OBSERVED",
      );
    }
    if (
      intent?.kind === "replaceIfVersion" &&
      (destinationInfo === undefined || destinationInfo.version !== intent.version)
    ) {
      throw staleVersionRefusal("write", destination.displayPath);
    }
  }
  // The text this move replaces, for the diff card. Best effort, for the reason
  // the delete branch gives: the destination was admitted above, so a basis that
  // cannot be decoded (binary, over the limit) must cost the preview, not the
  // move. Cancellation is still not absorbed.
  //
  // Only the card: the commit deliberately passes no `previousText`, because a
  // move has no undo point — see the reasoning at that call.
  //
  // A destination an earlier operation in this patch produced has no disk bytes
  // to read; its basis is that operation's own result, which is the same text
  // this move is about to replace.
  let destinationBefore: string | undefined;
  if (destinationTouched) {
    destinationBefore = simulated.get(destinationKey)!.text ?? undefined;
  } else if (destinationInfo !== undefined) {
    try {
      destinationBefore = (await readCurrentText(ctx, destination, cwd, exec))?.text;
    } catch (error) {
      if (exec.signal?.aborted === true) throw error;
    }
  }
  // The destination inherits the source's encoding: this text is the source's
  // content, so it must land as the source's bytes. Recorded in the simulation
  // as well, so a later operation in the same patch that reads the destination
  // re-encodes under the same state instead of the new-file default.
  simulated.set(destinationKey, { text: applied.after, state: sourceState });
  simulated.set(targetKey, { text: null });
  return {
    planned: {
      record,
      target,
      destination,
      content: applied.after,
      hunks: operation.hunks,
      before: current,
      ...(destinationBefore === undefined ? {} : { destinationBefore }),
      // The destination's freshness was compared above against the bytes this
      // read observed, so the commit re-checks the same version rather than
      // asking the gate a second time.
      ...(destinationInfo === undefined ? {} : { destinationVersion: destinationInfo.version }),
      // The source guard covers BOTH halves of a move: the destination is
      // written from text derived from the source at this version, and the
      // source is then removed. Without it a source edited between preflight
      // and commit loses that edit on both sides — the destination gets the
      // stale text and the source is deleted unconditionally.
      ...(readVersion === undefined ? {} : { targetVersion: readVersion }),
      ...(sourceState === undefined ? {} : { sourceState }),
    },
  };
}

/** The canonical key a target is identified by, matching `io.ts`. */
function keyOfTarget(target: FsTarget): string {
  const key = (target as unknown as { targetKey?: unknown }).targetKey;
  return typeof key === "string" ? key : target.displayPath;
}

/**
 * The stat of a target, with the "not a regular file" rule applied.
 *
 * Presence and type are both stat facts, and neither may be inferred from a
 * read: a read fails on a file this plugin cannot decode (a legacy code page
 * with no hint, a binary) or one over `maxFileBytes`, and both failures would
 * otherwise be reported in place of the answer the caller actually needs.
 *
 * @param ctx - the plugin's host context.
 * @param target - the resolved target.
 * @param signal - cancellation.
 * @returns the metadata, or `undefined` when the target is absent.
 * @throws {FsError} `FS_NOT_REGULAR_FILE` when it is not a regular file.
 */
async function statTarget(
  ctx: Context,
  target: FsTarget,
  signal: AbortSignal | undefined,
): Promise<FsInfo | undefined> {
  const info = await ctx.fs.stat(target, signal);
  if (info === undefined) return undefined;
  if (info.type !== "file") {
    throw new FsError(
      `cannot patch "${target.displayPath}": not a regular file`,
      "FS_NOT_REGULAR_FILE",
    );
  }
  return info;
}

/**
 * The LF-normalized text of a target, or `null` when it is absent.
 *
 * Reads through the plugin's own path so the file is decoded under its recorded
 * encoding and the encoding memo learns it. `observe: false` is deliberate: a
 * preflight read must not satisfy the read-before-write gate on the model's
 * behalf, but `recordState` stays on, because the encoding this read derives is
 * exactly what the commit phase will re-encode with — and it must come from the
 * bytes the patch was matched against.
 *
 * @param ctx - the plugin's host context.
 * @param target - the resolved target.
 * @param cwd - the session's current directory, for the read's own resolution
 *   fallback (the resolved `target` is passed through, so this only matters if
 *   the backend re-resolves).
 * @param signal - cancellation.
 * @returns the text, or `null` for an absent file.
 */
async function readCurrentText(
  ctx: Context,
  target: FsTarget,
  cwd: string,
  exec: ToolExecution,
): Promise<{ text: string; version: FsVersion | undefined; state: FileEncodingState } | null> {
  const signal = exec.signal;
  const info = await statTarget(ctx, target, signal);
  if (info === undefined) return null;
  const outcome = await readFile(ctx, target.displayPath, cwd, {
    ...(signal === undefined ? {} : { signal }),
    // The session is what keys the encoding memo. Without it this read looks in
    // a different bucket than the model's own `read`, so a GBK file the model
    // already established would be re-admitted from scratch and refused — and
    // the commit would then encode under a different state than the one the
    // hunks were matched against.
    exec,
    observe: false,
    target,
  });
  return { text: toLF(outcome.text), version: info.version, state: outcome.state };
}

/**
 * The versions an operation is about to disturb, taken before it starts.
 *
 * The byte publisher is atomic on its normal path but NOT on two others: a
 * multiply-linked file is written in place, and Windows falls back to an
 * in-place write when the rename is refused. A failure part-way through either
 * leaves the target truncated or half rewritten — so the error alone cannot say
 * whether the file changed. These snapshots are what settle that question
 * afterwards, exactly as the built-in's `unchanged()` does.
 */
interface BeforeTarget {
  target: FsTarget;
  version: FsVersion | undefined;
}

/**
 * Whether every target still carries the version observed before the operation.
 *
 * A failure here means the operation DID change something the outcome does not
 * describe, which is the one thing the model must not be told otherwise about:
 * retrying a half-applied write is safe only after re-reading it.
 *
 * @param ctx - the plugin's host context.
 * @param before - the versions taken before the operation started.
 * @returns whether the disk is unchanged, so an error can be reported as final.
 */
async function unchanged(ctx: Context, before: readonly BeforeTarget[]): Promise<boolean> {
  try {
    for (const entry of before) {
      const after = await ctx.fs.stat(entry.target);
      if (after?.version !== entry.version) return false;
    }
    return true;
  } catch {
    // A stat that cannot answer leaves the question open, and "open" must not be
    // reported as "unchanged": the model would retry onto a file it believes is
    // untouched.
    return false;
  }
}

/**
 * Publish every planned operation in order, stopping at the first failure.
 *
 * No rollback: an operation that already completed stays completed, which is
 * what the tool description promises and what the model is told when a patch
 * stops part-way.
 *
 * @param ctx - the plugin's host context.
 * @param sandbox - the fence and `fs/*` event gate.
 * @param exec - the calling execution.
 * @param policy - the resolved sandbox policy.
 * @param planned - the operations preflight accepted.
 * @returns the canonical value.
 */
async function commit(
  ctx: Context,
  sandbox: EncodingSandbox,
  exec: ToolExecution,
  policy: SandboxExecutionPolicy | undefined,
  planned: readonly Planned[],
): Promise<PatchValue> {
  const outcomes: OperationOutcome[] = planned.map((one) => ({
    ...one.record,
    status: "skipped",
  }));
  let cancelled = false;

  for (const [index, one] of planned.entries()) {
    if (exec.signal?.aborted === true) {
      cancelled = true;
      break;
    }
    const outcome = outcomes[index]!;
    // The destination of a move is recorded here, BEFORE the source is removed.
    // The two effects are separate and the second one can fail — a source held
    // open on Windows, a source deleted since preflight — and when it does the
    // destination is already on disk. Reporting it only after the removal
    // succeeded made a failed move look like no change at all, so the model
    // retried into `cannot overwrite existing <destination>` with no way out.
    let destinationChange: PatchChange | undefined;
    // Whether the publish step was entered at all. A refusal raised by the fence
    // or the guard happens before anything is written, so it must stay `failed`
    // even when the versions below have not been compared yet.
    let started = false;
    let before: BeforeTarget[] = [];
    try {
      before = await Promise.all(
        mutationTargets(one).map(async (target) => ({
          target,
          version: (await ctx.fs.stat(target, exec.signal))?.version,
        })),
      );
      if (one.record.kind === "delete") {
        started = true;
        const removed = await sandbox.removeFile(one.target, exec, policy, one.targetVersion);
        outcome.status = "completed";
        // The diff basis is the text preflight decoded under the file's recorded
        // encoding when it could read one — that is the encoding-aware answer,
        // and the backend's basis is raw UTF-8 and would show mojibake for the
        // legacy files this plugin exists for. The backend's own basis is the
        // fallback: it is what the built-in publishes, and it is the only one
        // available when preflight declined to read (binary, over the limit).
        outcome.changes = [
          {
            path: one.target.displayPath,
            before: one.before ?? removed.before ?? null,
            after: null,
          },
        ];
        continue;
      }

      if (one.record.kind === "move" && one.destination !== undefined) {
        await sandbox.checkedTarget(one.target, policy);
        // The destination carries text derived from the source, so the source's
        // freshness is confirmed BEFORE anything is published: a source edited
        // between preflight and commit must not have that edit dropped from
        // both sides — the destination would get the stale text and the source
        // would then be removed.
        if (one.targetVersion !== undefined) {
          await sandbox.assertVersion(one.target, one.targetVersion, exec, "move");
        }
        // The destination is written through the plugin's own path so it is
        // encoded like any other save; the source is then removed separately
        // rather than through `moveFile`, which cannot re-encode. The source's
        // encoding state travels with the content, or the destination would be
        // created as UTF-8/LF and the move would transcode the file it replaces.
        //
        // Deliberately no `previousText`, and therefore no undo point on the
        // destination: an undo restores one file, while this operation changes
        // two. Reverting the destination to what it held before the move would
        // leave the source's text nowhere — the source is removed below — and
        // report that loss as a successful undo. `inheritState` states the same
        // contract.
        started = true;
        await writeFile(
          ctx,
          sandbox,
          {
            target: one.destination,
            content: one.content ?? "",
            exec,
            policy,
            ...(one.sourceState === undefined ? {} : { inheritState: one.sourceState }),
            // Preflight compared the destination's version against the bytes it
            // read there, so the commit re-checks that same version instead of
            // asking `fs/write-intent` a second time.
            ...(one.destinationVersion === undefined
              ? {}
              : { expectedVersion: one.destinationVersion }),
          },
          "write",
        );
        destinationChange = {
          path: one.destination.displayPath,
          before: one.destinationBefore ?? null,
          after: one.content ?? "",
        };
        await sandbox.removeFile(one.target, exec, policy, one.targetVersion);
        outcome.status = "completed";
        outcome.changes = [
          destinationChange,
          { path: one.target.displayPath, before: one.before ?? null, after: null },
        ];
        continue;
      }

      started = true;
      await writeFile(
        ctx,
        sandbox,
        {
          target: one.target,
          content: one.content ?? "",
          exec,
          policy,
          ...(one.before === undefined || one.before === null
            ? {}
            : { previousText: one.before }),
          // Preflight is this call's read: the hunks were matched against the
          // bytes at this version, so the write fails if the file moved since.
          // Passing it also keeps the commit from consulting `fs/edit-intent`,
          // which a preflight read deliberately does not satisfy.
          ...(one.targetVersion === undefined ? {} : { expectedVersion: one.targetVersion }),
        },
        "write",
      );
      outcome.status = "completed";
      outcome.changes = [
        {
          path: one.target.displayPath,
          before: one.before ?? null,
          after: one.content ?? "",
        },
      ];
    } catch (error) {
      // Two families reach this point as recordable failures, and both must be
      // recorded rather than rethrown: the filesystem refusals (`FsError`, which
      // now includes the errno failures `writeFile` classifies), and the plugin's
      // own encoders' `UnmappableError` / `DecodeError` — a character the target
      // encoding cannot represent, or an encoding that turns out to be unusable.
      // The encoding pair escapes `writeFile` unchanged, and the built-in never
      // sees them because its encoding happens inside the backend. Letting any of
      // them propagate out of the whole commit discarded the operations that had
      // already completed and told the model the file was unchanged, which was
      // false.
      if (!isRecordedFailure(error)) throw error;
      const mapped = error instanceof FsError ? sandbox.mapError(error, policy) : error;
      if (!isRecordedFailure(mapped)) throw error;
      const code = mapped instanceof FsError ? mapped.code : codeOfEncodingFailure(mapped);
      // Only `FS_IO_ERROR` is settled by comparing versions, and only when this
      // outcome has not already described what changed. Every other code names a
      // reason that is already final: a stale version, a sandbox denial, a
      // missing observation, and the two encoding refusals all happen BEFORE the
      // bytes are touched (or are refused by a guard that compared them), so
      // their disk state is known — and `FS_STALE_VERSION` would defeat the
      // comparison anyway, since "the file moved" is exactly what it reports.
      //
      // `FS_ABORTED` is uncertain regardless of what was recorded, because a
      // cancelled request may still have been in flight: an interrupted removal
      // cannot say whether the source is gone, and an aborted stat cannot settle
      // it.
      //
      // `destinationChange` narrows it further: a move that published its
      // destination and then failed to remove the source is the case that makes
      // the difference. The half-applied state is fully known, so reporting it as
      // uncertain would replace the built-in's precise diagnosis with a demand to
      // re-read a file whose state is not in doubt. The built-in gets this for
      // free by handling `sourceDeleted: false` outside its catch; this plugin
      // removes the source through the same catch, so the recorded change is the
      // equivalent guard.
      const uncertain =
        started &&
        (code === "FS_ABORTED" ||
          (code === "FS_IO_ERROR" &&
            destinationChange === undefined &&
            !(await unchanged(ctx, before))));
      outcome.status = uncertain ? "unknown" : "failed";
      outcome.code = code;
      outcome.message = uncertain
        ? `${mapped.message} — re-read the affected files before retrying`
        : mapped.message;
      // A move whose destination landed keeps that change even though the
      // operation failed: the file IS on disk, and hiding it is what made the
      // model believe nothing had changed.
      if (destinationChange !== undefined) outcome.changes = [destinationChange];
      break;
    }
  }

  return {
    phase: "commit",
    cancelled,
    // Every recorded change counts, not only those of completed operations: a
    // failed move's destination is a real write, and leaving it out of
    // `affectedPaths` hid it from the caller.
    affectedPaths: [
      ...new Set(outcomes.flatMap((outcome) => (outcome.changes ?? []).map((change) => change.path))),
    ],
    operations: outcomes,
  };
}

/**
 * Every target an operation can disturb, destination first for a move.
 *
 * A move has two effects — the destination is published and the source is
 * removed — and either can be the one that landed. Snapshotting both is what
 * lets {@link unchanged} answer the question for the whole operation rather
 * than for whichever half the failure happened to name.
 *
 * @param one - the planned operation.
 * @returns the targets whose versions the uncertainty check compares.
 */
function mutationTargets(one: Planned): FsTarget[] {
  return one.record.kind === "move" && one.destination !== undefined
    ? [one.destination, one.target]
    : [one.target];
}

/** Whether the commit did not finish every operation. */
function patchStopped(value: PatchValue): boolean {
  return value.cancelled || value.operations.some((operation) => operation.status !== "completed");
}

/**
 * Whether an error is one the commit records against an operation.
 *
 * Three kinds reach this point: the filesystem refusals the tool already speaks
 * in, and the two encoding failures the plugin's own writers raise. Anything
 * else is a defect and must not be dressed up as an operation result.
 *
 * @param error - the thrown value.
 * @returns whether it belongs in an outcome.
 */
function isRecordedFailure(
  error: unknown,
): error is FsError | UnmappableError | DecodeError {
  return error instanceof FsError || error instanceof UnmappableError || error instanceof DecodeError;
}

/**
 * The stable code for an encoding failure.
 *
 * `DecodeError` already carries the code the read path publishes; the
 * unmappable one does not, and the name is what `tool-write` reports for it.
 *
 * @param error - the encoding failure.
 * @returns its model-facing code.
 */
function codeOfEncodingFailure(error: UnmappableError | DecodeError): string {
  return error instanceof DecodeError ? error.code : error.name;
}

/** The completed operations as `A` / `M` / `D` lines. */
function completedLines(operations: readonly OperationOutcome[]): string[] {
  return (["add", "update", "delete"] as const).flatMap((kind) =>
    operations
      .filter(
        (operation) =>
          operation.status === "completed" &&
          (operation.kind === "move" ? "update" : operation.kind) === kind,
      )
      .map(
        (operation) =>
          `${kind === "add" ? "A" : kind === "delete" ? "D" : "M"} ${
            operation.destination ?? operation.path
          }`,
      ),
  );
}

/**
 * Render the result for the model.
 *
 * Byte-identical in shape to the built-in's, because the model reads both and
 * must not have to learn two vocabularies for the same tool.
 */
function renderPatch(value: PatchValue): string {
  if (!patchStopped(value)) {
    return value.operations.length === 0
      ? "Success. No operations in patch."
      : ["Success. Updated the following files:", ...completedLines(value.operations)].join("\n");
  }
  const completed = value.operations.filter(
    (operation) => operation.status === "completed",
  ).length;
  const lines = [`Patch stopped after ${completed} of ${value.operations.length} operations.`];
  if (completed > 0) lines.push("Completed:", ...completedLines(value.operations));
  for (const [status, title] of [
    ["failed", "Failed:"],
    ["unknown", "Outcome unknown:"],
    ["skipped", "Not executed:"],
  ] as const) {
    const operations = value.operations.filter((operation) => operation.status === status);
    if (operations.length === 0) continue;
    lines.push(title);
    for (const operation of operations) {
      const label = `- operation ${operation.index + 1} (${operation.kind} ${operation.path}`;
      if (status === "skipped") {
        lines.push(`${label})`);
        continue;
      }
      const destination =
        operation.destination === undefined ? "" : ` -> ${operation.destination}`;
      lines.push(
        `${label}${destination}, patch line ${operation.patchLine}): ${operation.message}`,
      );
      // A move that published its destination and then failed to remove the
      // source is a real, half-applied change: the destination exists and the
      // source is still there. Saying only "failed" made the model believe the
      // disk was untouched and retry into `cannot overwrite existing`.
      if (status === "failed" && operation.kind === "move" && operation.changes?.length) {
        lines.push(
          `  destination ${operation.destination} was written; source ${operation.path} remains`,
        );
      }
    }
  }
  return lines.join("\n");
}

/**
 * The diff metadata the client card reads.
 *
 * A creation stores no diff (there is no before-text to compare against), and a
 * removal stores the whole former text as removed — both matching the built-in,
 * because `diffsFromMeta` in the client narrows this exact shape.
 */
function patchPresentationMeta(value: PatchValue): {
  diffs: Array<{ path: string; oldText: string | null; newText: string }>;
  stopped: boolean;
} {
  return {
    diffs: value.operations
      .flatMap((operation) => {
        if (operation.status !== "completed" && operation.status !== "failed") return [];
        return (operation.changes ?? []).flatMap(({ path, before, after }) => {
          if (before === null) return [];
          if (after === null) return [{ path, oldText: before, newText: "" }];
          return computeHunkDiffs(path, before, after);
        });
      })
      .map(({ path, oldText, newText }) => ({ path, oldText, newText })),
    stopped: patchStopped(value),
  };
}
