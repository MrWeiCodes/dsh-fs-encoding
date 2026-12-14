/**
 * Lazy, failure-tolerant loading of the patch parser.
 *
 * The encoding-governed `apply_patch` parses patches with
 * `@deepseek-ai/dsh-fs-patch` rather than re-deriving the format. The grammar
 * (`*** Begin Patch` / `*** Update File:` / `@@` hunks / `*** End of File`) is
 * the harness's own, the built-in tool's description teaches it to the model
 * verbatim, and `applyHunks` reports a structured match failure that names the
 * patch line and the search stage. A second parser would drift from that
 * contract the first time either side changed a corner of the syntax.
 *
 * ## Why the import is dynamic
 *
 * `dsh-fs-patch` is an OPTIONAL dependency: it ships only from DSH
 * 0.2.2-alpha.3 onward, the same release that introduced the built-in
 * `apply_patch`. Below that line there is no built-in `apply_patch` to shadow
 * and no parser to import, so the tool must simply not be registered. A static
 * `import` would make this plugin fail to load on every older line, taking
 * `read` / `write` / `edit` down with it.
 *
 * The package is also reachable only from this plugin's own `node_modules`, not
 * from the DSH installation: it is a normal dependency of `dsh-tool-fs`, which
 * npm does not hoist, so resolving it from a profile-installed copy fails unless
 * this plugin declares it. That declaration is why it appears in
 * `optionalDependencies`.
 *
 * The memoized load resolves to `undefined` when the package is absent, which
 * the caller treats as "this deployment has no apply_patch" — the same
 * degradation `search-kit` uses for `grep`.
 *
 * @module dsh-fs-encoding/patch-kit
 */

/**
 * The parser's shape, declared structurally rather than imported.
 *
 * Two reasons, and the second is the one that matters at runtime:
 *
 * 1. `@deepseek-ai/dsh-fs-patch` is an OPTIONAL dependency, because a deployment
 *    older than DSH 0.2.2-alpha.3 has neither this package nor a built-in
 *    `apply_patch` to take over. A type import of a package that may be absent
 *    would make `tsc` fail for anyone who installed without optional
 *    dependencies.
 * 2. Its cordis peer range (`~4.0.6-alpha.2` on the 0.2.2 line, `~4.2.0` on
 *    0.3.0) does not match this plugin's `^4.0.2`, so resolving the package's
 *    own typings drags a second cordis into the program. The three functions
 *    used here are pure and have been identical across every published version,
 *    so declaring them costs less than that.
 *
 * {@link loadPatchKit} proves the shape at runtime before anything is called.
 */

/** One contiguous update, as the parser produces it. */
export interface PatchHunk {
  /** One-based input line containing the marker or first implicit hunk line. */
  lineNumber: number;
  /** Text following `@@ `, used as a search anchor by the text matcher. */
  context?: string;
  /** Context and removed lines, without patch prefixes or line endings. */
  oldLines: string[];
  /** Context and added lines, without patch prefixes or line endings. */
  newLines: string[];
  /** Whether `*** End of File` follows this hunk. */
  isEndOfFile: boolean;
}

/** Ordered file operation; a move is an update with a destination path. */
export type PatchOperation =
  | { kind: "add"; path: string; lineNumber: number; content: string }
  | { kind: "delete"; path: string; lineNumber: number }
  | {
      kind: "update";
      path: string;
      lineNumber: number;
      moveTo?: string;
      hunks: PatchHunk[];
    };

/** The first hunk whose anchor or old lines could not be located. */
export interface HunkApplyFailure {
  /** One-based line of the failing hunk in the patch input. */
  hunkLineNumber: number;
  /** The failed anchor or old-content search. */
  stage: "context" | "oldLines";
  /** Zero-based sequential search cursor. */
  searchStart: number;
  /** Original anchor or old lines. */
  pattern: string[];
}

/** Complete new text or a match failure; failures carry no partial text. */
export type ApplyHunksResult =
  | { ok: true; after: string }
  | { ok: false; failure: HunkApplyFailure };

/** The parser, as much of it as this plugin calls. */
export interface PatchKitModule {
  /** Parse a Codex-style patch, or throw {@link PatchKitModule.PatchParseError}. */
  parsePatch(patch: string): readonly PatchOperation[];
  /** Apply ordered hunks to LF-normalized text. */
  applyHunks(text: string, hunks: readonly PatchHunk[]): ApplyHunksResult;
  /** The error class `parsePatch` throws for invalid syntax. */
  PatchParseError: new (...args: never[]) => Error;
}

/**
 * The members this plugin actually calls.
 *
 * Checked at load rather than trusted: the peer range spans several release
 * lines, and a missing member would otherwise throw inside a tool call, where
 * the model sees it as a patch failure rather than as a broken install.
 */
const REQUIRED_MEMBERS = ["parsePatch", "applyHunks", "PatchParseError"] as const;

/** The memoized load, so the module is imported at most once per process. */
let pending: Promise<PatchKitModule | undefined> | undefined;

/** A parser supplied by {@link setPatchKitForTests}, which bypasses the import. */
let injected: PatchKitModule | undefined;

/**
 * Import the patch parser, or answer `undefined` when it is unusable.
 *
 * Never rejects: a missing package, a package whose entry point throws on load,
 * and a package missing a member this plugin needs all resolve to `undefined`,
 * because the caller's response is the same in every case — leave
 * `apply_patch` to the built-in (which, on a deployment that has no parser, does
 * not exist either).
 *
 * @param onUnavailable - called once with the reason, for the operator log.
 * @returns the parser, or `undefined`.
 */
export function loadPatchKit(
  onUnavailable: (reason: string) => void,
): Promise<PatchKitModule | undefined> {
  if (injected !== undefined) return Promise.resolve(injected);
  pending ??= (async () => {
    let kit: PatchKitModule;
    try {
      // The specifier is built at runtime so TypeScript does not try to resolve
      // a package this project deliberately does not depend on. A literal
      // `import("@deepseek-ai/dsh-fs-patch")` fails to compile here even though
      // every deployment that reaches this line has the package.
      const specifier = "@deepseek-ai/dsh-fs-patch";
      kit = (await import(specifier)) as PatchKitModule;
    } catch (error) {
      onUnavailable(
        `a required package could not be imported (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
      return undefined;
    }
    // The member check lives inside its own `try` for the same reason as in
    // `search-kit`: a module namespace is not guaranteed to answer a missing
    // property with `undefined` when it is instrumented or proxied.
    try {
      const missing = REQUIRED_MEMBERS.filter(
        (member) => (kit as unknown as Record<string, unknown>)[member] === undefined,
      );
      if (missing.length > 0) {
        onUnavailable(`the installed patch package does not export ${missing.join(", ")}`);
        return undefined;
      }
      if (typeof kit.parsePatch !== "function" || typeof kit.applyHunks !== "function") {
        onUnavailable("the installed patch package does not export usable parser functions");
        return undefined;
      }
      return kit;
    } catch (error) {
      onUnavailable(
        `the installed patch package could not be inspected (${
          error instanceof Error ? error.message : String(error)
        })`,
      );
      return undefined;
    }
  })();
  return pending;
}

/**
 * Reset the memoized load.
 *
 * Test-only, for the same reason as `resetSearchKitForTests`: a suite that
 * exercises both the available and the unavailable path in one process cannot
 * do so while the first answer is cached.
 */
export function resetPatchKitForTests(): void {
  pending = undefined;
  injected = undefined;
}

/**
 * A parser supplied directly, bypassing the import.
 *
 * Test-only, and it exists because `@deepseek-ai/dsh-fs-patch` is not a
 * dependency of this plugin: it ships with `dsh-tool-fs`, so a checkout that
 * only installs this project's dev dependencies cannot resolve it. A suite that
 * had to import the real package would therefore pass only on a machine that
 * happens to have a DSH installation reachable from the module path, which is
 * exactly the kind of environment-dependent test this injection avoids.
 *
 * The real package is still exercised end to end by the deployment itself; what
 * the suite owns is this plugin's own behaviour around it.
 *
 * @param kit - the parser to use, or `undefined` to return to importing.
 */
export function setPatchKitForTests(kit: PatchKitModule | undefined): void {
  injected = kit;
  pending = undefined;
}
