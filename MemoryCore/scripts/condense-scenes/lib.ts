/**
 * condense-scenes — one-shot condensation of oversized scene files
 * (2026-11-29 L2 chunking, D7).
 *
 * The pipeline's Phase 5c caps scene bodies from now on (persona.sceneMaxChars),
 * at most 3 per extraction run. The files that had already outgrown the limit
 * before that — live had four, the largest 42.8k characters — are handled here in
 * one go, using the same condensation module the pipeline uses.
 *
 * Modes:
 *   --list     scan only — no LLM call, no write
 *   --dry-run  a real rehearsal: the LLM is called, nothing is written
 *   --apply    write back every condensation that passed validation
 *
 * Guarantees:
 *   - Only bodies over the limit are touched, largest first; META is preserved.
 *   - A rejected answer or an LLM error keeps the file byte-for-byte.
 *   - A file that changed after the scan (the gateway writing concurrently) is
 *     not overwritten.
 *   - Output is structural only: scope, rank, sizes, outcome, duration — never a
 *     filename or content.
 *
 * `--data-dir` is a store root (the gateway's data.baseDir, or one
 * `users/<uid>/` store). Scopes are read the way the pipeline addresses them:
 * `<root>/scene_blocks` for the global scope, `<root>/profiles/<encoded scope>/`
 * otherwise. SQLite stores keep no DB copy of scene files, so an offline edit
 * cannot fight a store (profile sync is not implemented for them).
 */

import fs from "node:fs/promises";
import path from "node:path";

import { condenseSceneFile, selectOversizedScenes } from "../../src/core/scene/scene-condense.js";
import { syncSceneIndex } from "../../src/core/scene/scene-index.js";
import { DEFAULT_PROFILE_SCOPE, parseProfileIsolationScope } from "../../src/core/profile/profile-scope.js";
import { loadGatewayConfig, type GatewayConfig } from "../../src/gateway/config.js";
import { resolveEffectiveLlmConfig } from "../../src/gateway/llm-resolver.js";
import { resolveMemorySystemUserConfig } from "../../src/metadata/system-user.js";
import { StandaloneLLMRunner } from "../../src/adapters/standalone/llm-runner.js";
import type { LLMRunParams, Logger } from "../../src/core/types.js";

export type CondenseMode = "list" | "dry-run" | "apply";

export interface CondenseCliArgs {
  mode: CondenseMode;
  help?: boolean;
  /** tdai-gateway.yaml path (default: the gateway's own lookup — TDAI_GATEWAY_CONFIG, cwd, default data dir). */
  config?: string;
  /** Store root. Default: the config's data.baseDir. */
  dataDir?: string;
  /** One isolation scope (e.g. "team:default|agent:default"). Default: every scope found. */
  scope?: string;
  /** Default: persona.sceneMaxChars from the config. */
  maxChars?: number;
  /** Default: persona.sceneCondenseTargetChars from the config. */
  targetChars?: number;
  /** Per scope, largest first. Default: 0 = no cap. */
  maxFiles?: number;
  /** Print the summary as JSON instead of a table. */
  json?: boolean;
}

const USAGE = `Usage: npx tsx scripts/condense-scenes/condense-scenes.ts --list | --dry-run | --apply [options]

One-shot condensation of oversized scene files (the pipeline's Phase 5c handles
new ones; this is for the backlog). Bodies over --max-chars are condensed by one
text-only LLM call each, largest first; META is preserved.

Modes (exactly one):
  --list            scan only: no LLM call, no write
  --dry-run         call the LLM, report what --apply would do, write nothing
  --apply           write back every condensation that passed validation

Options:
  --config <yaml>   tdai-gateway.yaml (default: TDAI_GATEWAY_CONFIG, ./tdai-gateway.yaml,
                    then the default data dir). Interpolated variables must be exported.
  --data-dir <dir>  store root (default: the config's data.baseDir)
  --scope <scope>   one isolation scope, e.g. 'team:default|agent:default'
                    (default: every scope found under the store root)
  --max-chars <n>   body limit in characters (default: memory.persona.sceneMaxChars)
  --target-chars <n> condensation target (default: memory.persona.sceneCondenseTargetChars)
  --max-files <n>   per scope, largest first (default: 0 = no cap)
  --json            print the summary as JSON
  --help            this text

Exit codes: 0 = done; 1 = ran, but some file was kept / failed / changed underneath;
2 = bad arguments or setup. Output is structural only — no filenames, no content.
`;

class UsageError extends Error {}

export function parseCondenseArgs(argv: string[]): CondenseCliArgs {
  const modes = new Set(["--list", "--dry-run", "--apply"]);
  const values = new Set(["--config", "--data-dir", "--scope", "--max-chars", "--target-chars", "--max-files"]);
  const flags = new Set(["--json", "--help"]);
  const out: CondenseCliArgs = { mode: "list" };
  let mode: CondenseMode | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (modes.has(arg)) {
      if (mode) throw new UsageError("pass exactly one of --list, --dry-run, --apply");
      mode = arg.slice(2) as CondenseMode;
    } else if (values.has(arg)) {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} requires a value`);
      i += 1;
      if (arg === "--config") out.config = value;
      else if (arg === "--data-dir") out.dataDir = value;
      else if (arg === "--scope") out.scope = value;
      else {
        const n = Number(value);
        if (!Number.isFinite(n)) throw new UsageError(`${arg} must be a number`);
        if (n < 0) throw new UsageError(`${arg} must be >= 0`);
        if (arg === "--max-chars") out.maxChars = n;
        else if (arg === "--target-chars") out.targetChars = n;
        else out.maxFiles = n;
      }
    } else if (arg === "--json") {
      out.json = true;
    } else if (arg === "--help" || arg === "-h") {
      return { mode: "list", help: true };
    } else {
      throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  if (!mode) throw new UsageError("pass exactly one of --list, --dry-run, --apply");
  out.mode = mode;
  return out;
}

export function usage(): string {
  return USAGE;
}

/** Flag > gateway config > built-in default. */
export function resolveCondenseSettings(
  args: CondenseCliArgs,
  config: Pick<GatewayConfig, "data" | "memory">,
): { dataDir: string; maxChars: number; targetChars: number } {
  return {
    dataDir: args.dataDir ?? config.data.baseDir,
    maxChars: args.maxChars ?? config.memory.persona.sceneMaxChars ?? 6000,
    targetChars: args.targetChars ?? config.memory.persona.sceneCondenseTargetChars ?? 2500,
  };
}

/**
 * A text-only StandaloneLLMRunner wired exactly like the gateway's: the yaml's
 * llm block through resolveEffectiveLlmConfig (provider=proxy included), no
 * tools, no instanceId (so no metrics are reported).
 */
export function buildLlmFromGatewayConfig(
  config: GatewayConfig,
  logger?: Logger,
): { llm: (params: LLMRunParams) => Promise<string>; model: string } {
  const resolved = resolveEffectiveLlmConfig(
    config.llm,
    config.instanceId,
    resolveMemorySystemUserConfig(config.metadata),
  );
  if (!resolved.apiKey) {
    throw new Error(
      "the LLM apiKey resolved empty — pass --config <tdai-gateway.yaml> and export the variables it interpolates",
    );
  }
  const runner = new StandaloneLLMRunner({ config: resolved, enableTools: false, logger });
  return { llm: (params) => runner.run(params), model: resolved.model };
}

/** Where the pipeline keeps a scope's files (same rule as pipeline-factory scopedDataDir). */
export function scopeDataDir(dataDir: string, scope: string): string {
  return scope === DEFAULT_PROFILE_SCOPE ? dataDir : path.join(dataDir, "profiles", encodeURIComponent(scope));
}

/** The global scope (when it has scene_blocks) plus every profiles/* scope. */
export async function discoverScopes(dataDir: string): Promise<string[]> {
  const scopes = new Set<string>();
  if (await exists(path.join(dataDir, "scene_blocks"))) scopes.add(DEFAULT_PROFILE_SCOPE);
  try {
    for (const entry of await fs.readdir(path.join(dataDir, "profiles"), { withFileTypes: true })) {
      if (entry.isDirectory()) scopes.add(decodeURIComponent(entry.name));
    }
  } catch {
    // No scoped profiles — the global scope above already covers legacy layouts.
  }
  return [...scopes].sort();
}

export interface CondenseRow {
  scope: string;
  /** Rank within the scope, largest body = 1. */
  index: number;
  beforeChars: number;
  afterChars: number;
  outcome: "listed" | "condensed" | "kept" | "failed" | "changed_during_run";
  reason?: string;
  durationMs: number;
  written: boolean;
}

export interface CondenseSummary {
  mode: CondenseMode;
  scopesScanned: number;
  filesScanned: number;
  oversized: number;
  written: number;
  rows: CondenseRow[];
}

export interface RunCondenseOptions {
  mode: CondenseMode;
  /** Store root. */
  dataDir: string;
  /** One scope; omitted = every scope found under dataDir. */
  scope?: string;
  maxChars: number;
  targetChars: number;
  /** Per scope; 0 = no cap. */
  maxFiles: number;
  /** Required unless mode is "list". */
  llm?: (params: LLMRunParams) => Promise<string>;
  logger?: Logger;
}

export async function runCondense(opts: RunCondenseOptions): Promise<CondenseSummary> {
  if (opts.mode !== "list" && !opts.llm) {
    throw new Error(`mode "${opts.mode}" requires an LLM runner`);
  }
  let scopes: string[];
  if (opts.scope) {
    if (opts.scope !== DEFAULT_PROFILE_SCOPE && !parseProfileIsolationScope(opts.scope)) {
      throw new Error(`invalid scope "${opts.scope}" — expected "global" or team:<id>|agent:<id>`);
    }
    if (!(await exists(path.join(scopeDataDir(opts.dataDir, opts.scope), "scene_blocks")))) {
      throw new Error(`no scene_blocks directory for scope "${opts.scope}" under ${opts.dataDir}`);
    }
    scopes = [opts.scope];
  } else {
    scopes = await discoverScopes(opts.dataDir);
  }

  const summary: CondenseSummary = { mode: opts.mode, scopesScanned: scopes.length, filesScanned: 0, oversized: 0, written: 0, rows: [] };
  for (const scope of scopes) {
    const scopeDir = scopeDataDir(opts.dataDir, scope);
    const sceneDir = path.join(scopeDir, "scene_blocks");
    if (opts.mode === "apply") {
      // --apply is about to write here: clear crashed-run residue first.
      // --list / --dry-run guarantee zero directory writes, so they never sweep.
      await sweepStaleCondenseTemps(sceneDir);
    }
    const files = (await fs.readdir(sceneDir))
      .filter((name) => name.endsWith(".md"))
      .sort();
    summary.filesScanned += files.length;
    const scanned: Array<{ filename: string; raw: string }> = [];
    for (const filename of files) {
      scanned.push({ filename, raw: await fs.readFile(path.join(sceneDir, filename), "utf-8") });
    }
    const oversized = selectOversizedScenes(scanned, opts.maxChars, opts.maxFiles > 0 ? opts.maxFiles : Number.MAX_SAFE_INTEGER);
    summary.oversized += oversized.length;
    let writtenHere = 0;

    for (const [rank, file] of oversized.entries()) {
      const beforeChars = file.bodyChars;
      if (opts.mode === "list") {
        summary.rows.push({ scope, index: rank + 1, beforeChars, afterChars: beforeChars, outcome: "listed", durationMs: 0, written: false });
        continue;
      }
      const startMs = Date.now();
      const outcome = await condenseSceneFile(file, {
        maxChars: opts.maxChars,
        targetChars: opts.targetChars,
        llm: opts.llm!,
        logger: opts.logger,
      });
      const row: CondenseRow = {
        scope,
        index: rank + 1,
        beforeChars,
        afterChars: outcome.afterChars,
        outcome: outcome.action,
        durationMs: Date.now() - startMs,
        written: false,
      };
      if (outcome.action !== "condensed") row.reason = outcome.reason;
      if (outcome.action === "condensed" && opts.mode === "apply") {
        const filePath = path.join(sceneDir, file.filename);
        // Optimistic concurrency: the gateway may have rewritten the file while
        // the LLM was thinking. Its version wins; this file is retried next run.
        const current = await fs.readFile(filePath, "utf-8").catch(() => null);
        if (current !== file.raw) {
          row.outcome = "changed_during_run";
          row.afterChars = beforeChars;
          row.reason = "file changed after the scan";
        } else {
          await writeFileAtomic(filePath, outcome.content);
          row.written = true;
          writtenHere += 1;
        }
      }
      summary.rows.push(row);
    }
    if (writtenHere > 0) {
      // META is untouched, so the entries are the same — this only keeps the
      // index file honest if it had drifted.
      await syncSceneIndex(scopeDir);
    }
    summary.written += writtenHere;
  }
  return summary;
}

const CONDENSE_TMP_MARKER = ".condense-tmp-";
/**
 * A live temp exists only for milliseconds (the LLM call happens before the
 * write, then write→rename is back-to-back), so anything older than this is
 * residue from a crashed run — swept at the start of an apply run
 * (2026-11-30 review Minor).
 */
const CONDENSE_TMP_STALE_MS = 60_000;

export async function writeFileAtomic(filePath: string, content: string): Promise<void> {
  const tmpPath = `${filePath}${CONDENSE_TMP_MARKER}${process.pid}`;
  try {
    await fs.writeFile(tmpPath, content, "utf-8");
    await fs.rename(tmpPath, filePath);
  } catch (err) {
    // Never leave the temp behind on a failed write or rename.
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}

/** Delete `.condense-tmp-*` leftovers older than the staleness window; returns how many were swept. */
export async function sweepStaleCondenseTemps(sceneDir: string, now = Date.now()): Promise<number> {
  let names: string[];
  try {
    names = await fs.readdir(sceneDir);
  } catch {
    return 0;
  }
  let swept = 0;
  for (const name of names) {
    if (!name.includes(CONDENSE_TMP_MARKER)) continue;
    try {
      const st = await fs.stat(path.join(sceneDir, name));
      if (now - st.mtimeMs >= CONDENSE_TMP_STALE_MS) {
        await fs.unlink(path.join(sceneDir, name));
        swept += 1;
      }
    } catch {
      // Raced away or unstattable — leave it to the next run.
    }
  }
  return swept;
}

async function exists(target: string): Promise<boolean> {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

export function formatSummary(summary: CondenseSummary, meta: { model?: string; maxChars: number; targetChars: number }): string {
  const head =
    `condense-scenes mode=${summary.mode} scopes=${summary.scopesScanned} files=${summary.filesScanned} ` +
    `oversized=${summary.oversized} written=${summary.written} limit=${meta.maxChars} target=${meta.targetChars}` +
    (meta.model ? ` model=${meta.model}` : "");
  if (summary.rows.length === 0) return `${head}\n(no scene file over the limit)\n`;
  const lines = summary.rows.map((row) => {
    const size = `${row.beforeChars} -> ${row.afterChars}`;
    const detail = [row.outcome, row.reason ?? "", `${row.durationMs}ms`].filter(Boolean).join(" ");
    return `scope=${row.scope} #${row.index} ${size} chars | ${detail}`;
  });
  return `${head}\n${lines.join("\n")}\n`;
}

/** 0 = every oversized file condensed (or would be); 1 = some were kept / failed / changed underneath. */
export function exitCodeFor(summary: CondenseSummary): number {
  if (summary.mode === "list") return 0;
  return summary.rows.every((row) => row.outcome === "condensed") ? 0 : 1;
}

export interface CliIo {
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  /** Assigning TDAI_GATEWAY_CONFIG points the gateway loader at --config. */
  setEnv: (key: string, value: string) => void;
}

/**
 * The CLI proper. Throws on bad arguments / setup (the entry point maps that to
 * exit 2); returns the exit code otherwise.
 */
export async function main(argv: string[], io: CliIo = {
  stdout: (text) => process.stdout.write(text),
  stderr: (text) => process.stderr.write(text),
  setEnv: (key, value) => { process.env[key] = value; },
}): Promise<number> {
  let args: CondenseCliArgs;
  try {
    args = parseCondenseArgs(argv);
  } catch (err) {
    io.stderr(`condense-scenes: ${err instanceof Error ? err.message : String(err)}\n\n${USAGE}`);
    return 2;
  }
  if (args.help) {
    io.stdout(USAGE);
    return 0;
  }
  if (args.config) io.setEnv("TDAI_GATEWAY_CONFIG", args.config);
  const config = loadGatewayConfig();
  const settings = resolveCondenseSettings(args, config);
  if (settings.maxChars <= 0) {
    // Refuse to spend tokens on a run that cannot select anything — an unset
    // limit is almost always a config mistake (the default is 6000). --list is
    // refused too: "(no scene file over the limit)" would read as a clean scan
    // when the governance is actually off (2026-11-30 review Minor).
    io.stderr(`condense-scenes: maxChars is ${settings.maxChars} — governance is off, nothing to condense (pass --max-chars)\n`);
    return 2;
  }
  const logger: Logger = {
    debug: () => {},
    info: (message) => io.stderr(`[info] ${message}\n`),
    warn: (message) => io.stderr(`[warn] ${message}\n`),
    error: (message) => io.stderr(`[error] ${message}\n`),
  };
  let model: string | undefined;
  let llm: ((params: LLMRunParams) => Promise<string>) | undefined;
  if (args.mode !== "list") {
    ({ llm, model } = buildLlmFromGatewayConfig(config, logger));
  }
  const summary = await runCondense({
    mode: args.mode,
    dataDir: settings.dataDir,
    scope: args.scope,
    maxChars: settings.maxChars,
    targetChars: settings.targetChars,
    maxFiles: args.maxFiles ?? 0,
    llm,
    logger,
  });
  io.stdout(args.json ? `${JSON.stringify(summary, null, 2)}\n` : formatSummary(summary, { model, maxChars: settings.maxChars, targetChars: settings.targetChars }));
  return exitCodeFor(summary);
}
