/**
 * The sandbox fence and the `fs/*` event gate for this plugin's own writers.
 *
 * The plugin publishes bytes itself instead of calling `ctx.fs.writeText`, so
 * it must reproduce what that call would have done on the caller's behalf:
 * resolve the per-call policy, refuse a target outside the writable roots, take
 * the version guard, and record the observation afterwards.
 *
 * Every ingredient here is a PUBLIC seam — `ctx.fs.contains` / `resolve` /
 * `stat`, the `sandboxPolicy` service, `writableRoots`, `approveEscalation`,
 * and the `fs/write-intent` + `fs/edit-intent` + `fs/observed` events. Nothing
 * reaches into a backend's internals, so a backend upgrade cannot silently
 * change what this module means.
 *
 * @module dsh-fs-encoding/sandbox
 */

import type { Context } from "@deepseek-ai/cordis";
import { FsError, type FsObservation, type FsTarget, type FsVersion } from "@deepseek-ai/dsh-fs";
import {
  approveEscalation,
  ESCALATION_TARGETS,
  escalationHintMarker,
  sandboxDenialMarker,
  validateEscalationArgs,
  writableRoots,
} from "@deepseek-ai/dsh-sandbox";
import type { SandboxExecutionPolicy, SandboxMode } from "@deepseek-ai/dsh-sandbox";
import type { ToolExecution } from "@deepseek-ai/dsh-tools";

/** The two escalation arguments a mutating tool may carry. */
export interface FsEscalationArgs {
  sandbox_permissions?: string;
  justification?: string;
}

/** The policy resolver shape published by `@deepseek-ai/dsh-sandbox-policy`. */
interface SandboxPolicyLike {
  resolve(request?: { session?: unknown; parent?: symbol }): SandboxExecutionPolicy;
}

/**
 * The `ctx.fs` members that only newer DSH lines declare.
 *
 * `deleteFile` arrived with `apply_patch` in 0.2.2-alpha.3, and the dev
 * dependencies this plugin compiles against are older than that — so a direct
 * `ctx.fs.deleteFile` call does not typecheck here even though every deployment
 * that reaches it has the member. Declaring the shape structurally keeps the
 * new-version surface in ONE place instead of spreading casts through the tool,
 * and {@link removeFile} proves the member at runtime before calling it.
 */
interface DeletableFileSystem {
  deleteFile(
    target: FsTarget,
    expected?: { version: FsVersion },
    signal?: AbortSignal,
    sandboxPolicy?: SandboxExecutionPolicy,
  ): Promise<{ before?: string | null }>;
}

/** The approval service shape `approveEscalation` consumes. */
interface ApprovalLike {
  request(req: {
    agent: unknown;
    toolName: string;
    callId: string;
    reason: string;
    signal?: AbortSignal;
  }): Promise<"allowed-once" | "rejected" | "cancelled" | "unavailable">;
}

/** The write guard the observation policy answers with. */
export interface WriteIntent {
  kind: string;
  version?: FsVersion;
}

/**
 * Report an observation to the gate, swallowing a listener failure.
 *
 * The one place this plugin emits `fs/observed`. It is exported as a function
 * rather than left as a method because not every emitter has an
 * {@link EncodingSandbox} to hand: `readFile` is called with a bare context, and
 * the read path is the most load-bearing emitter of all.
 *
 * Failures are logged and swallowed. An observation is a RECORD of something
 * that already happened, so a listener that throws cannot change the outcome —
 * failing the call would turn a successful read or write into an error over a
 * bookkeeping step. The cost of a lost record is bounded and known: the policy
 * keeps its previous belief, and the next guarded write either re-reads or
 * refuses, which is the fail-closed direction.
 *
 * @param ctx - the plugin's context, for `emit` and the logger.
 * @param target - the target whose presence or absence was observed.
 * @param observation - present with its version, or confirmed absent.
 * @param exec - the observing execution, which the policy keys its state by.
 */
export function emitObservation(
  ctx: Context,
  target: FsTarget,
  observation: FsObservation,
  exec: ToolExecution | undefined,
): void {
  try {
    ctx.emit("fs/observed", target, observation, exec);
  } catch (error) {
    ctx.logger.warn(
      `dsh-fs-encoding: fs/observed emission failed for ${target.displayPath}: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
}

/**
 * Owns the escalation vocabulary and the per-call fence for this plugin.
 *
 * Mirrors `@deepseek-ai/dsh-tool-fs`'s controller so these tools escalate
 * exactly like the built-ins they shadow: the escalation fields appear in the
 * schema only under a confining backend, a denied operation is retried once at
 * a strictly wider mode through the approval service, and the denial reaches
 * the model as the shared `[sandbox: …]` marker.
 */
export class EncodingSandbox {
  /** Modes this composition advertises; empty when no backend confines. */
  readonly escalationModes: readonly SandboxMode[];
  private readonly policy: SandboxPolicyLike | undefined;

  constructor(private readonly ctx: Context) {
    const defaultMode = ctx.fs.sandboxMode;
    this.escalationModes = defaultMode === undefined ? [] : ESCALATION_TARGETS;
    this.policy =
      defaultMode === undefined ? undefined : (ctx.get("sandboxPolicy") as SandboxPolicyLike);
    if (defaultMode !== undefined && this.policy === undefined) {
      throw new Error(
        "dsh-fs-encoding: the mounted filesystem confines but ctx.sandboxPolicy is missing",
      );
    }
  }

  /**
   * The escalation fields for a mutating tool's `parameters`.
   *
   * Call only when {@link escalationModes} is non-empty; the enum pins the
   * closed vocabulary, and the strict-wider check happens per call.
   */
  schemaFields(): Record<string, unknown> {
    return {
      sandbox_permissions: {
        type: "string",
        enum: [...this.escalationModes],
        description:
          "The wider sandbox mode this file operation needs. Only valid as a one-shot retry " +
          "of an operation the sandbox just denied; requires justification and user approval.",
      },
      justification: {
        type: "string",
        description:
          "Required with sandbox_permissions: one sentence for the user explaining " +
          "why this exact file operation needs the wider access.",
      },
    };
  }

  /**
   * Resolve the policy to stamp onto this mutation: an approved one-shot
   * escalation when the call carries the fields, else the session's standing
   * mode with the calling session's cwd as the workspace root.
   *
   * @param toolName - the mutating tool's name, for the approval audit trail.
   * @param args - the call's escalation arguments.
   * @param exec - the tool execution (agent, callId, signal).
   * @returns the policy to enforce, or `undefined` on an unsandboxed backend.
   */
  async resolvePolicy(
    toolName: string,
    args: FsEscalationArgs,
    exec: ToolExecution,
  ): Promise<SandboxExecutionPolicy | undefined> {
    validateEscalationArgs(args.sandbox_permissions, args.justification);
    const request: { session?: unknown; parent?: symbol } = {};
    if (exec.agent !== undefined) request.session = exec.agent.session;
    // Newer DSH nests a call inside an enclosing execution and forwards that
    // execution's token as `parent` (an object here, a bare symbol in the
    // compiled-against ToolExecution). Passing it lets the policy service
    // inherit an approved parent escalation; older resolvers ignore the field.
    const parent = (exec.parent as unknown as { token?: unknown } | undefined)?.token;
    if (typeof parent === "symbol") request.parent = parent;
    const standing = this.policy?.resolve(request);

    if (args.sandbox_permissions === undefined || args.justification === undefined) {
      return standing;
    }
    if (this.escalationModes.length === 0) {
      throw new Error(
        "sandbox_permissions is not available in this composition (no sandboxing filesystem to escalate)",
      );
    }

    const current = standing as SandboxExecutionPolicy;
    const granted = await approveEscalation(
      {
        requestedMode: args.sandbox_permissions,
        justification: args.justification,
        effectiveMode: current.mode,
        subject: "operation",
      },
      {
        approver: this.ctx.get("approval") as ApprovalLike | undefined,
        agent: exec.agent,
        callId: String(exec.callId),
        toolName,
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      },
    );
    return { ...current, mode: granted };
  }

  /**
   * Enforce the policy against a target and return the exact target the write
   * must use.
   *
   * The containment check re-resolves immediately before returning, so the
   * identity that was checked is the identity that gets written — a symlink
   * swapped between check and write cannot redirect it.
   *
   * @param target - the resolved target about to be written.
   * @param policy - the per-call policy, or `undefined` on an unsandboxed backend.
   * @returns the target to write.
   * @throws {FsError} `FS_SANDBOX_DENIED` when the policy refuses.
   */
  async checkedTarget(
    target: FsTarget,
    policy: SandboxExecutionPolicy | undefined,
  ): Promise<FsTarget> {
    if (policy === undefined) return target;
    const { mode } = policy;
    if (mode === "danger-full-access") return target;
    if (mode === "read-only") {
      throw new FsError(
        `cannot write "${target.displayPath}": file access denied under read-only mode`,
        "FS_SANDBOX_DENIED",
      );
    }

    const fresh = await this.ctx.fs.resolve(target.displayPath);
    for (const root of writableRoots(policy)) {
      const rootTarget = await this.ctx.fs.resolve(root);
      if (this.ctx.fs.contains(rootTarget, fresh)) return fresh;
    }
    throw new FsError(
      `cannot write "${target.displayPath}": file access denied under workspace-write mode`,
      "FS_SANDBOX_DENIED",
    );
  }

  /**
   * Take the write guard for a target.
   *
   * The observation policy answers `createIfAbsent` / `replaceIfVersion` from
   * the version this session last observed; with no policy mounted the bare
   * `undefined` means no guard is taken, exactly as for the built-ins.
   *
   * "No guard" is NOT the same as "no checks", and this method must not be read
   * that way. `writeFile` adds its own refusal — a file that EXISTS while the
   * session holds no encoding record for it is rejected rather than re-encoded as
   * UTF-8 — and that refusal is independent of the policy. So in a composition
   * with no policy mounted, overwriting an existing file still requires reading
   * it first; the plugin will not write a file whose encoding it does not know,
   * because doing so silently replaces every non-ASCII byte of a legacy file.
   * Only a genuinely new file is written unconditionally.
   *
   * @param target - the target about to be written.
   * @param exec - the calling execution, which the policy keys its state by.
   * @returns the guard, or `undefined` when no policy supplies one.
   */
  async takeWriteIntent(target: FsTarget, exec: ToolExecution): Promise<WriteIntent | undefined> {
    return (await this.ctx.waterfall("fs/write-intent", target, exec, () => undefined)) as
      | WriteIntent
      | undefined;
  }

  /**
   * Take the edit guard, which additionally refuses a file never read.
   *
   * @param target - the target about to be edited.
   * @param exec - the calling execution.
   * @returns the version the edit must match, or `undefined` when no policy listens.
   * @throws {FsError} `FS_NOT_OBSERVED` when the file was never read this session.
   */
  async takeEditIntent(
    target: FsTarget,
    exec: ToolExecution,
  ): Promise<{ version: FsVersion } | undefined> {
    return (await this.ctx.waterfall("fs/edit-intent", target, exec, () => undefined)) as
      | { version: FsVersion }
      | undefined;
  }

  /**
   * Take the deletion guard, which additionally refuses a file never read.
   *
   * `fs/delete-intent` is newer than `fs/edit-intent`, and the dev dependencies
   * this plugin compiles against do not declare it. It is dispatched by name
   * through a structural cast for that reason, and falls back to
   * `fs/edit-intent` when nothing answers: a composition that mounts an older
   * observation policy still gets the read-before-remove refusal, because the
   * question "was this file observed?" is the same one for both mutations. A
   * bare provider answers `undefined` to both, exactly as the built-in sees it,
   * so nothing is invented where there is no policy.
   *
   * @param target - the target about to be removed.
   * @param exec - the calling execution.
   * @returns the version the removal must match, or `undefined` when no policy listens.
   * @throws {FsError} `FS_NOT_OBSERVED` when the file was never read this session.
   */
  async takeDeleteIntent(
    target: FsTarget,
    exec: ToolExecution,
  ): Promise<{ version: FsVersion } | undefined> {
    const dispatcher = this.ctx as unknown as {
      waterfall(
        name: string,
        target: FsTarget,
        actor: ToolExecution,
        next: () => undefined,
      ): Promise<{ version: FsVersion } | undefined>;
    };
    const intent = await dispatcher.waterfall("fs/delete-intent", target, exec, () => undefined);
    return intent ?? (await this.takeEditIntent(target, exec));
  }

  /**
   * Record a successful mutation so the next built-in tool sees the file as
   * observed at the new version.
   *
   * Without this the policy's state stays stale and the very next built-in
   * `write` fails `FS_NOT_OBSERVED` or `FS_STALE_VERSION`.
   *
   * @param target - the target that was written.
   * @param version - the version the write produced, when the backend reports one.
   * @param exec - the calling execution.
   */
  emitObserved(target: FsTarget, version: FsVersion | undefined, exec: ToolExecution): void {
    // No version means the backend did not report one, and a `present` record
    // without a version cannot be compared against anything — recording it would
    // turn every later guarded write into a mismatch. Emitting nothing leaves the
    // policy's previous belief in place, which fails closed instead.
    if (version === undefined) return;
    emitObservation(this.ctx, target, { kind: "present", version }, exec);
  }

  /**
   * Record that a target is GONE, which is what unlocks the path again.
   *
   * The counterpart to {@link emitObserved}, and the reason it exists: the
   * observation policy keys its guard off the last thing this session knew, so a
   * file that was read and then deleted leaves `present@old-version` behind. The
   * next `fs/write-intent` therefore answers `replaceIfVersion`, and the backend
   * refuses with `FS_STALE_VERSION` ("file no longer exists") — for the rest of
   * the session, because nothing in a write ever clears it. Emitting the absence
   * is what turns that path back into `createIfAbsent`.
   *
   * Called from the write path when the guard expected a file that is not there.
   * That is deliberately the moment AFTER the guard was taken and the refusal is
   * already certain: the record is corrected for the NEXT call, while this one
   * still fails. Emitting before the guard would flip this very call from
   * `replaceIfVersion` to `createIfAbsent` and let it overwrite a file that a
   * concurrent delete-and-rename had momentarily moved aside — the race the
   * guard exists to catch.
   *
   * @param target - the target found to be absent.
   * @param exec - the calling execution.
   */
  emitAbsent(target: FsTarget, exec: ToolExecution): void {
    emitObservation(this.ctx, target, { kind: "absent" }, exec);
  }

  /**
   * Translate a thrown provider error for the model.
   *
   * A `FS_SANDBOX_DENIED` becomes the shared `[sandbox: …]` denial marker plus
   * the same-turn escalation hint, keeping the structured code. Anything else
   * passes through untouched.
   *
   * @param error - the thrown error.
   * @param policy - the policy the call ran under, for the mode in the marker.
   * @returns the error to rethrow.
   */
  mapError(error: unknown, policy: SandboxExecutionPolicy | undefined): unknown {
    if (!(error instanceof FsError) || error.code !== "FS_SANDBOX_DENIED") return error;
    const mode = policy?.mode ?? "workspace-write";
    return new FsError(
      `${sandboxDenialMarker(mode)}\n${escalationHintMarker("operation")}`,
      "FS_SANDBOX_DENIED",
      { cause: error },
    );
  }

  /**
   * Whether this deployment's filesystem can delete a file at all.
   *
   * Checked before `apply_patch` is offered, so a deployment whose backend
   * predates `deleteFile` keeps the built-in `apply_patch` (which cannot exist
   * there either) instead of getting a tool whose delete operations throw.
   *
   * @returns whether `ctx.fs.deleteFile` is callable.
   */
  canDelete(): boolean {
    const fs = this.ctx.fs as Partial<DeletableFileSystem>;
    return typeof fs.deleteFile === "function";
  }

  /**
   * Refuse when a target's current version is not the one the caller observed.
   *
   * The same comparison `writeFile` makes before publishing, exposed for the one
   * caller that has to check a DIFFERENT file from the one it is about to write:
   * a move derives its content from the source and publishes it at the
   * destination, so the source has to be confirmed before the destination is
   * written. Checking it only when the source is finally removed is too late —
   * by then the destination already carries text derived from bytes that are no
   * longer on disk.
   *
   * @param target - the target whose freshness is in question.
   * @param expected - the version the caller observed.
   * @param exec - the calling execution.
   * @param verb - the operation name for the message ("move").
   * @throws {FsError} `FS_STALE_VERSION` when the file moved on.
   */
  async assertVersion(
    target: FsTarget,
    expected: FsVersion,
    exec: ToolExecution,
    verb: string,
  ): Promise<void> {
    const current = await this.ctx.fs.stat(target, exec.signal);
    if (current?.version === expected) return;
    throw new FsError(
      `cannot ${verb} "${target.displayPath}": file changed since it was read. ` +
        `The content on disk is no longer the one this session saw, so re-read the ` +
        `file to pick up the current content, then ${verb} again.`,
      "FS_STALE_VERSION",
    );
  }

  /**
   * Remove a file under the same fence and guard a write takes.
   *
   * Three checks, in the same order a guarded write runs them: containment, the
   * deletion gate (which refuses a file this session never read, exactly as the
   * edit gate does), and the version the caller observed. The version check is
   * the reason a delete cannot silently remove a file that changed after the
   * caller's preflight: without it the removal is unconditional and the new
   * content is lost with no way to recover it.
   *
   * The observation is recorded as `absent` afterwards for the same reason
   * {@link emitAbsent} exists: the policy keys its next answer off the last thing
   * this session knew, so a path left as `present@old-version` would refuse
   * every later write to it.
   *
   * The outcome's `before` is returned rather than discarded: the removal is the
   * only place the removed text is available, and it is what the diff card
   * publishes. `null` means the backend declined a basis — binary, unavailable,
   * or over the limit — which is exactly what the built-in reports too.
   *
   * @param target - the resolved target to remove.
   * @param exec - the calling execution.
   * @param policy - the per-call policy, or `undefined` on an unsandboxed backend.
   * @param expectedVersion - the version the caller observed, or `undefined` to
   *   fall back to the version the deletion gate reports.
   * @returns the removed text, or `null` when the backend has no basis for it.
   * @throws {FsError} `FS_SANDBOX_DENIED` when the policy refuses.
   * @throws {FsError} `FS_STALE_VERSION` when the file changed since it was observed.
   */
  async removeFile(
    target: FsTarget,
    exec: ToolExecution,
    policy: SandboxExecutionPolicy | undefined,
    expectedVersion?: FsVersion | undefined,
  ): Promise<{ before: string | null }> {
    const checked = await this.checkedTarget(target, policy);
    const fs = this.ctx.fs as Partial<DeletableFileSystem>;
    if (typeof fs.deleteFile !== "function") {
      throw new FsError(
        `cannot delete "${checked.displayPath}": this deployment's filesystem does not ` +
          `support removal`,
        "FS_IO_ERROR",
      );
    }
    const intent = await this.takeDeleteIntent(checked, exec);
    // The caller's version wins when it has one: a preflight that just read the
    // bytes established a fresher observation than the gate, which still holds
    // the version of the model's own last read. Comparing the two would refuse
    // a move the preflight legitimately matched. The gate is consulted for its
    // REFUSAL (a file never read), not to second-guess the caller.
    const guard = expectedVersion ?? intent?.version;
    const outcome = await fs.deleteFile(
      checked,
      guard === undefined ? undefined : { version: guard },
      exec.signal,
      policy,
    );
    this.emitAbsent(checked, exec);
    return { before: outcome?.before ?? null };
  }
}
