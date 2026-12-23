import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, relative, resolve, win32 } from "node:path";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";

import { RelativePathError, normalizeManifestPath, normalizeManifestScope, normalizeRelativePath } from "../core/path.js";
import type { OperationManifest } from "../core/types.js";
import { validateOperationManifestSchema } from "../core/validate-schema.js";
import { missionValidationCommand } from "../core/mission-validation-command.js";
import { inspectAppExecLink, pinnedAppExecLinkMatchesOrIsMissing, sameAppExecLink, type AppExecLinkIdentity } from "./windows-app-exec-link.js";

export interface ToolExecuteBeforeInput {
  tool: string;
  sessionID: string;
  callID: string;
  agent?: string;
  signal?: AbortSignal;
  /** Host-internal: release Mission admission serialization while awaiting another execution. */
  yieldValidationJoin?: <T>(wait: () => Promise<T>) => Promise<T>;
}

export interface ToolExecuteBeforeOutput {
  args: unknown;
}

export type WriteDenialReason =
  | "manifest-unavailable"
  | "session-expired"
  | "unclassified-command"
  | "path-required"
  | "project-boundary"
  | "manifest-scope"
  | "parallel-relative-path"
  | "parallel-git-mutation"
  | "parallel-remote-mutation"
  | "parallel-validation"
  | "session-released"
  | "repeated-denial";

export class WriteDeniedError extends Error {
  readonly reason: WriteDenialReason;
  /** Destinations that were still understood when another one could not be. */
  knownPaths?: string[];

  constructor(reason: WriteDenialReason, path: string, options?: ErrorOptions) {
    const messages: Record<WriteDenialReason, string> = {
      "manifest-unavailable": "operation manifest unavailable.",
      "session-expired": "active session expired; start or resume an explicit Task takeover.",
      "unclassified-command": "unclassified command; use the stated direct-command hint.",
      "path-required": "write path must be explicit.",
      "project-boundary": "project-root-relative path required.",
      "manifest-scope": "operation manifest write scope.",
      "parallel-relative-path": "parallel implementation write paths must be absolute and rooted in managed_path.",
      "parallel-git-mutation": "parallel implementation workers cannot mutate shared Git state.",
      "parallel-remote-mutation": "parallel implementation workers cannot mutate shared remote state.",
      "parallel-validation": "parallel implementation validation must run after the worker join.",
      "session-released": "released session must re-read only its handoff and bind before further work.",
      "repeated-denial": "same command and denial reason already denied in this session; retry blocked.",
    };
    super(`Write denied for "${safePath(path)}": ${messages[reason]}`, options);
    this.name = "WriteDeniedError";
    this.reason = reason;
  }
}

export interface ProjectPaths {
  readonly root: string;
  absolute(relativePath: string): string;
  contains(path: string): Promise<boolean>;
  toRelativePath(path: string): Promise<string>;
}

export interface WriteGate {
  check(input: ToolExecuteBeforeInput, output: ToolExecuteBeforeOutput, options?: {
    investigativeShell?: boolean;
    assertWritePaths?: (paths: readonly string[]) => Promise<void>;
  }): Promise<void>;
  /**
   * A Mission implementation shell. Scope is a record of the work, not a permission: returns the known
   * destinations outside it. Only deleting existing out-of-scope contents or committing somebody else's
   * changes is refused, because neither can be undone by recording a path afterwards.
   */
  missionShell(tool: string, args: unknown, assertWritePaths?: (paths: readonly string[]) => Promise<void>): Promise<{ outside: string[] }>;
  checkPath(path: string): Promise<void>;
  toRelativePath(path: string): Promise<string>;
  pinnedAppExecEntries(): ReadonlyMap<string, AppExecLinkIdentity>;
}

interface Extraction {
  applies: boolean;
  ambiguous: boolean;
  paths: string[];
  /** Path indices whose operation replaces/removes the directory entry, never follows it. */
  entryPaths?: number[];
  /** Path indices whose existing contents this command deletes. */
  removedPaths?: number[];
  createdDirectories?: string[];
  requiredDirectories?: string[];
  /** Unresolved known destinations in otherwise unsupported native command forms. */
  unresolvedPaths?: string[];
  gitCommit?: boolean;
  gitCommitAdds?: string[][];
  gitMutation?: boolean;
  /** Path indices for explicitly overridden Git index destinations. */
  gitIndexPaths?: number[];
  /** Ambiguity in the Git mutation itself, not another native shell segment. */
  gitAmbiguous?: boolean;
  remoteMutation?: boolean;
  issue?: CommandIssue;
}

interface CommandIssue {
  segment: string;
  cause: string;
  hint: string;
}

const execFileAsync = promisify(execFile);

const DIRECT_PATH_KEYS = new Set([
  "file", "filepath", "file_path", "path", "destination", "target",
]);
const ALL_OPERAND_COMMANDS = new Set(["mkdir", "rm", "rmdir", "touch", "truncate", "unlink"]);
const LAST_OPERAND_COMMANDS = new Set(["cp", "install"]);
const READ_ONLY_COMMANDS = new Set([
  "cat", "echo", "false", "get-childitem", "get-content", "get-date", "grep", "head", "ls", "pwd",
  "get-filehash", "jq", "measure-object", "printf", "rg", "select-object", "sha256sum", "stat", "tail", "test-path", "true", "type",
  "where-object", "wc",
]);
const READ_ONLY_GIT_COMMANDS = new Set(["diff", "log", "ls-files", "rev-parse", "show", "status"]);
const POWERSHELL_WRITE_COMMANDS = new Set([
  "add-content", "copy-item", "move-item", "new-item", "out-file", "remove-item",
  "rename-item", "set-content",
]);
// Engine-owned names are not ordinary string locals: assignment may be rejected,
// coerced or validated. The automatic/preference-variable family includes the
// NoProfile Get-Variable / InitialSessionState default registry on PowerShell 7,
// plus the contextual automatic and Windows PowerShell preference entries.
const POWERSHELL_ENGINE_VARIABLES = new Set([
  "_", "args", "confirmpreference", "consolefilename", "debugpreference", "enabledexperimentalfeatures", "error",
  "erroractionpreference", "errorview", "event", "eventargs", "eventsubscriber", "executioncontext", "false", "foreach",
  "formatenumerationlimit", "home", "host", "informationpreference", "input", "iscoreclr", "islinux", "ismacos", "iswindows",
  "lastexitcode", "logcommandhealthevent", "logcommandlifecycleevent", "logenginehealthevent", "logenginelifecycleevent",
  "logproviderhealthevent", "logproviderlifecycleevent", "matches", "maximumaliascount", "maximumdrivecount", "maximumerrorcount",
  "maximumfunctioncount", "maximumhistorycount", "maximumvariablecount", "myinvocation", "nestedpromptlevel", "null", "ofs",
  "outputencoding", "pid", "profile", "progresspreference", "psboundparameters", "pscmdlet", "pscommandpath", "psculture",
  "psdebugcontext", "psdefaultparametervalues", "psedition", "psemailserver", "pshome", "psitem", "psmoduleautoloadingpreference",
  "psnativecommandargumentpassing", "psnativecommanduseerroractionpreference", "psscriptroot", "pssenderinfo",
  "pssessionapplicationname", "pssessionconfigurationname", "pssessionoption", "psstyle", "psuiculture", "psversiontable", "pwd",
  "shellid", "stacktrace", "switch", "this", "true", "verbosepreference", "warningpreference", "whatifpreference",
]);
const READ_ONLY_OPTIONS_WITH_VALUES = new Set(["-c", "--directory", "--exclude", "--include"]);
/**
 * Tools that never change project files themselves. A dispatched subagent runs in its own session
 * and is gated there, and task-list tools only change session state, so denying them would stop
 * delegation and progress tracking without protecting any path.
 */
const READ_ONLY_TOOLS = new Set([
  "glob", "grep", "list", "list_mcp_resource_templates", "list_mcp_resources", "question",
  "read", "read_mcp_resource", "review_git_evidence", "skill", "task", "todoread", "todowrite",
  "webfetch",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function safePath(path: string): string {
  return [...path].map((character) => {
    const code = character.codePointAt(0)!;
    return code <= 0x1f || (code >= 0x7f && code <= 0x9f) ? "?" : character;
  }).join("").slice(0, 512);
}

export function resolveProjectRoot(input: { directory: string; worktree?: string }): string {
  return resolve(input.directory);
}

function directPaths(args: unknown): string[] {
  if (!isRecord(args)) return [];
  const paths: string[] = [];
  for (const [key, value] of Object.entries(args)) {
    if (DIRECT_PATH_KEYS.has(key.toLowerCase()) && typeof value === "string") paths.push(value);
    if (/^(?:files|paths|destinations|targets)$/iu.test(key) && Array.isArray(value)) {
      paths.push(...value.filter((item): item is string => typeof item === "string"));
    }
  }
  return paths;
}

function patchPaths(patch: string): string[] {
  const paths: string[] = [];
  for (const line of patch.split(/\r?\n/u)) {
    const envelope = /^\*\*\* (?:Add|Update|Delete) File:\s*(.+?)\s*$/u.exec(line) ??
      /^\*\*\* Move to:\s*(.+?)\s*$/u.exec(line);
    if (envelope !== null) paths.push(envelope[1]);
    const unified = /^\+\+\+\s+(?:b\/)?(.+?)\s*$/u.exec(line);
    if (unified !== null && unified[1] !== "/dev/null") paths.push(unified[1]);
  }
  return paths;
}

function unquote(value: string): string {
  if ((value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))) return value.slice(1, -1);
  return value;
}

/** Only whole-word or whole-inline-value quotes are decoded by this extractor. */
function hasUnresolvedOutputQuoting(source: string, prefix?: string): boolean {
  const whollyQuoted = (value: string) => /^'[^']*'$/u.test(value) || /^"(?:\\.|[^"])*"$/u.test(value);
  if (whollyQuoted(source)) return false;
  const value = prefix !== undefined && source.startsWith(prefix) ? source.slice(prefix.length) : source;
  return /["']/u.test(value) && !whollyQuoted(value);
}

function words(command: string): string[] {
  return command.match(/"(?:\\.|[^"])*"|'[^']*'|[^\s]+/gu)?.map(unquote) ?? [];
}

/**
 * Recognize only a simple Python display expression, not executable arguments
 * to an arbitrary opaque program. Keep the Git guard for command-looking text:
 * Python can rebind `print`, and unknown program internals remain native policy.
 */
function pythonDisplayData(source: string): boolean {
  const match = /^print\s*\((.*)\)\s*$/u.exec(source);
  if (!match) return false;
  const expression = match[1]!;
  const atom = String.raw`(?:'[^'\\]*'|"[^"\\]*"|[A-Za-z_][A-Za-z0-9_]*)`;
  if (!new RegExp(String.raw`^\s*${atom}(?:\s*\+\s*${atom})*\s*$`, "u").test(expression)) return false;
  if (!/['"]/u.test(expression)) return false;
  return !/(?:^|[\s/\\])git(?:\.exe)?\b[\s\S]*?\b(?:add|commit)\b/iu.test(expression);
}

/** Reuse the write-gate's quoted shell tokenization for non-authorizing command identity checks. */
export function shellCommandWords(command: string): string[] {
  return words(command);
}

function operands(tokens: readonly string[], indices?: number[]): string[] {
  const result: string[] = [];
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (/^(?:\d*>>?|>\||[|&])(?:.*)?$/u.test(token)) break;
    if (READ_ONLY_OPTIONS_WITH_VALUES.has(token)) index += 1;
    else if (!token.startsWith("-")) {
      const value = token.replace(/[|&;]+$/u, "");
      if (value) { result.push(value); indices?.push(index); }
    }
  }
  return result.filter(Boolean);
}

function mkdirOperands(tokens: readonly string[], indices?: number[]): { paths: string[]; parents: boolean } {
  const paths: string[] = [];
  let endOptions = false;
  let parents = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (/^(?:\d*>>?|>\||[|&])(?:.*)?$/u.test(token)) break;
    if (!endOptions) {
      if (token === "--") { endOptions = true; continue; }
      if (token === "--mode") { index += 1; continue; }
      if (token.startsWith("--mode=")) continue;
      if (token === "--parents") { parents = true; continue; }
      // -m consumes the remainder of its short-option group, or the next token.
      const short = /^-([pvZ]*)(?:m(.*))?$/u.exec(token);
      if (short && token !== "-") {
        parents ||= short[1].includes("p");
        if (short[2] === "") index += 1;
        continue;
      }
      if (token.startsWith("-") && token !== "-") continue;
    }
    const path = token.replace(/[|&;]+$/u, "");
    if (path) { paths.push(path); indices?.push(index); }
  }
  return { paths: paths.filter(Boolean), parents };
}

function unwrapEnvironmentCommand(tokens: readonly string[]): readonly string[] {
  const executable = tokens[0]?.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
  if (executable !== "env") return tokens;
  let index = 1;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token === "-u" || token === "--unset") {
      index += 2;
    } else if (token.startsWith("--unset=") || /^[A-Za-z_][A-Za-z0-9_]*=/u.test(token)) {
      index += 1;
    } else {
      break;
    }
  }
  return tokens.slice(index);
}

/** Preserve the actual output token(s), including inline option values, through extraction. */
interface ShellTokenPath {
  value: string;
  parts: readonly { index: number; prefix?: string }[];
}

function shellTokenPath(tokens: readonly string[], index: number, prefix?: string): ShellTokenPath {
  const token = tokens[index]!;
  return { value: prefix === undefined ? token : token.slice(prefix.length), parts: [{ index, prefix }] };
}

function curlOutput(tokens: readonly string[]): ShellTokenPath | undefined {
  let output: ShellTokenPath | undefined;
  let urls = 0;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (/^-[fLsS]+$/u.test(token) || /^(?:--fail|--fail-with-body|--location|--silent|--show-error)$/u.test(token)) continue;
    if (token === "--retry" || token === "--max-time" || token === "--connect-timeout") {
      if (!/^\d+$/u.test(tokens[++index] ?? "")) return undefined;
      continue;
    }
    if (token === "-w" || token === "--write-out" || token.startsWith("--write-out=")) {
      const format = token.startsWith("--write-out=") ? token.slice(12) : tokens[++index];
      // curl write-out can open additional files or read a format file. Only stdout metadata is pathless.
      if (format === undefined || format.startsWith("@") || /%output\{/u.test(format)) return undefined;
      continue;
    }
    if (token === "-o" || token === "--output") {
      const candidate = tokens[++index];
      if (candidate === undefined || candidate.startsWith("-") || output !== undefined) return undefined;
      output = shellTokenPath(tokens, index);
      continue;
    }
    const inline = /^--output=(.+)$/u.exec(token)?.[1];
    if (inline !== undefined) {
      if (inline.length === 0 || output !== undefined) return undefined;
      output = shellTokenPath(tokens, index, "--output=");
      if (!output.value) return undefined;
      continue;
    }
    if (/^https:\/\/[^\s]+$/u.test(token)) {
      urls += 1;
      continue;
    }
    return undefined;
  }
  return urls === 1 ? output : undefined;
}

function powerShellDownloadOutput(tokens: readonly string[]): ShellTokenPath | undefined {
  let output: ShellTokenPath | undefined;
  let uri = false;
  for (let index = 1; index < tokens.length; index += 1) {
    const token = tokens[index].toLowerCase();
    if (token === "-usebasicparsing") continue;
    if (token === "-uri") {
      const value = tokens[++index];
      if (value === undefined || !/^https:\/\/[^\s]+$/u.test(value) || uri) return undefined;
      uri = true;
      continue;
    }
    if (token === "-outfile") {
      const value = tokens[++index];
      if (value === undefined || value.startsWith("-") || output !== undefined) return undefined;
      output = shellTokenPath(tokens, index);
      continue;
    }
    return undefined;
  }
  return uri ? output : undefined;
}

function tarMode(tokens: readonly string[]): { extractTo?: ShellTokenPath; readOnly: boolean } | undefined {
  const options = tokens.slice(1).filter((token) => token.startsWith("-"));
  if (options.some((token) => !(
    token === "--" || token === "-C" || /^-[xtzjJvf]+$/u.test(token) ||
    new Set([
      "--extract", "--get", "--list", "--file", "--directory", "--gzip", "--bzip2", "--xz",
      "--verbose", "--no-same-owner", "--no-same-permissions",
    ]).has(token) ||
    /^--(?:file|directory)=.+$/u.test(token) || /^--strip-components=\d+$/u.test(token)
  ))) return undefined;
  const extract = options.some((token) => token === "--extract" || token === "--get" || /^-[^-]*x/u.test(token));
  const list = options.some((token) => token === "--list" || /^-[^-]*t/u.test(token));
  const writeArchive = options.some((token) => /^(?:--create|--append|--update|--delete)$/u.test(token) || /^-[^-]*[crudA]/u.test(token));
  if (writeArchive || (extract && list) || (!extract && !list)) return undefined;
  if (list) return { readOnly: true };
  let destination: ShellTokenPath | undefined;
  for (let index = 1; index < tokens.length; index += 1) {
    if (tokens[index] === "-C" || tokens[index] === "--directory") {
      if (destination !== undefined || tokens[index + 1] === undefined) return undefined;
      destination = shellTokenPath(tokens, ++index);
    } else {
      const inline = /^--directory=(.+)$/u.exec(tokens[index])?.[1];
      if (inline !== undefined) {
        if (destination !== undefined) return undefined;
        destination = shellTokenPath(tokens, index, "--directory=");
        if (!destination.value) return undefined;
      }
    }
  }
  return destination === undefined ? undefined : { extractTo: destination, readOnly: false };
}

function isDirectFindHash(tokens: readonly string[]): boolean {
  return tokens.length === 10 && tokens[1].length > 0 && tokens[2] === "-type" && tokens[3] === "f" &&
    tokens[4] === "-name" && tokens[5].length > 0 && tokens[6] === "-exec" &&
    tokens[7] === "sha256sum" && tokens[8] === "{}" && /^(?:\\;|;)$/u.test(tokens[9]);
}

function isRemoteOnlyGitHubCommand(tokens: readonly string[]): boolean {
  const command = tokens[1]?.toLowerCase();
  return ((command === "version" || command === "--version") && tokens.length === 2) ||
    command === "project" || (command === "api" && tokens[2]?.toLowerCase() === "graphql") ||
    (command === "auth" && tokens.length === 3 && tokens[2]?.toLowerCase() === "status");
}

function isRemoteGitHubMutation(tokens: readonly string[]): boolean {
  const command = tokens[1]?.toLowerCase();
  if (command === "project") {
    return !new Set(["field-list", "item-list", "list", "view"]).has(tokens[2]?.toLowerCase() ?? "");
  }
  if (command !== "api" || tokens[2]?.toLowerCase() !== "graphql") return false;
  for (let index = 3; index < tokens.length; index += 1) {
    const token = tokens[index]!.toLowerCase();
    if (token === "--input" || token.startsWith("--input=")) return true;
    if (/query=@/iu.test(tokens[index]!)) return true;
    if (new Set(["-f", "-F", "--field", "--raw-field"]).has(tokens[index]!) &&
      /^query=@/iu.test(tokens[index + 1] ?? "")) return true;
  }
  const payload = tokens.slice(3).join(" ");
  return !/\bquery\b/iu.test(payload) || /\bmutation\b/iu.test(payload);
}

function isReadOnlyGitCommand(tokens: readonly string[]): boolean {
  const command = tokens[1]?.toLowerCase() ?? "";
  return READ_ONLY_GIT_COMMANDS.has(command) ||
    (command === "tag" && tokens.length >= 3 && ["--points-at", "--contains", "--list", "-l"].includes(tokens[2]!) &&
      tokens.slice(3).every(token => !token.startsWith("-"))) ||
    (command === "branch" && tokens.length === 3 && tokens[2] === "--show-current");
}

function gitArchiveOutput(tokens: readonly string[]): { output?: ShellTokenPath } | undefined {
  let output: ShellTokenPath | undefined, tree = false, paths = false;
  for (let index = 2; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === "--" && tree) { paths = true; continue; }
    if (paths || !token.startsWith("-")) { tree = true; continue; }
    if (token === "-o" || token === "--output") {
      const value = tokens[++index];
      if (!value || value.startsWith("-") || output !== undefined) return undefined;
      output = shellTokenPath(tokens, index);
    } else if (token.startsWith("--output=")) {
      if (output !== undefined || !token.slice(9)) return undefined;
      output = shellTokenPath(tokens, index, "--output=");
      if (!output.value) return undefined;
    } else if (/^--(?:format|prefix)=.+$/u.test(token) || /^-[0-9]$/u.test(token)) continue;
    else return undefined;
  }
  return tree ? { output } : undefined;
}

function exactGitAddPaths(tokens: readonly string[]): string[] | undefined {
  const paths = tokens.slice(tokens[2] === "--" ? 3 : 2);
  if (paths.length === 0) return undefined;
  if (paths.some((path) =>
    path === "." || path.startsWith("-") || path.startsWith(":") ||
    path.includes("*") || path.includes("?") || path.includes("[")
  )) return undefined;
  return paths;
}

/** Git path permission must describe the argv Bash sends, not an expanded shell word. */
function isLiteralPosixGitAddPath(source: string): boolean {
  // Escapes are not decoded here; even quoted backslashes cannot safely become
  // platform-independent manifest separators. PowerShell keeps its native paths.
  if (source.includes("\\") || hasUnresolvedOutputQuoting(source)) return false;
  if (/^'[^']*'$/u.test(source) || /^"[^"$`]*"$/u.test(source)) return true;
  return !/["'$`{}]/u.test(source) && !source.startsWith("~");
}

/** A single, literal absolute index assignment on a direct POSIX git add. */
function gitAddIndexAssignment(source: string): { path: string; command: string } | undefined {
  const match = /^GIT_INDEX_FILE=(?:'([^'\\\r\n]*)'|"([^"\\$`\r\n]*)"|([^\s'"\\$`~*?\[\]{}()<>;&|]+))(?=\s)/u.exec(source);
  if (match === null) return undefined;
  const path = match[1] ?? match[2] ?? match[3]!;
  const command = source.slice(match[0].length).trimStart();
  // Git may resolve a relative index after changing to the repository root, unlike
  // ordinary shell outputs. Extraction cannot safely infer that root synchronously.
  if (!isAbsolute(path) || !/^git[ \t]+add(?=[ \t]|$)/u.test(command)) return undefined;
  return { path, command };
}

function gitCommitArguments(tokens: readonly string[]): readonly string[] | undefined {
  let index = 1;
  // Only invocation-local identity and signing-off settings preserve the native repository/index context.
  // Do not normalize arbitrary -c, --config-env or repository-selection options.
  while (tokens[index] === "-c") {
    if (!/^(?:user\.(?:name|email)=[^\0\r\n$`]+|commit\.gpgsign=false)$/iu.test(tokens[index + 1] ?? "")) return undefined;
    index += 2;
  }
  return tokens[index]?.toLowerCase() === "commit" ? tokens.slice(index + 1) : undefined;
}

function isSafeGitCommit(tokens: readonly string[]): boolean {
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "-a" || token === "--all" || token === "--amend") return false;
    if (token === "-m" || token === "--message") {
      if (++index >= tokens.length) return false;
    } else if (/^-m.+/u.test(token) || token.startsWith("--message=")) {
      continue;
    } else if (!["--no-verify", "--signoff", "-s", "--quiet", "-q", "--verbose", "-v"].includes(token)) {
      return false;
    }
  }
  return true;
}

function isLiteralPowerShellAssignment(value: string): boolean {
  return /^(?:[+-]?(?:\d+(?:\.\d+)?|\.\d+)|\$(?:null|true|false)|\$[A-Za-z_][A-Za-z0-9_]*|\$env:[A-Za-z_][A-Za-z0-9_]*|'[^']*'|"[^"`$]*")$/iu.test(value);
}

function isSafePowerShellForEach(source: string): boolean {
  return /^(?:foreach-object|%)\s+\{\s*\$_(?:\.[A-Za-z_][A-Za-z0-9_]*)?\s*\}$/iu.test(source);
}

type ShellDialect = "posix" | "powershell";

interface ShellSyntax {
  masked: string;
  unsafeExpansion: boolean;
  activeBrace: boolean;
}

function scanShellSyntax(source: string, dialect: ShellDialect): ShellSyntax {
  const masked = new Array<string>(source.length).fill(" ");
  let quote: "\"" | "'" | undefined;
  let unsafeExpansion = false;
  let activeBrace = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quote !== undefined) {
      if (dialect === "powershell" && quote === "\"" && character === "`") {
        unsafeExpansion = true;
        index += 1;
        continue;
      }
      if (dialect === "posix" && quote === "\"" && character === "\\") {
        index += 1;
        continue;
      }
      if (character === quote) {
        if (dialect === "powershell" && source[index + 1] === quote) index += 1;
        else quote = undefined;
        continue;
      }
      if (quote === "\"" &&
          ((dialect === "posix" && character === "`") ||
            ((character === "$" || character === "<") && source[index + 1] === "(") ||
            (character === "$" && source[index + 1] === "{"))) unsafeExpansion = true;
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
      continue;
    }
    masked[index] = character;
    if (character === "`") {
      unsafeExpansion = true;
      if (dialect === "powershell") index += 1;
    } else if (((character === "$" || character === "<" || dialect === "posix" && character === ">") && source[index + 1] === "(") ||
               (character === "$" && source[index + 1] === "{")) {
      unsafeExpansion = true;
    } else if (character === "{" || character === "}") {
      activeBrace = true;
    }
  }
  return { masked: masked.join(""), unsafeExpansion, activeBrace };
}

function shellSegments(command: string, dialect: ShellDialect): string[] {
  const segments: string[] = [];
  const masked = scanShellSyntax(command, dialect).masked;
  let start = 0;
  for (let index = 0; index < masked.length; index += 1) {
    const character = masked[index];
    const pair = masked.slice(index, index + 2);
    const segmentBefore = masked.slice(start, index).trim();
    const hasCommandBefore = segmentBefore.length > 0;
    const powershellCallOperator = dialect === "powershell" &&
      (segmentBefore.length === 0 || command.slice(start, index).trimEnd().endsWith("="));
    const escapedPosixSeparator = dialect === "posix" && command[index - 1] === "\\";
    const separator = pair === "&&" || pair === "||" ? 2
      : !escapedPosixSeparator && (character === ";" || character === "\n" || character === "\r" ||
          (character === "|" && command[index - 1] !== ">") ||
          (character === "&" && hasCommandBefore && command[index - 1] !== ">" && !powershellCallOperator)) ? 1 : 0;
    if (separator === 0) continue;
    segments.push(command.slice(start, index));
    index += separator - 1;
    if (character === "\r" && command[index + 1] === "\n") index += 1;
    start = index + 1;
  }
  segments.push(command.slice(start));
  return segments;
}

interface ShellPathSegment {
  source: string;
  patchHeredoc?: { body: string; literal: boolean; closed: boolean };
  unresolvedHeredocExpansion?: boolean;
  unresolvedShellCode?: boolean;
  isolatedCasePrintfData?: boolean;
}

/** Remove POSIX line continuations, preserving quoted data and comment boundaries. */
function posixCommandLine(source: string): { line: string; next?: number } {
  let line = "";
  let quote: "\"" | "'" | undefined;
  let wordStart = true;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === "\\" && quote !== "'") {
      const next = source[index + 1];
      if (next === "\n") { index += 1; continue; }
      line += character;
      if (next !== undefined) { line += next; index += 1; }
      if (quote === undefined) wordStart = false;
      continue;
    }
    if (character === "\n" && quote === undefined) return { line, next: index + 1 };
    // A comment starts only at the beginning of an unquoted word. Its contents,
    // including quotes and backslashes, do not affect the terminating newline.
    if (character === "#" && quote === undefined && wordStart) {
      const newline = source.indexOf("\n", index);
      return newline < 0 ? { line } : { line, next: newline + 1 };
    }
    if (character === quote) quote = undefined;
    else if (quote === undefined && (character === "'" || character === "\"")) {
      quote = character;
      wordStart = false;
    } else if (quote === undefined) wordStart = /[ \t;|&()<>]/u.test(character);
    line += character;
  }
  return { line };
}

const POSIX_HEREDOC_HEADER = /^([\s\S]*?)(<<-?)[ \t]*('([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|([A-Za-z_][A-Za-z0-9_-]*))[ \t]*$/u;

/** Only discard nested literal data when every possible header consumer is known to be data-only. */
function posixNestedHeredocDataOnly(source: string): boolean {
  const { line } = posixCommandLine(source);
  let sawHeredoc = false;
  const safe = shellSegments(line, "posix").every(part => {
    const syntax = scanShellSyntax(part, "posix");
    if (syntax.unsafeExpansion || syntax.activeBrace) return false;
    const hasHeredoc = syntax.masked.includes("<<");
    const header = hasHeredoc ? POSIX_HEREDOC_HEADER.exec(part) : undefined;
    const head = unwrapEnvironmentCommand(words(header ? header[1]! : part));
    const executable = head[0]?.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
    if (!head.length || !(READ_ONLY_COMMANDS.has(executable ?? "") || executable === "tee")) return false;
    if (!hasHeredoc) return true;
    if (!header) return false;
    const operator = header[1]!.length;
    if (syntax.masked.slice(0, operator).includes("<<") || part[operator - 1] === "<" ||
        syntax.masked.slice(operator, operator + 2) !== "<<" || part[operator - 1] === "\\") return false;
    sawHeredoc = true;
    return true;
  });
  return safe && sawHeredoc;
}

/** Recognize only literal stdin that is directly interpreted as POSIX shell source. */
function posixNestedHeredocShellSource(source: string): boolean {
  const { line } = posixCommandLine(source);
  const syntax = scanShellSyntax(line, "posix");
  if (syntax.unsafeExpansion || syntax.activeBrace || /[;&]/u.test(syntax.masked) || line.includes("\\")) return false;
  const parts = shellSegments(line, "posix");
  if (parts.length < 1 || parts.length > 2 || (syntax.masked.match(/\|/gu)?.length ?? 0) !== parts.length - 1) return false;
  const header = POSIX_HEREDOC_HEADER.exec(parts[0]!);
  if (!header) return false;
  const operator = header[1]!.length;
  if (/[<>|]/u.test(scanShellSyntax(header[1]!, "posix").masked) ||
      syntax.masked.slice(operator, operator + 2) !== "<<") return false;
  if (parts.length === 2) {
    const consumer = unwrapEnvironmentCommand(words(header[1]!));
    if (consumer.length !== 1 || consumer[0]?.split("/").at(-1) !== "cat") return false;
  }
  const shell = parts.length === 1 ? header[1]! : parts[1]!;
  if (/[<>|]/u.test(scanShellSyntax(shell, "posix").masked)) return false;
  const tokens = unwrapEnvironmentCommand(words(shell));
  const executable = tokens[0]?.split("/").at(-1)?.toLowerCase();
  return /^(?:bash|sh|dash|ksh|zsh)$/u.test(executable ?? "") && tokens.slice(1).every(token => token === "-s");
}

/** A shell may reinterpret quoted strings through eval, a pipe, or another executable. */
function posixShellDataConsumersOnly(segments: readonly ShellPathSegment[]): boolean {
  return segments.every(({ source, patchHeredoc, unresolvedHeredocExpansion, unresolvedShellCode }) => {
    if (patchHeredoc || unresolvedHeredocExpansion || unresolvedShellCode) return false;
    const syntax = scanShellSyntax(source, "posix");
    if (syntax.activeBrace || /[<>]\(/u.test(syntax.masked)) return false;
    const tokens = unwrapEnvironmentCommand(words(source));
    if (!tokens.length) return true;
    const executable = tokens[0]?.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
    return READ_ONLY_COMMANDS.has(executable ?? "") || executable === "tee";
  });
}

function posixHeredocBody(source: string, start: number, delimiter: string, stripTabs: boolean, literal: boolean): { body: string; after: number; closed: boolean } {
  let cursor = start;
  let bodyEnd = source.length;
  let after = source.length;
  let closed = false;
  let foldedBody = "";
  while (cursor <= source.length) {
    const lineStart = cursor;
    let line = "";
    let end: number;
    do {
      end = source.indexOf("\n", cursor);
      const part = source.slice(cursor, end < 0 ? source.length : end);
      const trailingSlashes = /\\+$/u.exec(part)?.[0].length ?? 0;
      const continued = !literal && end >= 0 && trailingSlashes % 2 === 1;
      line += continued ? part.slice(0, -1) : part;
      cursor = end < 0 ? source.length + 1 : end + 1;
      if (!continued) break;
    } while (cursor <= source.length);
    // Bash folds unquoted continuations before <<- removes leading tabs. Tabs
    // at the start of a continuation fragment may therefore be interior data.
    const logicalLine = stripTabs ? line.replace(/^\t+/u, "") : line;
    if (logicalLine === delimiter) {
      bodyEnd = lineStart;
      after = end < 0 ? source.length : end + 1;
      closed = true;
      break;
    }
    if (stripTabs && !literal) foldedBody += logicalLine + (end < 0 ? "" : "\n");
    if (end < 0) break;
  }
  const body = stripTabs && !literal ? foldedBody : source.slice(start, bodyEnd);
  return { body: stripTabs && literal ? body.replace(/^\t+/gmu, "") : body, after, closed };
}

/** Unquoted heredocs remove unescaped backslash-newline before expanding their data. */
function foldHeredocContinuations(body: string): string {
  let folded = "";
  for (let index = 0; index < body.length; index += 1) {
    if (body[index] === "\\" && body[index + 1] === "\n") { index += 1; continue; }
    folded += body[index];
    if (body[index] === "\\" && index + 1 < body.length) folded += body[++index];
  }
  return folded;
}

const POSIX_COMMAND_PREFIXES = new Set(["if", "then", "elif", "else", "do", "while", "until"]);
const POSIX_UNPARSED_CONTROL_WORDS = new Set(["for", "select", "function", "case", "time", "coproc", "in", "fi", "esac", "done"]);
// This narrow arithmetic form contains no shell words or substitutions. More
// complex arithmetic keeps the existing conservative substitution handling.
const POSIX_LITERAL_ARITHMETIC = /^\$\(\([ \t\r\n0-9+\-*/%<>=!&|^~?:]+\)\)/u;

/** Quotes suppress substitutions in shell source, but not in unquoted heredoc data. */
function heredocSubstitutions(data: string, shellSource = false, dataOnlyContext = false): { commands: string[]; complete: boolean; unresolvedSource?: string } {
  const body = foldHeredocContinuations(data);
  const result: string[] = [];
  let complete = true;
  let unresolvedSource: string | undefined;
  let sourceQuote: "'" | "\"" | undefined;
  let sourceWordStart = true;
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index]!;
    if (character === "\\" && sourceQuote !== "'") {
      if (sourceQuote === undefined) sourceWordStart = false;
      index += 1;
      continue;
    }
    if (shellSource) {
      if (character === sourceQuote) { sourceQuote = undefined; continue; }
      if (sourceQuote === "'") continue;
      if (sourceQuote === undefined && (character === "'" || character === "\"")) {
        sourceQuote = character;
        sourceWordStart = false;
        continue;
      }
      if (character === "#" && sourceQuote === undefined && sourceWordStart) {
        const newline = body.indexOf("\n", index);
        if (newline < 0) break;
        index = newline;
        sourceWordStart = true;
        continue;
      }
    }
    if (body[index] === "`") {
      let end = index + 1;
      for (; end < body.length; end += 1) {
        if (body[end] === "\\") { end += 1; continue; }
        if (body[end] === "`") break;
      }
      if (end < body.length) { result.push(body.slice(index + 1, end)); index = end; }
      else complete = false;
      sourceWordStart = false;
      continue;
    }
    if (body[index] !== "$" || body[index + 1] !== "(") {
      if (sourceQuote === undefined) sourceWordStart = /[\s;|&()<>]/u.test(character);
      continue;
    }
    const arithmetic = POSIX_LITERAL_ARITHMETIC.exec(body.slice(index));
    if (arithmetic) { index += arithmetic[0].length - 1; sourceWordStart = false; continue; }
    const quotes: Array<"'" | "\"" | undefined> = [undefined];
    const starts: Array<number | undefined> = [index + 2];
    const wordStarts = [true];
    const commandPositions: Array<"command" | "argument" | "uncertain"> = ["command"];
    const heredocs: Array<Array<{ delimiter: string; literal: boolean; stripTabs: boolean }>> = [[]];
    const lineStarts = [index + 2];
    let end = index + 2;
    for (; end < body.length && quotes.length; end += 1) {
      const character = body[end]!;
      const quote = quotes.at(-1);
      const current = wordStarts.length - 1;
      if (character === "\\" && quote !== "'") {
        if (quote === undefined) wordStarts[current] = false;
        end += 1;
        continue;
      }
      if (character === quote) { quotes[quotes.length - 1] = undefined; continue; }
      if (quote === "'") continue;
      if (character === "`") {
        let close = end + 1;
        for (; close < body.length; close += 1) {
          if (body[close] === "\\") { close += 1; continue; }
          if (body[close] === "`") break;
        }
        if (close < body.length) { result.push(body.slice(end + 1, close)); end = close; }
        else complete = false;
        if (quote === undefined) wordStarts[current] = false;
        continue;
      }
      if (character === "$" && body[end + 1] === "(") {
        const arithmetic = POSIX_LITERAL_ARITHMETIC.exec(body.slice(end));
        if (arithmetic) { end += arithmetic[0].length - 1; wordStarts[current] = false; continue; }
        if (quote === undefined) wordStarts[current] = false;
        quotes.push(undefined); starts.push(end + 2); wordStarts.push(true);
        commandPositions.push("command"); heredocs.push([]); lineStarts.push(end + 2); end += 1; continue;
      }
      if (quote === "\"") continue;
      // As in posixCommandLine, # is a comment only at an unquoted word start.
      // Parentheses and quotes in that comment cannot end the substitution.
      if (character === "#" && wordStarts[current]) {
        const newline = body.indexOf("\n", end);
        if (newline < 0) { end = body.length; break; }
        end = newline - 1;
        wordStarts[current] = true;
        continue;
      }
      // A substitution may itself contain heredocs. Their bodies are parsed by
      // that inner shell, not as words or nested substitutions in its command
      // line. In particular, quoted bodies must not expose literal `$()` here.
      if (character === "<" && body[end + 1] === "<" && body[end - 1] !== "<") {
        const header = /^<<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|([A-Za-z_][A-Za-z0-9_-]*))(?=$|[ \t\n;|&<>()])/u.exec(body.slice(end));
        if (header) {
          heredocs[current]!.push({ delimiter: header[2] ?? header[3] ?? header[4]!,
            literal: header[2] !== undefined || header[3] !== undefined, stripTabs: header[1] === "-" });
          end += header[0].length - 1;
          wordStarts[current] = true;
          continue;
        }
        complete = false;
        unresolvedSource ??= body.slice(index + 2);
      }
      if (character === "\n" && heredocs[current]!.length) {
        let after = end + 1;
        const dataOnly = posixNestedHeredocDataOnly(body.slice(lineStarts[current], end));
        for (const header of heredocs[current]!) {
          const nested = posixHeredocBody(body, after, header.delimiter, header.stripTabs, header.literal);
          // Unquoted data expands regardless of quotes. Only proven shell stdin
          // can use shell-source quoting; unknown consumers retain conservative
          // data scanning because another interpreter may execute quoted text.
          const shellParts = header.literal && !dataOnly && dataOnlyContext && current === 0 &&
            posixNestedHeredocShellSource(body.slice(lineStarts[current], end)) ? shellPathSegments(nested.body, "posix") : undefined;
          const shellSource = shellParts !== undefined && posixShellDataConsumersOnly(shellParts);
          const sources = shellSource ? shellParts :
            !header.literal || !dataOnly ? [{ source: nested.body }] : [];
          for (const source of sources) {
            if (shellSource) result.push(source.source);
            if ("unresolvedHeredocExpansion" in source && source.unresolvedHeredocExpansion) {
              complete = false;
              unresolvedSource ??= source.source;
              continue;
            }
            const expansion = heredocSubstitutions(source.source, shellSource);
            result.push(...expansion.commands);
            if (!expansion.complete) {
              complete = false;
              unresolvedSource ??= expansion.unresolvedSource ?? nested.body;
            }
          }
          if (!nested.closed) {
            complete = false;
            unresolvedSource ??= body.slice(index + 2);
            after = body.length;
            break;
          }
          after = nested.after;
        }
        heredocs[current] = [];
        end = after - 1;
        wordStarts[current] = true;
        commandPositions[current] = "command";
        lineStarts[current] = after;
        continue;
      }
      // A case pattern's ')' is not the end of the surrounding substitution.
      // This scanner does not parse case clauses, so retain an unresolved marker.
      if (character === "c" && wordStarts[current] && commandPositions[current] !== "argument" &&
          /^case\s+[^;]*?\s+in(?:\s|\(|$)/u.test(body.slice(end))) {
        complete = false;
        unresolvedSource ??= body.slice(index + 2);
      }
      if (wordStarts[current] && commandPositions[current] === "command" && !/[\s;|&()<>]/u.test(character)) {
        const rest = body.slice(end);
        const assignment = /^[A-Za-z_][A-Za-z0-9_]*=[A-Za-z0-9_./-]*(?=$|[\s;|&()<>])/u.test(rest);
        const word = /^[A-Za-z_][A-Za-z0-9_./-]*(?=$|[\s;|&()<>])/u.exec(rest)?.[0] ??
          /^(['"])([A-Za-z_][A-Za-z0-9_./-]*)\1(?=$|[\s;|&()<>])/u.exec(rest)?.[2];
        commandPositions[current] = assignment ? "command" : word === undefined ? "uncertain" :
          POSIX_COMMAND_PREFIXES.has(word) ? "command" : POSIX_UNPARSED_CONTROL_WORDS.has(word) ? "uncertain" : "argument";
      }
      if (character === "'" || character === "\"") { quotes[quotes.length - 1] = character; wordStarts[current] = false; }
      else if (character === "(") {
        quotes.push(undefined); starts.push(undefined); wordStarts.push(true);
        commandPositions.push("command"); heredocs.push([]); lineStarts.push(end + 1);
      }
      else if (character === ")") {
        if (heredocs[current]!.length) { complete = false; unresolvedSource ??= body.slice(index + 2); }
        quotes.pop();
        const start = starts.pop();
        wordStarts.pop(); commandPositions.pop(); heredocs.pop(); lineStarts.pop();
        if (wordStarts.length) wordStarts[wordStarts.length - 1] = start === undefined;
        if (start !== undefined) result.push(body.slice(start, end));
      } else {
        if (character === "\n") lineStarts[current] = end + 1;
        if (/[\n;|&]/u.test(character)) commandPositions[current] = "command";
        else if ((character === "<" || character === ">") && commandPositions[current] === "command") commandPositions[current] = "uncertain";
        wordStarts[current] = /[\s;|&<>]/u.test(character);
      }
    }
    if (quotes.length === 0) index = end - 1;
    else complete = false;
    sourceWordStart = false;
  }
  return { commands: result, complete, ...(unresolvedSource === undefined ? {} : { unresolvedSource }) };
}

// This is deliberately not a case parser: only a complete literal printf in the
// entire stdin of a direct, isolated cat is recognized as artifact data. The
// substitution remains unresolved for write authorization.
const POSIX_CASE_PRINTF_DATA = /^[ \t\n]*\$\([ \t\n]*case[ \t\n]+[A-Za-z0-9_./-]+[ \t\n]+in[ \t\n]+[A-Za-z0-9_./-]+[ \t\n]*\)[ \t\n]*printf(?:[ \t\n]+'[^']*')+[ \t\n]*;;[ \t\n]*esac[ \t\n]*\)[ \t\n]*$/u;

function heredocSubstitutionSegments(body: string, dialect: ShellDialect, dataOnlyContext = false, isolatedCat = false): ShellPathSegment[] {
  const { commands, complete, unresolvedSource } = heredocSubstitutions(body, false, dataOnlyContext);
  const segments = commands.flatMap(command => shellPathSegments(command, dialect));
  if (!complete) segments.push({ source: unresolvedSource ?? "", unresolvedHeredocExpansion: true,
    ...(isolatedCat && POSIX_CASE_PRINTF_DATA.test(body) ? { isolatedCasePrintfData: true } : {}) });
  return segments;
}

/** Detect substitutions in one shell word, including concatenated quoted fragments. */
function posixCodeWordSubstitution(source: string): boolean {
  let quote: "'" | "\"" | undefined;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index]!;
    if (character === "\\" && quote !== "'") { index += 1; continue; }
    if (character === quote) { quote = undefined; continue; }
    if (quote === "'") continue;
    if (quote === undefined && (character === "'" || character === "\"")) { quote = character; continue; }
    if (quote === undefined && /\s/u.test(character)) return false;
    if (character === "`" || character === "$" && source[index + 1] === "(") return true;
  }
  return false;
}

/** Inspect the data a shell -c actually consumes, not just the cat producing it. */
function posixCommandCodeSegments(source: string): ShellPathSegment[] {
  const original = { source };
  const invocation = /^([\s\S]*?[ \t]-[A-Za-z]*c[A-Za-z]*[ \t]+)([\s\S]*)$/u.exec(source);
  if (!invocation) return [original];
  let tokens = words(invocation[1]!);
  while (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(tokens[0] ?? "")) tokens = tokens.slice(1);
  tokens = [...unwrapEnvironmentCommand(tokens)];
  const executable = tokens[0]?.split("/").at(-1)?.toLowerCase();
  if (!/^(?:bash|sh|dash|ksh|zsh)$/u.test(executable ?? "")) return [original];
  const argument = invocation[2]!;
  // Shells can continue consuming options after -c. Locate the code word without
  // treating expansions in later positional arguments as executable code.
  let code = argument;
  for (;;) {
    const option = /^(--|[-+][A-Za-z]+)[ \t]+/u.exec(code);
    if (!option) break;
    code = code.slice(option[0].length);
    if (option[1] === "--") break;
    if (/[oO]/u.test(option[1]!)) {
      const value = /^([A-Za-z][A-Za-z0-9_-]*|'[^']*'|"[^"`\\]*")[ \t]+/u.exec(code);
      if (!value) {
        const expansion = heredocSubstitutions(code, true);
        return !expansion.complete || expansion.commands.length
          ? [original, { source, unresolvedShellCode: true }] : [original];
      }
      if (posixCodeWordSubstitution(value[1]!)) return [original, { source, unresolvedShellCode: true }];
      code = code.slice(value[0].length);
    }
  }
  // Literal scripts keep their existing handling; quote concatenation cannot
  // hide an active substitution in the actual code word.
  if (!posixCodeWordSubstitution(code)) return [original];
  if (!tokens.slice(1).every(token => /^--?[A-Za-z][A-Za-z0-9-]*$/u.test(token))) {
    return [original, { source, unresolvedShellCode: true }];
  }
  const header = /^"\$\([ \t]*cat[ \t]+<<(-?)[ \t]*(?:'([A-Za-z_][A-Za-z0-9_-]*)'|"([A-Za-z_][A-Za-z0-9_-]*)"|([A-Za-z_][A-Za-z0-9_-]*))[ \t]*\n/u.exec(argument);
  if (header) {
    const literal = header[2] !== undefined || header[3] !== undefined;
    const body = posixHeredocBody(argument, header[0].length, header[2] ?? header[3] ?? header[4]!, header[1] === "-", literal);
    if (body.closed && /^[ \t\r\n]*\)"[ \t]*$/u.test(argument.slice(body.after)) && !/[$`\\]/u.test(body.body)) {
      // The existing extractor must understand the resulting shell source. An
      // opaque script cannot establish either artifact or write authority.
      const extraction = shellPaths(body.body, false);
      if (!extraction.ambiguous && !extraction.unresolvedPaths?.length) {
        return [original, ...shellPathSegments(body.body, "posix")];
      }
    }
  }
  return [original, { source, unresolvedShellCode: true }];
}

/** Keep direct literal stdin data out of shell statements; retain patch bodies for path extraction. */
function shellPathSegments(command: string, dialect: ShellDialect): ShellPathSegment[] {
  if (dialect !== "posix") return shellSegments(command, dialect).map(source => ({ source }));
  const result: ShellPathSegment[] = [];
  let remaining = command;
  while (remaining.length > 0) {
    const { line, next } = posixCommandLine(remaining);
    if (next === undefined) {
      result.push(...shellSegments(line, dialect).flatMap(posixCommandCodeSegments));
      break;
    }
    const before = shellSegments(line, dialect);
    const earlierHeredoc = before.slice(0, -1).some(part => scanShellSyntax(part, dialect).masked.includes("<<"));
    if (earlierHeredoc) {
      // Handle direct data consumers in header order. Unquoted bodies still need
      // inspection for substitutions; a later literal body must not hide them. A
      // downstream executable can consume an earlier heredoc as a script via a pipe.
      let sawHeredoc = false;
      const parts = before.map((part): { source: string; delimiter?: string; literal?: boolean; stripTabs?: boolean } | undefined => {
        const syntax = scanShellSyntax(part, dialect);
        if (!syntax.masked.includes("<<")) {
          const head = unwrapEnvironmentCommand(words(part));
          const executable = head[0]?.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
          return !sawHeredoc || !syntax.unsafeExpansion && (READ_ONLY_COMMANDS.has(executable ?? "") || executable === "tee")
            ? { source: part } : undefined;
        }
        sawHeredoc = true;
        const header = POSIX_HEREDOC_HEADER.exec(part);
        const head = header && unwrapEnvironmentCommand(words(header[1]!));
        const executable = head?.[0]?.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
        const operator = header?.[1]?.length ?? -1;
        if (!header || !head?.length || !(READ_ONLY_COMMANDS.has(executable ?? "") || executable === "tee") ||
            syntax.unsafeExpansion || syntax.activeBrace || syntax.masked.slice(0, operator).includes("<<") ||
            part[operator - 1] === "<" || syntax.masked.slice(operator, operator + 2) !== "<<" || part[operator - 1] === "\\") return undefined;
        return { source: header[1]!, delimiter: header[4] ?? header[5] ?? header[6]!,
          literal: header[4] !== undefined || header[5] !== undefined, stripTabs: header[2] === "<<-" };
      });
      if (parts.every(part => part !== undefined)) {
        const parsed: ShellPathSegment[] = [];
        let after = next;
        let complete = true;
        for (const part of parts) {
          parsed.push(...posixCommandCodeSegments(part!.source));
          if (part!.delimiter === undefined) continue;
          const body = posixHeredocBody(remaining, after, part!.delimiter, part!.stripTabs === true, part!.literal === true);
          if (!body.closed) { complete = false; break; }
          if (!part!.literal) {
            parsed.push(...shellPathSegments(body.body, dialect));
            // The raw data can resemble a quoted heredoc even though its own
            // substitutions still execute before the consumer receives it.
            parsed.push(...heredocSubstitutionSegments(body.body, dialect, true));
          }
          after = body.after;
        }
        if (complete) { result.push(...parsed); remaining = remaining.slice(after); continue; }
      }
      // If a later consumer is opaque, keep the ordinary fallback while still
      // inspecting substitutions in any preceding, independently parsed bodies.
      let after = next;
      for (const part of parts) {
        if (part === undefined) break;
        if (part.delimiter === undefined) continue;
        const body = posixHeredocBody(remaining, after, part.delimiter, part.stripTabs === true, part.literal === true);
        if (!part.literal) result.push(...heredocSubstitutionSegments(body.body, dialect));
        // Bash expands an unterminated unquoted body at EOF too.
        if (!body.closed) break;
        after = body.after;
      }
    }
    const source = before.at(-1) ?? "";
    const header = POSIX_HEREDOC_HEADER.exec(source);
    const head = header && unwrapEnvironmentCommand(words(header[1]!));
    const executable = head?.[0]?.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
    const operator = header?.[1]?.length ?? -1;
    const patch = head?.length === 1 && /^(?:apply_?patch)$/iu.test(executable ?? "");
    const dataOnly = READ_ONLY_COMMANDS.has(executable ?? "") || executable === "tee";
    const literal = header?.[4] !== undefined || header?.[5] !== undefined;
    const syntax = scanShellSyntax(source, dialect);
    if (!earlierHeredoc && header && head?.length && dataOnly && !literal &&
        !syntax.unsafeExpansion && !syntax.activeBrace && !syntax.masked.slice(0, operator).includes("<<") &&
        source[operator - 1] !== "<" && syntax.masked.slice(operator, operator + 2) === "<<" && source[operator - 1] !== "\\") {
      const body = posixHeredocBody(remaining, next, header[6]!, header[2] === "<<-", false);
      const isolatedCat = before.length === 1 && header[1]!.trim() === "cat" && body.closed &&
        !remaining.slice(body.after).trim();
      if (body.closed && !/[$`\\]/u.test(remaining.slice(next, body.after))) {
        // Unquoted data without expansions is still data for this consumer.
        result.push(...before.slice(0, -1).flatMap(posixCommandCodeSegments), { source: header[1]! });
        remaining = remaining.slice(body.after);
        continue;
      }
      result.push(...heredocSubstitutionSegments(body.body, dialect, true, isolatedCat));
    }
    // Only one direct heredoc is modeled. Earlier pipeline segments may own other
    // heredocs, and a quoted body can still be executable stdin for a shell.
    // Skip literal data only for known data consumers; retain other bodies for inspection.
    if (!header || !head?.length || !patch && (!dataOnly || !literal || syntax.unsafeExpansion || syntax.activeBrace) ||
        earlierHeredoc ||
        syntax.masked.slice(0, operator).includes("<<") || source[operator - 1] === "<" ||
        syntax.masked.slice(operator, operator + 2) !== "<<" || source[operator - 1] === "\\") {
      result.push(...before.flatMap(posixCommandCodeSegments));
      remaining = remaining.slice(next);
      continue;
    }
    result.push(...before.slice(0, -1).flatMap(posixCommandCodeSegments));
    const delimiter = header[4] ?? header[5] ?? header[6]!;
    const { body, after, closed } = posixHeredocBody(remaining, next, delimiter, header[2] === "<<-", literal);
    result.push({ source: header[1]!, ...(patch ? { patchHeredoc: { body, literal, closed } } : {}) });
    remaining = remaining.slice(after);
  }
  return result;
}

function usesPowerShell(name: string, command: string): boolean {
  return /^(?:powershell|pwsh)(?:$|[_-])/u.test(name) ||
    process.platform === "win32" && name === "shell" || /^\s*\$[A-Za-z_][A-Za-z0-9_]*\s*=/u.test(command) ||
    /^\s*&\s+(?:"[^"]+"|'[^']+'|\S+)/u.test(command);
}

/** Non-authorizing preflight view, using the same dialect and segments as path extraction. */
export function artifactInspectionSegments(command: string): { source: string; tool: string; artifact: boolean }[] {
  const inspect = (body: string, powershell: boolean, depth: number): { source: string; tool: string; artifact: boolean }[] =>
    shellPathSegments(body, powershell ? "powershell" : "posix").flatMap(({ source, unresolvedHeredocExpansion, unresolvedShellCode, isolatedCasePrintfData }) => {
      // An unknown command-substitution result is itself executable shell code.
      if (unresolvedShellCode) return [{ source, tool: "bash", artifact: true }];
      // An unsupported case clause can hide an artifact behind a pattern ')'.
      // Classify its actual uncertain source conservatively instead of skipping it.
      if (unresolvedHeredocExpansion) return !isolatedCasePrintfData && /(?:^|[\s;()])(?:curl(?:\.exe)?|invoke-webrequest|iwr|tar|find)(?=$|[\s;()])/iu.test(source)
        ? [{ source, tool: "bash", artifact: true }] : [];
      // Match the same literal, depth-one envelope accepted by shellPaths; an
      // unresolved sibling output must not hide its inner artifact commands.
      const literal = depth === 0 ? depthOnePowerShellLiteral(source) : undefined;
      if (literal !== undefined) return inspect(literal, true, depth + 1);
      let tokens = unwrapEnvironmentCommand(words(source));
      if (powershell && tokens[0] === "&") tokens = tokens.slice(1);
      const executable = tokens[0]?.replaceAll("\\", "/").split("/").at(-1)?.toLowerCase();
      return [{ source, tool: powershell ? "powershell" : "bash", artifact: /^(?:curl(?:\.exe)?|invoke-webrequest|iwr|tar|find)$/u.test(executable ?? "") }];
    });
  return inspect(command, usesPowerShell("bash", command), 0);
}

/** Prefixes before unquoted shell suffixes, including those after a declared envelope or redirect. */
export function* shellCommandPrefixes(command: string, dialect: ShellDialect): Generator<string> {
  const masked = scanShellSyntax(command, dialect).masked;
  for (let index = 0; index < masked.length; index += 1) {
    const character = masked[index]!;
    if (!";|><\r\n".includes(character) && !(character === "&" && masked.slice(0, index).trim())) continue;
    const base = command.slice(0, index);
    yield (character === ">" || character === "<" ? base.replace(/(?:^|\s)\d+$/u, "") : base).trim();
  }
}

/** The command before the first unquoted shell suffix. */
export function shellCommandBase(command: string, dialect: ShellDialect): string | undefined {
  for (const prefix of shellCommandPrefixes(command, dialect)) return prefix;
  return undefined;
}

function depthOnePowerShellLiteral(source: string): string | undefined {
  const match = /^\s*(?:"[^"]*(?:pwsh|powershell)(?:\.exe)?"|[^\s"']*(?:pwsh|powershell)(?:\.exe)?)\s+-noprofile\s+-command\s+'((?:''|[^'])*)'\s*$/iu.exec(source);
  return match?.[1].replaceAll("''", "'");
}

function commandIssue(segment: string, cause: string, hint: string): CommandIssue {
  return { segment: segment.trim().slice(0, 240), cause, hint };
}

function isLiteralPowerShellPath(value: string, literalDollar = false): boolean {
  return value.length > 0 && (literalDollar || !value.includes("$")) &&
    !/[\u0000-\u001f\u007f*?\[\]@(){},;|&`<>]/u.test(value);
}

function robocopyOutput(tokens: readonly string[], literalDollar: (index: number) => boolean): ShellTokenPath | undefined {
  if (tokens.length !== 4) return undefined;
  const source = tokens[1];
  const destination = tokens[2];
  const file = tokens[3];
  const literal = (value: string, index: number) => value.length > 0 &&
    (!value.includes("$") || literalDollar(index)) && !/[\u0000-\u001f\u007f*?]/u.test(value);
  if (
    !literal(source, 1) || !literal(destination, 2) || !literal(file, 3) ||
    file === "." || file === ".." || /[\\/]/u.test(file) ||
    source.startsWith("/") || destination.startsWith("/") || file.startsWith("/")
  ) return undefined;
  return { value: win32.join(destination, file), parts: [{ index: 2 }, { index: 3 }] };
}

/** Deliberately not a PowerShell evaluator. Only immutable, local path definitions in
 * one straight-line call are understood; scopes, reassignment and unknown expressions
 * never become path authority. The resolved destinations still go through checkPath. */
function powerShellPathValue(source: string, values: ReadonlyMap<string, string>, cwd?: string): string | undefined {
  if (/^\(Get-Location\)\.Path$/iu.test(source)) return cwd;
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/u.test(source)) return values.get(source.toLowerCase());
  const literal = /^(?:'([^']*)'|"([^"`$]*)")$/u.exec(source);
  if (literal) {
    const value = literal[1] ?? literal[2]!;
    return isLiteralPowerShellPath(value) ? value : undefined;
  }
  const join = /^Join-Path\s+(\$[A-Za-z_][A-Za-z0-9_]*|'[^']*'|"[^"`$]*")\s+('[^']*'|"[^"`$]*")$/iu.exec(source);
  if (!join) return undefined;
  const parent = powerShellPathValue(join[1]!, values, cwd), child = powerShellPathValue(join[2]!, values, cwd);
  if (!parent || !child || /^(?:[\\/]|[A-Za-z]:)/u.test(child)) return undefined;
  // Join-Path preserves relative parents; rebasing happens once, against the native cwd.
  return `${parent.replace(/[\\/]$/u, "")}/${child}`;
}

function shellPaths(command: string, powershell: boolean, depth = 0, cwd?: string): Extraction {
  const paths: string[] = [];
  const literalDollarPaths = new Set<number>();
  const entryPaths: number[] = [];
  const removedPaths: number[] = [];
  let applies = false;
  let ambiguous = false;
  let gitCommit = false;
  let gitAdds: string[] = [];
  const gitCommitAdds: string[][] = [];
  let gitMutation = false;
  let alternateIndexAdd = false;
  const gitIndexPaths: number[] = [];
  let gitAmbiguous = false;
  let gitContextChanged = false;
  let unresolvedExpansion = false;
  let remoteMutation = false;
  const createdDirectories: string[] = [];
  const requiredDirectories: string[] = [];
  const unresolvedPaths: string[] = [];
  let issue: CommandIssue | undefined;
  const redirection = /(?<![<>=!])(?:&|\d*)?(?:>>|>\||>)(?![=])/gu;
  const redirectionTarget = /^\s*("(?:\\.|[^"])*"|'[^']*'|&\d+|[^\s;&|<>]+)/u;
  const dialect: ShellDialect = powershell ? "powershell" : "posix";
  const segments = shellPathSegments(command, dialect);
  const pathValues = new Map<string, string>();
  const assignments = new Map<string, number>();
  const straightLine = powershell && !scanShellSyntax(command, dialect).activeBrace &&
    !/[|&]/u.test(scanShellSyntax(command, dialect).masked);
  let knownCwd = straightLine ? cwd : undefined;
  let definitionPrefix = true;
  for (const { source: segment } of segments) {
    const name = /^\s*(\$[A-Za-z_][A-Za-z0-9_]*)\s*=/u.exec(segment)?.[1]?.toLowerCase();
    if (name) assignments.set(name, (assignments.get(name) ?? 0) + 1);
  }
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex += 1) {
    const { source: segment, patchHeredoc, unresolvedHeredocExpansion, unresolvedShellCode } = segments[segmentIndex]!;
    if (unresolvedHeredocExpansion || unresolvedShellCode) {
      applies = true;
      ambiguous = true;
      unresolvedPaths.push(unresolvedShellCode ? "<shell-code-unresolved>" : "<heredoc-substitution-unresolved>");
      issue ??= commandIssue(unresolvedShellCode ? "<shell-code>" : "<heredoc-substitution>", "active-expansion", "use a complete, inspectable substitution");
      continue;
    }
    let source = segment.trim();
    let assignment = false;
    const syntax = scanShellSyntax(source, dialect);
    for (const match of syntax.masked.matchAll(redirection)) {
      const afterRedirect = source.slice(match.index + match[0].length);
      const targetMatch = redirectionTarget.exec(afterRedirect);
      const target = targetMatch?.[1];
      // Only an output redirect to this host's literal discard device is pathless.
      // Device mutations and real outputs in the same command still require their usual scope.
      const destination = target === undefined ? undefined : unquote(target);
      const incompleteTarget = target !== undefined && (hasUnresolvedOutputQuoting(target) ||
        !powershell && target.includes("\\") ||
        /^["']/u.test(target) && /^[^\s;&|<>]/u.test(afterRedirect.slice(targetMatch![0].length)));
      if (!incompleteTarget && destination !== undefined &&
          (process.platform === "win32" ? /^nul$/iu.test(destination) : destination === "/dev/null")) continue;
      applies = true;
      if (target === undefined || target.startsWith("&")) {
        ambiguous = true;
        issue ??= commandIssue(source, "redirect-target-unresolved", "name one manifest-scoped output path");
      } else {
        // A quoted prefix followed immediately by another word fragment is not the
        // whole redirect destination (e.g. 'allowed'$suffix). Do not authorize
        // its prefix as if it were the native shell's output path.
        if (incompleteTarget) unresolvedPaths.push(target);
        if (target.startsWith("'") && target.endsWith("'")) literalDollarPaths.add(paths.length);
        paths.push(destination!);
      }
    }
    if (syntax.unsafeExpansion) {
      definitionPrefix = false;
      pathValues.clear(); knownCwd = undefined;
      applies = true;
      ambiguous = true;
      unresolvedExpansion = true;
      // Native investigative shells still cannot execute an opaque Git mutation.
      const expandedTokens = words(source);
      let expandedCommand = unwrapEnvironmentCommand(expandedTokens);
      if (powershell && expandedCommand[0] === "&") expandedCommand = expandedCommand.slice(1);
      if (/(?:^|[\\/])apply_?patch(?=$|<)/iu.test(expandedCommand[0] ?? "")) unresolvedPaths.push("<patch-content-unresolved>");
      // A substitution's internal separator can put the subcommand in another segment.
      const gitConfig = expandedTokens.includes("-c");
      if (expandedTokens.some(token => /(?:^|[\\/])git(?:\.exe)?$/iu.test(token)) &&
        (gitConfig || expandedTokens.some(token => token === "add" || token === "commit"))) gitAmbiguous = true;
      issue ??= commandIssue(source, "active-expansion", "remove substitution and run a direct literal command");
      continue;
    }
    if (powershell) {
      if (/^\$env:GIT_[A-Za-z0-9_]+\s*=/iu.test(source)) gitContextChanged = true;
      const definition = /^(\$[A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/u.exec(source);
      if (straightLine && definitionPrefix && definition) {
        const name = definition[1]!.toLowerCase();
        const expression = definition[2]!.trim();
        const engineOwned = POWERSHELL_ENGINE_VARIABLES.has(name.slice(1));
        // A literal preference assignment can preserve command-name trust (including
        // the native ErrorActionPreference wrapper), without asserting its value.
        if (engineOwned && isLiteralPowerShellAssignment(expression)) continue;
        const value = !engineOwned && assignments.get(name) === 1 ? powerShellPathValue(expression, pathValues, knownCwd) : undefined;
        if (value !== undefined) { pathValues.set(name, value); continue; }
        pathValues.delete(name);
      }
      // An executable prefix can shadow Join-Path/Get-Location in this shell.
      // Later literal assignments cannot restore trust in those command names.
      definitionPrefix = false;
      const stripped = source.replace(/^\$[A-Za-z_][A-Za-z0-9_:]*\s*=\s*/u, "");
      assignment = stripped !== source;
      source = stripped;
      if (assignment) pathValues.clear();
      if (/^\$env:[A-Za-z_][A-Za-z0-9_]*$/iu.test(source) ||
          (assignment && isLiteralPowerShellAssignment(source))) continue;
    }
    const indexAssignment = powershell ? undefined : gitAddIndexAssignment(source);
    if (indexAssignment !== undefined) source = indexAssignment.command;
    const safePathUse = straightLine && !/[()[\]@`]/u.test(syntax.masked);
    const tokenMatches = [...source.matchAll(/user\.(?:name|email)=(?:"[^"\\]*"|'[^']*')(?=\s|$)|"(?:\\.|[^"])*"|'[^']*'|[^\s]+/giu)];
    const tokenSources = tokenMatches.map(match => match[0]);
    const rawTokens = tokenSources.map((token, index) => {
      // Strip syntax quotes once, while the original token still distinguishes an
      // inline quoted value from literal quotes inside a wholly quoted argument.
      const inlinePath = /^(--(?:output|directory)=)(.+)$/u.exec(token);
      const inlineIdentity = /^(user\.(?:name|email)=)("[^"\\]*"|'[^']*')$/iu.exec(token);
      const value = inlinePath ? inlinePath[1]! + unquote(inlinePath[2]!)
        : inlineIdentity ? inlineIdentity[1]! + unquote(inlineIdentity[2]!) : unquote(token);
      return index > 0 && safePathUse && !token.startsWith("'") && /^\$[A-Za-z_][A-Za-z0-9_]*$/u.test(value)
        ? pathValues.get(value.toLowerCase()) ?? value : value;
    });
    let tokens = unwrapEnvironmentCommand(rawTokens);
    if (powershell && tokens[0] === "&") tokens = tokens.slice(1);
    if (tokens.length === 0) continue;
    const incompleteSourceWord = (index: number): boolean => {
      const original = tokenMatches[rawTokens.length - tokens.length + index];
      if (original === undefined) return false;
      const next = source[original.index + original[0].length];
      return next !== undefined && !/[\s;&|<>]/u.test(next);
    };
    const noteIncompletePath = (index: number, prefix?: string, nativeOutput = true) => {
      const original = tokenSources[rawTokens.length - tokens.length + index];
      // This tokenizer does not decode POSIX escapes. A retained backslash is
      // filename data (or shell syntax), never proof of a normalized separator.
      if (incompleteSourceWord(index) || original !== undefined &&
          (hasUnresolvedOutputQuoting(original, prefix) || nativeOutput && !powershell && original.includes("\\"))) {
        unresolvedPaths.push(tokens[index]!);
      }
    };
    // A composed output is literal only if every dollar-bearing part was single-quoted.
    const isLiteralDollarPath = (path: ShellTokenPath): boolean => path.parts.length > 0 && path.parts.every(({ index, prefix }) => {
      const value = shellTokenPath(tokens, index, prefix).value;
      if (!value.includes("$")) return true;
      const original = tokenSources[rawTokens.length - tokens.length + index];
      if (original === undefined) return false;
      const singleQuoted = (source: string) => /^'[^']*'$/u.test(source);
      return singleQuoted(original) || prefix !== undefined && original.startsWith(prefix) && singleQuoted(original.slice(prefix.length));
    });
    const appendParsedPath = (path: ShellTokenPath, nativeOutput = true) => {
      for (const part of path.parts) noteIncompletePath(part.index, part.prefix, nativeOutput);
      if (isLiteralDollarPath(path)) literalDollarPaths.add(paths.length);
      paths.push(path.value);
    };
    const appendTokenPath = (path: string, index?: number, nativeOutput = true) => {
      appendParsedPath({ value: path, parts: index === undefined ? [] : [{ index }] }, nativeOutput);
    };
    // An extra contiguous fragment can make an otherwise recognized output form
    // unsupported; keep its known destination unresolved even in native-shell mode.
    const noteIncompleteOutputOptions = (outputOptions: readonly string[]) => {
      for (let index = 1; index < tokens.length; index += 1) {
        if (outputOptions.includes(tokens[index]!)) {
          if (index + 1 < tokens.length) noteIncompletePath(index + 1);
        } else {
          const prefix = outputOptions.find(option => option.endsWith("=") && tokens[index]!.startsWith(option));
          if (prefix !== undefined) noteIncompletePath(index, prefix);
        }
      }
    };
    const executable = tokens[0].replaceAll("\\", "/").split("/").at(-1)!.toLowerCase().replace(/^git\.exe$/u, "git");
    const commitArguments = executable === "git" ? gitCommitArguments(tokens) : undefined;
    // A commit preflight observes the native cwd/index, not a command-local replacement.
    // Keep opaque formatters usable, but never infer a repository after cd or GIT_* overrides.
    if (["cd", "chdir", "pushd", "popd", "set-location", "sl", "push-location", "pop-location"].includes(executable) ||
      rawTokens.slice(0, rawTokens.length - tokens.length).some(token => /^(?:--unset=)?GIT_[A-Za-z0-9_]+(?:=|$)/u.test(token)) ||
      (["export", "unset", "declare", "typeset", "readonly"].includes(executable) &&
        tokens.slice(1).some(token => /^GIT_[A-Za-z0-9_]+(?:=|$)/u.test(token))) ||
      /^(?:export\s+)?GIT_[A-Za-z0-9_]+=/u.test(source)) gitContextChanged = true;
    const operandIndices: number[] = [];
    const mkdirOptions = executable === "mkdir" && !powershell ? mkdirOperands(tokens, operandIndices) : undefined;
    const commandOperands = mkdirOptions?.paths ?? operands(tokens, operandIndices);
    // Only a single direct literal Remove-Item operand is an entry operation.
    // Unknown options (including recursion or filters) keep the existing path checks.
    const powerShellEntryOperand = (): number | undefined => {
      if (!powershell || !["rm", "remove-item"].includes(executable)) return undefined;
      let selected: number | undefined, named = false, force = false;
      for (let index = 1; index < tokens.length; index++) {
        const token = tokens[index]!;
        if (/^-force$/iu.test(token) && !force) { force = true; continue; }
        if (/^-(?:path|literalpath)$/iu.test(token) && !named && selected === undefined) {
          named = true;
          const next = tokens[++index];
          if (next === undefined || next.startsWith("-")) return undefined;
          selected = index;
          continue;
        }
        if (token.startsWith("-") || selected !== undefined) return undefined;
        selected = index;
      }
      if (selected === undefined || incompleteSourceWord(selected)) return undefined;
      const path = shellTokenPath(tokens, selected);
      return isLiteralPowerShellPath(path.value, isLiteralDollarPath(path)) && !/[\\/]$/u.test(path.value)
        ? selected : undefined;
    };
    const powerShellEntry = powerShellEntryOperand();
    if (powershell && syntax.activeBrace) {
      pathValues.clear(); knownCwd = undefined;
      if (segmentIndex > 0 && isSafePowerShellForEach(source)) continue;
      // A closing scope delimiter must not hide a cmdlet's unresolved destination
      // from the native-shell path checks, even when its surrounding script is opaque.
      if (POWERSHELL_WRITE_COMMANDS.has(executable)) {
        for (let index = 1; index < tokens.length - 1; index++) {
          if (/^-(?:path|literalpath|destination)$/iu.test(tokens[index]!)) appendTokenPath(tokens[index + 1]!, index + 1);
        }
      }
      applies = true;
      ambiguous = true;
      issue ??= commandIssue(source, "active-scriptblock", "use strict ForEach-Object { $_.Property } or a direct command");
    } else if (ALL_OPERAND_COMMANDS.has(executable)) {
      applies = true;
      if (!powershell && ["rm", "unlink", "rmdir"].includes(executable)) {
        entryPaths.push(...commandOperands.flatMap((path, i) => /[\\/]$/u.test(path) ? [] : [paths.length + i]));
      }
      if (["rm", "unlink"].includes(executable)) removedPaths.push(...commandOperands.map((_, i) => paths.length + i));
      const powerShellIndex = powerShellEntry === undefined ? -1 : operandIndices.indexOf(powerShellEntry);
      if (powerShellIndex >= 0) entryPaths.push(paths.length + powerShellIndex);
      commandOperands.forEach((path, index) => appendTokenPath(path, operandIndices[index]));
      if (executable === "mkdir" && (mkdirOptions?.parents ?? tokens.some((token) => token === "-p" || token === "--parents"))) {
        createdDirectories.push(...commandOperands);
      }
    } else if (LAST_OPERAND_COMMANDS.has(executable)) {
      applies = true;
      const destination = commandOperands.at(-1);
      if (destination === undefined) ambiguous = true;
      else appendTokenPath(destination, operandIndices.at(-1));
    } else if (executable === "mv") {
      applies = true;
      if (commandOperands.length < 2) ambiguous = true;
      // Multiple operands and directory targets have different destination semantics.
      const endOptions = tokens.indexOf("--");
      const options = tokens.slice(1, endOptions < 0 ? tokens.length : endOptions).filter(token => token.startsWith("-"));
      const entryMove = options.every(option => ["-f", "-i", "-n", "-v", "-T", "--force", "--interactive", "--no-clobber", "--verbose", "--no-target-directory"].includes(option)) &&
        (endOptions < 0 || tokens.slice(endOptions + 1).every(token => !token.startsWith("-")));
      if (!powershell && commandOperands.length === 2 && entryMove) {
        if (!/[\\/]$/u.test(commandOperands[0]!)) entryPaths.push(paths.length);
        if ((options.includes("-T") || options.includes("--no-target-directory")) && !/[\\/]$/u.test(commandOperands[1]!)) entryPaths.push(paths.length + 1);
      }
      commandOperands.forEach((path, index) => appendTokenPath(path, operandIndices[index]));
    } else if (executable === "tee") {
      applies = true;
      if (commandOperands.length === 0) ambiguous = true;
      commandOperands.forEach((path, index) => appendTokenPath(path, operandIndices[index]));
    } else if (/^curl(?:\.exe)?$/u.test(executable)) {
      applies = true;
      const destination = curlOutput(tokens);
      if (destination === undefined) {
        noteIncompleteOutputOptions(["-o", "--output", "--output="]);
        ambiguous = true;
        issue ??= commandIssue(source, "unsupported-curl-form", "use one literal HTTPS URL and one explicit -o output path");
      } else appendParsedPath(destination);
      if (destination !== undefined) requiredDirectories.push(dirname(destination.value));
    } else if (/^(?:invoke-webrequest|iwr)$/u.test(executable)) {
      applies = true;
      const destination = powerShellDownloadOutput(tokens);
      if (destination === undefined) {
        ambiguous = true;
        issue ??= commandIssue(source, "unsupported-webrequest-form", "use one literal HTTPS -Uri and one explicit -OutFile path");
      } else appendParsedPath(destination);
      if (destination !== undefined) requiredDirectories.push(dirname(destination.value));
    } else if (/^robocopy(?:\.exe)?$/u.test(executable)) {
      applies = true;
      const destination = robocopyOutput(tokens, index => isLiteralDollarPath(shellTokenPath(tokens, index)));
      if (destination === undefined) {
        if (powershell && tokens.length === 4) {
          for (const index of [2, 3]) {
            const part = shellTokenPath(tokens, index);
            if (part.value.includes("$") && !isLiteralDollarPath(part)) unresolvedPaths.push(part.value);
          }
        }
        ambiguous = true;
        issue ??= commandIssue(
          source,
          "unsupported-robocopy-form",
          "use literal Robocopy.exe <source-dir> <destination-dir> <single-file>",
        );
      } else {
        appendParsedPath(destination);
        requiredDirectories.push(dirname(destination.value));
      }
    } else if (executable === "tar") {
      const mode = tarMode(tokens);
      if (mode === undefined) {
        noteIncompleteOutputOptions(["-C", "--directory", "--directory="]);
        applies = true;
        ambiguous = true;
        issue ??= commandIssue(source, "unsupported-tar-form", "use literal tar listing or extraction with one explicit -C directory");
      } else if (!mode.readOnly) {
        applies = true;
        appendParsedPath(mode.extractTo!);
        requiredDirectories.push(mode.extractTo!.value);
      }
    } else if (executable === "find" && isDirectFindHash(tokens)) {
      // Exact member lookup plus sha256sum is read-only; a following tee owns any output path.
    } else if (executable === "copy-item") {
      applies = true;
      const destinations: ShellTokenPath[] = [];
      const sources: ShellTokenPath[] = [];
      const positional: ShellTokenPath[] = [];
      let unsupported = false;
      let force = false;
      for (let index = 1; index < tokens.length; index += 1) {
        const token = tokens[index]!;
        if (/^-(?:path|literalpath)$/iu.test(token)) {
          const candidate = tokens[index + 1];
          if (candidate !== undefined && !candidate.startsWith("-")) sources.push(shellTokenPath(tokens, index + 1));
          else unsupported = true;
          index += 1;
        } else if (/^-destination$/iu.test(token)) {
          const candidate = tokens[index + 1];
          if (candidate !== undefined && !candidate.startsWith("-")) destinations.push(shellTokenPath(tokens, index + 1));
          else unsupported = true;
          index += 1;
        } else if (/^-force$/iu.test(token)) {
          if (force) unsupported = true;
          force = true;
        } else if (token.startsWith("-")) {
          unsupported = true;
        } else if (!token.startsWith("-")) {
          positional.push(shellTokenPath(tokens, index));
        }
      }
      const namedForm = sources.length === 1 && destinations.length === 1 && positional.length === 0;
      const namedSourceForm = sources.length === 1 && destinations.length === 0 && positional.length === 1;
      const namedDestinationForm = sources.length === 0 && destinations.length === 1 && positional.length === 1;
      const positionalForm = sources.length === 0 && destinations.length === 0 && positional.length === 2;
      const copySource = namedForm || namedSourceForm
        ? sources[0]
        : namedDestinationForm || positionalForm
          ? positional[0]
          : undefined;
      const destination = namedForm || namedDestinationForm
        ? destinations[0]
        : namedSourceForm || positionalForm
          ? positional.at(-1)
          : undefined;
      if (powershell && destination !== undefined && destination.value.includes("$") && !isLiteralDollarPath(destination)) {
        unresolvedPaths.push(destination.value);
      }
      if (unsupported
        || copySource === undefined
        || destination === undefined
        || !isLiteralPowerShellPath(copySource.value, isLiteralDollarPath(copySource))
        || !isLiteralPowerShellPath(destination.value, isLiteralDollarPath(destination))) {
        ambiguous = true;
        issue ??= commandIssue(
          source,
          "unsupported-copy-item-form",
          "use one literal source, one literal destination, and optional -Force",
        );
      } else appendParsedPath(destination);
    } else if (POWERSHELL_WRITE_COMMANDS.has(executable)) {
      applies = true;
      const named: number[] = [];
      for (let index = 1; index < tokens.length - 1; index += 1) {
        if (/^-(?:path|literalpath|destination)$/iu.test(tokens[index])) named.push(index + 1);
      }
      const selectedIndices = named.length > 0 ? named : operandIndices.slice(0, 1);
      const selected = selectedIndices.map(index => tokens[index]!);
      if (selected.length === 0) ambiguous = true;
      const powerShellIndex = powerShellEntry === undefined ? -1 : selectedIndices.indexOf(powerShellEntry);
      if (powerShellIndex >= 0) entryPaths.push(paths.length + powerShellIndex);
      if (executable === "remove-item") removedPaths.push(...selected.map((_, i) => paths.length + i));
      selected.forEach((path, index) => appendTokenPath(path, selectedIndices[index]));
      if (executable === "new-item" && tokens.some((token, index) =>
        token.toLowerCase() === "-itemtype" && tokens[index + 1]?.toLowerCase() === "directory")) {
        createdDirectories.push(...selected);
      }
    } else if (/^(?:apply_?patch)$/iu.test(executable) || /(?:^|[\\/])apply_?patch(?=<)/iu.test(tokens[0]!)) {
      applies = true;
      const argumentMatch = tokenMatches[rawTokens.length - tokens.length + 1];
      const argument = argumentMatch?.[0];
      const singleQuoted = argument !== undefined && /^'[^']*'$/u.test(argument);
      const plainDoubleQuoted = argument !== undefined && /^"[^"$`\\]*"$/u.test(argument);
      // Output redirects are validated separately above; they are not patch arguments.
      const suffix = argumentMatch === undefined ? "" : source.slice(argumentMatch.index + argumentMatch[0].length);
      const outputRedirectsOnly = /^(?:\s*(?:&|\d*)?(?:>>|>\||>)(?![=])\s*(?:"(?:\\.|[^"])*"|'[^']*'|&?\d+|[^\s;&|<>]+))*\s*$/u.test(suffix);
      const literalArgument = /^(?:apply_?patch)$/iu.test(executable) && outputRedirectsOnly &&
        !incompleteSourceWord(1) && (singleQuoted || plainDoubleQuoted);
      const literalHeredoc = patchHeredoc?.closed && (patchHeredoc.literal || !/[$`\\]/u.test(patchHeredoc.body));
      const trusted = literalArgument || literalHeredoc;
      const selected = patchPaths(patchHeredoc?.body ?? (literalArgument ? unquote(argument!) : segment));
      if (selected.length === 0) ambiguous = true;
      if (!trusted || selected.length === 0) unresolvedPaths.push("<patch-content-unresolved>");
      if (trusted) for (let index = 0; index < selected.length; index += 1) literalDollarPaths.add(paths.length + index);
      paths.push(...selected);
    } else if (executable === "git" && tokens[1]?.toLowerCase() === "add") {
      applies = true;
      gitMutation = true;
      const selected = exactGitAddPaths(tokens);
      if (selected === undefined || !powershell && selected.some((_, index) =>
        !isLiteralPosixGitAddPath(tokenSources[rawTokens.length - selected.length + index]!))) {
        ambiguous = true; gitAmbiguous = true;
      } else {
        if (indexAssignment !== undefined) {
          alternateIndexAdd = true;
          gitIndexPaths.push(paths.length);
          // The assignment parser has already proven the complete value literal,
          // including a dollar sign inside a single-quoted pathname.
          literalDollarPaths.add(paths.length);
          paths.push(indexAssignment.path);
        }
        entryPaths.push(...selected.map((_, index) => paths.length + index));
        // Preserve the existing Git index-path contract, distinct from native outputs.
        selected.forEach((path, index) => appendTokenPath(path, tokens.length - selected.length + index, false));
        if (indexAssignment === undefined) gitAdds.push(...selected);
      }
    } else if (commitArguments !== undefined) {
      applies = true;
      gitMutation = true;
      if (isSafeGitCommit(commitArguments)) {
        gitCommit = true;
        gitCommitAdds.push(gitAdds);
        gitAdds = [];
      } else { ambiguous = true; gitAmbiguous = true; }
    } else if (executable === "git" && tokens[1] === "archive") {
      const archive = gitArchiveOutput(tokens);
      if (archive === undefined) {
        noteIncompleteOutputOptions(["-o", "--output", "--output="]);
        applies = true;
        ambiguous = true;
        issue ??= commandIssue(source, "unsupported-git-archive-form", "use git archive --format=tar --output=<scoped-file> <local-ref>");
      } else if (archive.output !== undefined) {
        applies = true;
        appendParsedPath(archive.output);
      }
    } else if (executable === "git" && isReadOnlyGitCommand(tokens)) {
      // Explicitly read-only git subcommands.
    } else if (/^gh(?:\.exe)?$/u.test(executable) && isRemoteOnlyGitHubCommand(tokens)) {
      // Remote operations are pathless, but parallel workers must distinguish reads from mutations.
      remoteMutation ||= isRemoteGitHubMutation(tokens);
    } else if (depth === 0 && /^(?:pwsh|powershell)(?:\.exe)?$/u.test(executable)) {
      const literal = depthOnePowerShellLiteral(source);
      if (literal === undefined) {
        applies = true;
        ambiguous = true;
        issue ??= commandIssue(source, "unsupported-pwsh-form", "use pwsh -NoProfile -Command '<literal>' at depth one");
      } else {
        const nested = shellPaths(literal, true, depth + 1, cwd);
        applies ||= nested.applies;
        ambiguous ||= nested.ambiguous;
        for (const path of nested.paths) {
          // Nested extraction already rejected unresolved variables; preserve its proof.
          literalDollarPaths.add(paths.length);
          paths.push(path);
        }
        gitCommit ||= nested.gitCommit === true;
        gitCommitAdds.push(...(nested.gitCommitAdds ?? []));
        gitMutation ||= nested.gitMutation === true;
        gitAmbiguous ||= nested.gitAmbiguous === true;
        remoteMutation ||= nested.remoteMutation === true;
        createdDirectories.push(...(nested.createdDirectories ?? []));
        requiredDirectories.push(...(nested.requiredDirectories ?? []));
        unresolvedPaths.push(...(nested.unresolvedPaths ?? []));
        issue ??= nested.issue;
      }
    } else if (!READ_ONLY_COMMANDS.has(executable)) {
      pathValues.clear(); knownCwd = undefined;
      applies = true;
      ambiguous = true;
      if ((powershell || !pythonDisplayData(source)) &&
        (executable === "git" || rawTokens.some(token => /(?:^|[\\/])git(?:\.exe)?$/iu.test(token))) &&
        tokens.slice(1).some(token => token === "add" || token === "commit")) gitAmbiguous = true;
      issue ??= commandIssue(source, "executable-not-allowlisted", "use a direct allowlisted read-only command");
    }
    // Even a read cmdlet can assign OutVariable or evaluate arguments. Do not carry
    // path facts across executable statements; only the definition prefix is modeled.
    pathValues.clear(); knownCwd = undefined;
  }
  const unresolved = paths.find((path, index) => path.includes("$") && !literalDollarPaths.has(index));
  if (unresolved !== undefined) {
    const error = new WriteDeniedError("manifest-scope", unresolved);
    error.knownPaths = paths.filter((path, index) => !path.includes("$") || literalDollarPaths.has(index));
    throw error;
  }
  return {
    applies,
    ambiguous,
    paths,
    ...(entryPaths.length ? { entryPaths } : {}),
    ...(removedPaths.length ? { removedPaths } : {}),
    ...(createdDirectories.length > 0 ? { createdDirectories } : {}),
    ...(requiredDirectories.length > 0 ? { requiredDirectories } : {}),
    ...(unresolvedPaths.length > 0 ? { unresolvedPaths } : {}),
    ...(gitCommit ? { gitCommit: true } : {}),
    ...(gitCommitAdds.length > 0 ? { gitCommitAdds } : {}),
    ...(gitMutation ? { gitMutation: true } : {}),
    ...(gitIndexPaths.length > 0 ? { gitIndexPaths } : {}),
    ...(gitAmbiguous || gitMutation && (unresolvedExpansion || gitContextChanged) || gitCommit && alternateIndexAdd ? { gitAmbiguous: true } : {}),
    ...(remoteMutation ? { remoteMutation: true } : {}),
    ...(issue ? { issue } : {}),
  };
}

function issuePath(issue: CommandIssue, formatCorrection = false): string {
  return `segment=${issue.segment}; cause=${issue.cause}; hint=${issue.hint}; ` + (formatCorrection
    ? "retry=after-format-correction; action=correct-format-within-current-manifest; preserve operation and destinations; otherwise return exact required correction to Coordinator"
    : "retry=false; action=return-denial-to-coordinator");
}

export function describeUnclassifiedCommand(tool: string, args: unknown): string | undefined {
  const extracted = extractWritePaths(tool, args);
  return extracted.ambiguous && extracted.issue !== undefined ? issuePath(extracted.issue) : undefined;
}

/** Shell tool names already supported by the write gate, including native suffixes. */
export function isShellTool(tool: string): boolean {
  return /^(?:bash|shell|powershell|pwsh)(?:$|[_-])/u.test(tool.toLowerCase());
}

/** Extract known write destinations; unknown shell executables fail closed as ambiguous. */
export function extractWritePaths(tool: string, args: unknown, toolDirectory?: string): Extraction {
  const name = tool.toLowerCase();
  const paths = directPaths(args);
  if (/^(?:write|edit)(?:$|[_-])/u.test(name)) return { applies: true, ambiguous: paths.length === 0, paths };
  if (/patch/u.test(name)) {
    const patch = isRecord(args) && typeof args.patchText === "string"
      ? args.patchText
      : isRecord(args) && typeof args.patch === "string" ? args.patch : undefined;
    const extracted = patch === undefined ? [] : patchPaths(patch);
    return { applies: true, ambiguous: extracted.length === 0, paths: [...paths, ...extracted] };
  }
  if (isShellTool(tool)) {
    const command = isRecord(args) && typeof args.command === "string" ? args.command : undefined;
    if (command === undefined) {
      const ambiguous = paths.length === 0;
      return {
        applies: paths.length > 0,
        ambiguous,
        paths,
        ...(ambiguous ? {
          issue: commandIssue("<missing-command>", "command-argument-missing", "provide one direct literal command"),
        } : {}),
      };
    }
    const powershell = usesPowerShell(name, command);
    // Native ShellTool defaults to Location, resolves an explicit workdir against it,
    // then resolves outputs against that cwd, never an unrelated manifest root.
    const workdir = toolDirectory === undefined ? undefined : resolve(toolDirectory,
      isRecord(args) && typeof args.workdir === "string" ? args.workdir : ".");
    const extracted = shellPaths(command, powershell, 0, workdir);
    const destinations = [...paths, ...extracted.paths];
    const rebase = (path: string): string => {
      if (workdir === undefined) return path;
      let normalized: ReturnType<typeof normalizeManifestPath>;
      try { normalized = normalizeManifestPath(path); }
      catch (error) { throw Object.assign(new WriteDeniedError("project-boundary", path, { cause: error }), { knownPaths: destinations }); }
      return normalized.kind === "absolute" ? normalized.path : resolve(workdir, normalized.path);
    };
    return {
      applies: extracted.applies || paths.length > 0,
      ambiguous: extracted.ambiguous,
      paths: destinations.map(rebase),
      ...(extracted.entryPaths ? { entryPaths: extracted.entryPaths.map(index => paths.length + index) } : {}),
      ...(extracted.removedPaths ? { removedPaths: extracted.removedPaths.map(index => paths.length + index) } : {}),
      ...(extracted.createdDirectories ? { createdDirectories: extracted.createdDirectories } : {}),
      ...(extracted.requiredDirectories ? { requiredDirectories: extracted.requiredDirectories } : {}),
      ...(extracted.unresolvedPaths ? { unresolvedPaths: extracted.unresolvedPaths } : {}),
      ...(extracted.gitCommit ? { gitCommit: true } : {}),
      // Preserve operand kind: Git resolves relative adds from the physical native cwd.
      ...(extracted.gitCommitAdds ? { gitCommitAdds: extracted.gitCommitAdds } : {}),
      ...(extracted.gitMutation ? { gitMutation: true } : {}),
      ...(extracted.gitIndexPaths ? { gitIndexPaths: extracted.gitIndexPaths.map(index => paths.length + index) } : {}),
      ...(extracted.gitAmbiguous ? { gitAmbiguous: true } : {}),
      ...(extracted.remoteMutation ? { remoteMutation: true } : {}),
      ...(extracted.issue ? { issue: extracted.issue } : {}),
    };
  }
  return { applies: false, ambiguous: false, paths: [] };
}

/** Heredoc bodies are input data unless a shell runs them: a Python `a > b` is not a redirect. */
function withoutHeredocBodies(command: string): string {
  const kept: string[] = [];
  const pending: { delimiter: string; tabs: boolean }[] = [];
  for (const line of command.split(/\r?\n/u)) {
    if (pending.length) {
      if ((pending[0]!.tabs ? line.replace(/^\t+/u, "") : line) === pending[0]!.delimiter) pending.shift();
      continue;
    }
    const shellCode = /(?:^|[\s;|&(/])(?:ba|da|z|k)?sh\b|\$\([ \t]*cat\b/u.test(line.slice(0, Math.max(0, line.indexOf("<<"))));
    if (shellCode) { kept.push(line); continue; }
    kept.push(line.replace(/(^|[^<])<<(-?)[ \t]*(?:'([^'\n]+)'|"([^"\n]+)"|\\?([A-Za-z_][\w-]*))/gu, (_all, before, tabs, single, double, bare) => {
      pending.push({ delimiter: single ?? double ?? bare, tabs: tabs === "-" });
      return before;
    }));
  }
  return kept.join("\n");
}

/**
 * Bookkeeping view of a Mission shell command: heredoc input removed and literal variables substituted.
 * It only estimates destinations; the native command is never rewritten and nothing unknown is refused.
 */
export function estimatedShellCommand(command: string): string {
  const text = withoutHeredocBodies(command);
  const values = new Map<string, string | undefined>();
  const substitute = (value: string): string => value.replace(/\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/gu,
    (all, braced, bare) => values.get(braced ?? bare) ?? all);
  for (const match of text.matchAll(/(?<=^|[\n;]|&&)[ \t]*(?:export[ \t]+)?([A-Za-z_]\w*)=('[^'\n]*'|"[^"\n]*"|[^\s;&|<>()'"]+)(?=[ \t]*(?:$|[\n;]|&&))/gmu)) {
    const value = substitute(match[2]!.replace(/^(['"])(.*)\1$/u, "$2"));
    // A reassigned or computed variable stays unknown.
    values.set(match[1]!, values.has(match[1]!) || /[$`*?\\\n]/u.test(value) ? undefined : value);
  }
  return values.size ? substitute(text) : text;
}

/** Known destinations of a Mission shell call. Syntax the parser cannot follow yields fewer paths, never a denial. */
export function estimateShellWrites(tool: string, args: unknown, toolDirectory: string): Extraction {
  if (!isRecord(args) || typeof args.command !== "string") return extractWritePaths(tool, args, toolDirectory);
  try { return extractWritePaths(tool, { ...args, command: estimatedShellCommand(args.command) }, toolDirectory); }
  catch (error) {
    if (!(error instanceof WriteDeniedError)) throw error;
    const workdir = resolve(toolDirectory, typeof args.workdir === "string" ? args.workdir : ".");
    return { applies: true, ambiguous: true, paths: (error.knownPaths ?? []).map(path => resolve(workdir, path)) };
  }
}

/** Files a Mission command stages by name, including `git -C dir add`. Naming them is the author's own scope statement. */
export function namedGitAdds(tool: string, args: unknown, toolDirectory: string): string[] {
  if (!isShellTool(tool) || !isRecord(args) || typeof args.command !== "string") return [];
  return gitSegments(args.command, resolve(toolDirectory, typeof args.workdir === "string" ? args.workdir : ".")).flatMap(segment => segment.named);
}

interface GitSegment { directory: string; verb: "add" | "commit"; named: string[]; broad: boolean }

/** Actual `git add`/`git commit` segments, whatever identity, config, timing or -C prefix they carry. */
function gitSegments(command: string, workdir: string): GitSegment[] {
  const text = estimatedShellCommand(command);
  const { masked } = scanShellSyntax(text, "posix");
  const result: GitSegment[] = [];
  let start = 0, cwd = workdir, previous = workdir;
  const outer: string[] = [];
  for (const boundary of [...masked.matchAll(/&&|\|\||[;|&\n(){}]/gu), { index: text.length, 0: "" }]) {
    const tokens = (text.slice(start, boundary.index).match(/(?:[^\s'"\\]|\\.|'[^']*'|"(?:\\.|[^"])*")+/gu) ?? [])
      .map(token => token.replace(/'([^']*)'|"((?:\\.|[^"])*)"/gu, (_all, single, double) => single ?? double));
    start = boundary.index + boundary[0].length;
    const segmentDirectory = cwd;
    if (["cd", "pushd", "popd"].includes(tokens[0] ?? "")) {
      const target = tokens.slice(1).find(token => token === "-" || !token.startsWith("-"));
      // A computed destination stays an estimate: the last directory known from the command itself.
      const next = target === "-" || tokens[0] === "popd" ? previous
        : target === undefined || /[$`*?]/u.test(target) ? cwd : resolve(cwd, target.replace(/^~(?=\/|$)/u, homedir()));
      previous = cwd; cwd = next;
    }
    // A subshell's directory ends with it.
    if (boundary[0] === "(") outer.push(cwd);
    else if (boundary[0] === ")" && outer.length) cwd = outer.pop()!;
    let index = 0;
    while (index < tokens.length && (/^[A-Za-z_]\w*=/u.test(tokens[index]!) ||
      ["env", "time", "command", "exec", "nice", "-p"].includes(basename(tokens[index]!)))) index++;
    // An explicit alternate index never touches what the user has staged.
    if (!/^git(?:\.exe)?$/u.test(basename(tokens[index] ?? "")) || tokens.slice(0, index).some(token => token.startsWith("GIT_INDEX_FILE="))) continue;
    let directory = segmentDirectory;
    for (index++; index < tokens.length && tokens[index]!.startsWith("-"); index++) {
      if (tokens[index] === "-C") directory = resolve(directory, tokens[++index] ?? ".");
      else if (tokens[index] === "-c") index++;
    }
    const verb = tokens[index], rest = tokens.slice(index + 1);
    if (verb !== "add" && verb !== "commit") continue;
    const end = rest.indexOf("--"), options = (end < 0 ? rest : rest.slice(0, end)).filter(token => token.startsWith("-"));
    // `git commit -- <paths>` takes only those files and leaves the rest of the index alone.
    const operands = rest.filter((token, i) => end >= 0 && i > end || verb === "add" && !token.startsWith("-"));
    if (verb === "commit" && operands.length && !options.some(token => token === "-i" || token === "--include")) {
      result.push({ directory, verb: "add", broad: false, named: operands.map(token => resolve(directory, token)) });
      continue;
    }
    const broad = verb === "commit" ? options.some(token => token === "--all" || /^-[a-z]*a[a-z]*$/u.test(token))
      : options.some(token => ["-A", "--all", "-u", "--update"].includes(token)) || operands.some(token => /^(?:\.|\.\/|:\/)$/u.test(token));
    result.push({ directory, verb, broad, named: operands.filter(token => !/^\.\/?$|^:/u.test(token) && !/[$*?\[`]/u.test(token)).map(token => resolve(directory, token)) });
  }
  return result;
}

/**
 * Bootstrap is intentionally narrower than the normal write extractor: only one native Write or
 * one single-file apply_patch envelope exposes enough structure to authorize a missing control file.
 */
export function bootstrapWritePaths(tool: string, args: unknown): readonly string[] | undefined {
  const name = tool.toLowerCase();
  if (name === "write") {
    const paths = directPaths(args);
    return paths.length === 1 ? paths : undefined;
  }
  if (name !== "apply_patch" || !isRecord(args) || typeof args.patchText !== "string") {
    return undefined;
  }
  const paths: string[] = [];
  let operationCount = 0;
  for (const line of args.patchText.split(/\r?\n/u)) {
    const operation = /^\*\*\* (Add|Update|Delete) File:\s*(.+?)\s*$/u.exec(line);
    if (operation !== null) {
      operationCount += 1;
      if (operation[1] === "Delete") return undefined;
      paths.push(operation[2]!);
    }
    if (/^\*\*\* Move to:/u.test(line) || /^\+\+\+\s/u.test(line)) return undefined;
  }
  return operationCount >= 1 && operationCount <= 2 && paths.length === operationCount ? paths : undefined;
}

export function isGitMutation(tool: string, args: unknown): boolean {
  return extractWritePaths(tool, args).gitMutation === true;
}

export function isRemoteMutation(tool: string, args: unknown): boolean {
  return extractWritePaths(tool, args).remoteMutation === true;
}

/**
 * Quoted segments and backslash escapes keep their contents; unquoted whitespace runs collapse so the
 * same command written with different spacing compares equal.
 */
export function normalizeCommand(command: string): string {
  let quote: "\"" | "'" | undefined;
  let escaped = false;
  let whitespace = false;
  let normalized = "";
  for (const character of command.trim()) {
    if (escaped) {
      normalized += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") escaped = true;
    if (quote !== undefined) {
      normalized += character;
      if (character === quote) quote = undefined;
    } else if (character === "\"" || character === "'") {
      if (whitespace && normalized.length > 0) normalized += " ";
      whitespace = false;
      quote = character;
      normalized += character;
    } else if (/\s/u.test(character)) {
      whitespace = true;
    } else {
      if (whitespace && normalized.length > 0) normalized += " ";
      whitespace = false;
      normalized += character;
    }
  }
  const callOperator = /^& (["'])((?:[A-Za-z]:[\\/]|\\\\|\/)[^\s"']+)\1(?= |$)/u.exec(normalized);
  return callOperator === null
    ? normalized
    : `${callOperator[2]}${normalized.slice(callOperator[0].length)}`;
}

function declaredCommandMatch(segment: string, declared: readonly string[]): string | undefined {
  const original = normalizeCommand(segment);
  const originalMatches = declared.filter((command) => normalizeCommand(command) === original);
  if (originalMatches.length === 1) return normalizeCommand(originalMatches[0]!);
  // Mission registration already stores this exact literal Python heredoc as -c.
  // Match the original native input to that same identity; retain its real exit,
  // timing, ordering and source binding instead of demanding a conversion-only rerun.
  let identity = segment;
  if (/[\r\n]/u.test(segment)) {
    try { identity = missionValidationCommand(segment); } catch { /* Other multiline inputs keep their original identity. */ }
  }
  const normalized = normalizeCommand(identity);
  const exact = declared.filter((command) => normalizeCommand(command) === normalized);
  if (exact.length === 1) return normalizeCommand(exact[0]!);
  const firstSpace = normalized.indexOf(" ");
  const executable = firstSpace === -1 ? normalized : normalized.slice(0, firstSpace);
  const suffix = firstSpace === -1 ? "" : normalized.slice(firstSpace);
  if (isAbsolute(executable)) return undefined;
  const equivalent = declared.map(normalizeCommand).filter((command) => {
    const boundary = command.indexOf(" ");
    const declaredExecutable = boundary === -1 ? command : command.slice(0, boundary);
    const declaredSuffix = boundary === -1 ? "" : command.slice(boundary);
    return isAbsolute(declaredExecutable) && basename(declaredExecutable) === executable && declaredSuffix === suffix;
  });
  return equivalent.length === 1 ? equivalent[0] : undefined;
}

/** Canonicalize only an exact or unambiguous basename-shortened sequence of declared validations. */
export function canonicalDeclaredValidationSequence(command: string, declared: ReadonlySet<string>): string | undefined {
  return canonicalDeclaredValidationMembers(command, declared)?.join(" && ");
}

/** Preserve ordered members (including repeats) without splitting quoted text or substring matching. */
export function canonicalDeclaredValidationMembers(command: string, declared: ReadonlySet<string> | readonly string[], occurrence = 0): string[] | undefined {
  const normalized = normalizeCommand(command);
  // A declared composite is ONE required execution, not inferred successes of its shell members.
  const identities = [...new Set(declared)];
  const atomic = declaredCommandMatch(command, identities);
  if (atomic !== undefined) return [atomic];
  const segments = shellSegments(command, "posix").map((segment) => segment.trim()).filter(Boolean);
  if (segments.length === 0 || normalized !== segments.map(normalizeCommand).join(" && ")) return undefined;
  if (Array.isArray(declared)) {
    const ordered = declared as readonly string[];
    if (!ordered.length) return undefined;
    const from = (position: number): string[] | undefined => {
      const result: string[] = [];
      for (let start = 0; start < segments.length;) {
        const expected = ordered[(position + result.length) % ordered.length]!;
        let matched = false;
        for (let end = start + 1; end <= segments.length; end++) {
          const member = declaredCommandMatch(segments.slice(start, end).join(" && "), [expected]);
          if (member === undefined) continue;
          result.push(member); start = end; matched = true; break;
        }
        if (!matched) return undefined;
      }
      return result;
    };
    return from(occurrence) ?? (occurrence ? from(0) : undefined);
  }
  // Coalescing may include composite declarations too. Prefer complete declared identities at
  // each boundary; never accept a partial composite or an undeclared trailing shell command.
  const matched = new Map<number, string[] | undefined>();
  const sequence = (start: number): string[] | undefined => {
    if (start === segments.length) return [];
    if (matched.has(start)) return matched.get(start);
    for (let end = segments.length; end > start; end--) {
      const member = declaredCommandMatch(segments.slice(start, end).join(" && "), identities);
      if (member === undefined) continue;
      const rest = sequence(end);
      if (rest) { const result = [member, ...rest]; matched.set(start, result); return result; }
    }
    matched.set(start, undefined);
    return undefined;
  };
  return sequence(0);
}

/** Observation only, never shell authority. A successful native && chain can prove
 * its exact declared tail after diagnostics/empty-directory cleanup. The caller
 * must retain the real exit and the snapshot captured BEFORE the whole command. */
export function canonicalObservedValidationMembers(command: string, declared: ReadonlySet<string> | readonly string[], occurrence = 0): string[] | undefined {
  const exact = canonicalDeclaredValidationMembers(command, declared, occurrence);
  if (exact) return exact;
  const syntax = scanShellSyntax(command, "posix");
  // Do not infer a tail through comments, expansions, redirection, subshells or
  // shell-state changes. Unsupported observations leave existing authority alone.
  if (syntax.unsafeExpansion || syntax.activeBrace || /[\\#$()<>`]/u.test(syntax.masked)) return undefined;
  const segments = shellSegments(command, "posix").map(segment => segment.trim());
  if (segments.length < 2 || segments.some(segment => !segment) ||
      normalizeCommand(command) !== segments.map(normalizeCommand).join(" && ")) return undefined;
  const identities = [...new Set(declared)];
  for (let start = 1; start < segments.length; start++) {
    const prefix = segments[start - 1]!;
    // Never discard an ordered declared occurrence to find a later matching tail.
    if (declaredCommandMatch(prefix, identities) !== undefined) return undefined;
    if (prefix.includes("`")) return undefined;
    const extracted = shellPaths(prefix, false);
    const cleanup = /^rmdir(?:\s|$)/u.test(prefix);
    if (extracted.ambiguous || extracted.remoteMutation || extracted.gitMutation || extracted.applies && !cleanup) return undefined;
    const members = canonicalDeclaredValidationMembers(segments.slice(start).join(" && "), declared, occurrence);
    if (members) return members;
  }
  return undefined;
}

/** Unbound sessions may invoke only tools whose complete input is known to be read-only. */
export function isKnownReadOnlyTool(
  tool: string,
  args: unknown,
  additionalReadOnlyTools: ReadonlySet<string> = new Set(),
): boolean {
  const name = tool.toLowerCase();
  if (READ_ONLY_TOOLS.has(name) || additionalReadOnlyTools.has(name)) return true;
  if (!isShellTool(tool)) return false;
  const extraction = extractWritePaths(tool, args);
  return !extraction.applies && !extraction.ambiguous && extraction.remoteMutation !== true;
}

async function nearestExistingRealPath(path: string): Promise<string> {
  let candidate = path;
  while (true) {
    try {
      await lstat(candidate);
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") throw error;
      const parent = resolve(candidate, "..");
      if (parent === candidate) throw error;
      candidate = parent;
      continue;
    }
    return await realpath(candidate);
  }
}

function toggledCaseProbe(path: string): { original: string; alternate: string } | undefined {
  let candidate = resolve(path);
  while (true) {
    const name = basename(candidate);
    const index = [...name].findIndex((character) => /[A-Za-z]/u.test(character));
    if (index >= 0) {
      const characters = [...name];
      const character = characters[index]!;
      characters[index] = character === character.toLowerCase()
        ? character.toUpperCase()
        : character.toLowerCase();
      return {
        original: candidate,
        alternate: resolve(candidate, "..", characters.join("")),
      };
    }
    const parent = resolve(candidate, "..");
    if (parent === candidate) return undefined;
    candidate = parent;
  }
}

async function isCaseInsensitivePath(path: string): Promise<boolean> {
  if (process.platform === "win32") return true;
  const probe = toggledCaseProbe(path);
  if (probe === undefined || probe.alternate === probe.original) return false;
  try {
    return resolve(await realpath(probe.alternate)) === resolve(await realpath(probe.original));
  } catch {
    return false;
  }
}

async function canonicalPotentialPath(path: string): Promise<string> {
  let candidate = resolve(path);
  const missing: string[] = [];
  while (true) {
    try {
      const realCandidate = await realpath(candidate);
      const canonical = resolve(realCandidate, ...missing);
      return await isCaseInsensitivePath(candidate)
        ? canonical.toLowerCase()
        : canonical;
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") throw error;
      const parent = resolve(candidate, "..");
      if (parent === candidate) throw error;
      missing.unshift(basename(candidate));
      candidate = parent;
    }
  }
}

async function isSymbolicLink(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isSymbolicLink();
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return false;
    throw error;
  }
}

function isWithin(root: string, target: string): boolean {
  const path = relative(root, target);
  return path === "" || (!path.startsWith("..") && !isAbsolute(path));
}

async function canonicalManifestScopes(
  project: ProjectPaths,
  entries: readonly string[],
  appExecPins?: Map<string, AppExecLinkIdentity>,
): Promise<readonly string[]> {
  const scopes = await Promise.all(entries.map(async (entry) => {
    const normalized = normalizeManifestScope(entry);
    const absolute = normalized.kind === "relative"
      ? project.absolute(normalized.path)
      : resolve(normalized.path);
    const pinned = appExecPins?.get(absolute);
    if (pinned) {
      if (normalized.directory || !await pinnedAppExecLinkMatchesOrIsMissing(absolute, pinned)) {
        throw new Error("app-exec-entry-changed");
      }
      return pinned.canonicalEntry;
    }
    try {
      return await canonicalPotentialPath(absolute);
    } catch (error) {
      // An AppExecLink grants only its exact directory entry, never its target
      // or descendants. Other errors and all directory declarations stay strict.
      if (normalized.directory || !isRecord(error) || !["EACCES", "EPERM"].includes(String(error.code))) throw error;
      const entry = await inspectAppExecLink(absolute);
      if (!entry) throw error;
      const concurrent = appExecPins?.get(absolute);
      if (concurrent && !sameAppExecLink(concurrent, entry)) throw new Error("app-exec-entry-changed");
      appExecPins?.set(absolute, entry);
      return entry.canonicalEntry;
    }
  }));
  return [...new Set(scopes)];
}

/** Canonical scopes let sibling worker bindings reject equal or ancestor ownership. */
export async function canonicalManifestWriteScopes(
  project: ProjectPaths,
  manifest: OperationManifest,
  appExecPins?: Map<string, AppExecLinkIdentity>,
): Promise<readonly string[]> {
  return await canonicalManifestScopes(project, manifest.write, appExecPins);
}

export async function canonicalManifestReadScopes(
  project: ProjectPaths,
  manifest: OperationManifest,
): Promise<readonly string[]> {
  return await canonicalManifestScopes(project, manifest.read);
}

export function writeScopesOverlap(left: readonly string[], right: readonly string[]): boolean {
  return left.some((leftPath) =>
    right.some((rightPath) => isWithin(leftPath, rightPath) || isWithin(rightPath, leftPath))
  );
}

export async function createProjectPaths(rootCandidate: string): Promise<ProjectPaths> {
  const root = resolve(rootCandidate);
  const realRoot = await realpath(root);
  return {
    root,
    absolute: (relativePath) => resolve(root, relativePath),
    async contains(path): Promise<boolean> {
      const absolute = resolve(path);
      return isWithin(root, absolute) && isWithin(realRoot, await nearestExistingRealPath(absolute));
    },
    async toRelativePath(path): Promise<string> {
      const relativePath = isAbsolute(path) ? relative(root, resolve(path)) : path;
      const normalized = normalizeRelativePath(relativePath);
      const absolute = resolve(root, normalized);
      if (!isWithin(root, absolute) || !isWithin(realRoot, await nearestExistingRealPath(absolute))) {
        throw new WriteDeniedError("project-boundary", normalized);
      }
      return normalized;
    },
  };
}

export async function createWriteGate(project: ProjectPaths, value: unknown, toolDirectory = project.root,
  validationOverride?: readonly string[], previousAppExecPins?: ReadonlyMap<string, AppExecLinkIdentity>): Promise<WriteGate> {
  const validated = validateOperationManifestSchema(value);
  if (!validated.ok) throw new WriteDeniedError("manifest-unavailable", "<unknown>");
  const manifest: OperationManifest = validated.value;
  // A build or test command may touch any path its toolchain owns, so it can never be classified by
  // path extraction. The manifest already declares the commands this candidate is allowed to run,
  // so an exact match against that declaration is the only accepted form.
  const validationCommands = validationOverride ?? manifest.validation;
  const declaredValidation = new Set(validationCommands.map(normalizeCommand));
  const declaredDirectories = new Set<string>();
  for (const command of validationCommands) {
    let directories: readonly string[];
    try {
      directories = extractWritePaths("bash", { command }).createdDirectories ?? [];
    } catch (error) {
      if (!(error instanceof WriteDeniedError)) throw error;
      // Directory inference is optional, unlike exact declared-command authority.
      // An unresolved output must not prevent binding or grant a directory scope.
      continue;
    }
    for (const directory of directories) {
      try {
        const normalized = normalizeManifestPath(directory);
        if (normalized.kind === "relative") declaredDirectories.add(normalized.path);
      } catch {
        // Invalid command paths remain governed by normal extraction and manifest checks.
      }
    }
  }
  const writable = new Set<string>();
  const explicitDirectories = new Set<string>();
  const externalEntries: string[] = [];
  const appExecEntries = new Map(previousAppExecPins);
  try {
    for (const entry of manifest.write) {
      const normalized = normalizeManifestScope(entry);
      if (normalized.directory) explicitDirectories.add(normalized.path);
      if (normalized.kind === "relative") writable.add(normalized.path);
      else {
        if (!isAbsolute(normalized.path)) throw new RelativePathError("absolute");
        externalEntries.push(resolve(normalized.path));
      }
    }
  } catch (error) {
    throw new WriteDeniedError("manifest-unavailable", "<unknown>", { cause: error });
  }
  for (const [path, pinned] of appExecEntries) {
    const declaredDirectory = manifest.write.some(entry => {
      const scope = normalizeManifestScope(entry);
      const absolute = scope.kind === "relative" ? project.absolute(scope.path) : resolve(scope.path);
      return scope.directory && absolute === path;
    });
    if (declaredDirectory) throw new WriteDeniedError("manifest-unavailable", "<unknown>");
    if (!await pinnedAppExecLinkMatchesOrIsMissing(path, pinned)) {
      throw new WriteDeniedError("manifest-unavailable", "<unknown>");
    }
  }
  // A missing relative descendant is a directory scope when its parent is also declared.
  // This authorizes files below the bounded child without widening the parent declaration.
  const inferredDirectories = new Set([...writable].filter((candidate) =>
    [...writable].some((other) => other !== candidate && candidate.startsWith(`${other}/`))
  ));
  const writableDirectories: { path: string; realPath: string }[] = [];
  for (const path of writable) {
    try {
      const metadata = await lstat(project.absolute(path));
      if (metadata.isDirectory()) {
        writableDirectories.push({ path, realPath: await realpath(project.absolute(path)) });
      }
    } catch (error) {
      if ((explicitDirectories.has(path) || declaredDirectories.has(path) || inferredDirectories.has(path)) &&
        isRecord(error) && error.code === "ENOENT") {
        writableDirectories.push({ path, realPath: await nearestExistingRealPath(project.absolute(path)) });
      }
      // Other missing, inaccessible, and concurrently changed paths remain exact-only scopes.
    }
  }
  const writableDirectoryPaths = new Set(writableDirectories.map(({ path }) => path));
  const exactWritable = new Set([...writable].filter((path) => !writableDirectoryPaths.has(path)));
  const isWritable = async (normalized: string): Promise<boolean> => {
    if (writable.has(normalized)) return true;
    const scopes = writableDirectories.filter((scope) => normalized.startsWith(`${scope.path}/`));
    if (scopes.length === 0) return false;
    try {
      const realTarget = await nearestExistingRealPath(project.absolute(normalized));
      return scopes.some((scope) => isWithin(scope.realPath, realTarget));
    } catch {
      return false;
    }
  };
  const externalDirectories: { path: string; realPath: string }[] = [];
  const externalFiles: { path: string; realPath?: string; anchorRealPath: string }[] = [];
  const linkEntries = new Map<string, string>();
  const rememberLink = async (path: string, anchor: string, directory: boolean) => {
    linkEntries.set(path, anchor);
    if (process.platform !== "win32") return;
    const previous = appExecEntries.get(path);
    try {
      await realpath(path);
      if (previous) throw new WriteDeniedError("manifest-unavailable", "<unknown>");
    }
    catch (error) {
      if (error instanceof WriteDeniedError) throw error;
      if (isRecord(error) && ["EACCES", "EPERM"].includes(String(error.code))) {
        const identity = await inspectAppExecLink(path);
        if (previous && (!identity || !sameAppExecLink(previous, identity))) {
          throw new WriteDeniedError("manifest-unavailable", "<unknown>");
        }
        if (identity) {
          if (directory) throw new WriteDeniedError("manifest-unavailable", "<unknown>");
          appExecEntries.set(path, identity);
        }
      } else if (previous) {
        throw new WriteDeniedError("manifest-unavailable", "<unknown>");
      }
    }
  };
  for (const path of [...exactWritable].map(path => project.absolute(path))) {
    if (await isSymbolicLink(path)) {
      const relativePath = relative(project.root, path).replaceAll("\\", "/");
      await rememberLink(path, await realpath(dirname(path)), explicitDirectories.has(relativePath));
    }
  }
  for (const path of externalEntries) {
    try {
      const metadata = await lstat(path);
      if (metadata.isSymbolicLink()) {
        // An exact link grants its entry, not its target or descendants.
        const anchorRealPath = await realpath(dirname(path));
        await rememberLink(path, anchorRealPath, explicitDirectories.has(path.replaceAll("\\", "/")));
        externalFiles.push({ path, anchorRealPath });
        continue;
      }
      if (metadata.isDirectory()) {
        externalDirectories.push({ path, realPath: await realpath(path) });
      } else {
        externalFiles.push({ path, realPath: await realpath(path), anchorRealPath: await realpath(resolve(path, "..")) });
      }
    } catch (error) {
      if (error instanceof WriteDeniedError) throw error;
      if (!isRecord(error) || error.code !== "ENOENT") {
        throw new WriteDeniedError("manifest-unavailable", "<unknown>", { cause: error });
      }
      if (explicitDirectories.has(path.replaceAll("\\", "/"))) {
        externalDirectories.push({ path, realPath: await nearestExistingRealPath(path) });
      } else externalFiles.push({ path, anchorRealPath: await nearestExistingRealPath(resolve(path, "..")) });
    }
  }
  const matchingExternalScopes = (absolute: string) => ({
    files: externalFiles.filter((scope) => scope.path === absolute),
    directories: externalDirectories.filter((scope) => isWithin(scope.path, absolute)),
  });
  const isExternalWritable = async (absolute: string): Promise<boolean> => {
    const scopes = matchingExternalScopes(absolute);
    for (const scope of scopes.files) {
      if (await isSymbolicLink(absolute)) return false;
      try {
        const targetRealPath = await realpath(absolute);
        if (scope.realPath !== undefined) return isWithin(scope.realPath, targetRealPath) && isWithin(targetRealPath, scope.realPath);
        return isWithin(scope.anchorRealPath, targetRealPath);
      } catch (error) {
        if (!isRecord(error) || error.code !== "ENOENT") return false;
        try {
          return isWithin(scope.anchorRealPath, await nearestExistingRealPath(resolve(absolute, "..")));
        } catch {
          return false;
        }
      }
    }
    if (scopes.directories.length === 0) return false;
    try {
      const realTarget = await nearestExistingRealPath(absolute);
      return scopes.directories.some((scope) => isWithin(scope.realPath, realTarget));
    } catch {
      return false;
    }
  };
  const checkPath = async (path: string): Promise<void> => {
    let manifestPath: ReturnType<typeof normalizeManifestPath>;
    try {
      manifestPath = normalizeManifestPath(path);
    } catch (error) {
      if (error instanceof RelativePathError) {
        throw new WriteDeniedError("project-boundary", path, { cause: error });
      }
      throw error;
    }
    const absolutePath = resolve(project.root, manifestPath.path);
    // A pinned AppExecLink can only be used through the entry-only branch below.
    // A replacement regular file must not acquire follow/write permission.
    if (appExecEntries.has(absolutePath)) throw new WriteDeniedError("manifest-scope", path);
    const entryAnchor = linkEntries.get(absolutePath);
    if (entryAnchor !== undefined && await realpath(dirname(absolutePath)) !== entryAnchor) {
      throw new WriteDeniedError("manifest-scope", path);
    }
    if (await isSymbolicLink(absolutePath)) {
      // Following a link needs independent permission for its current target. Entry
      // permission alone never grants target writes, including after a link swap.
      try { await checkPath(await realpath(absolutePath)); }
      catch (error) { throw new WriteDeniedError("manifest-scope", path, { cause: error }); }
      return;
    }
    if (manifestPath.kind === "absolute") {
      if (!isAbsolute(manifestPath.path)) throw new WriteDeniedError("project-boundary", path);
      const absolute = resolve(manifestPath.path);
      if (await project.contains(absolute)) {
        const normalized = await project.toRelativePath(absolute);
        if (!await isWritable(normalized) && !await isExternalWritable(absolute)) throw new WriteDeniedError("manifest-scope", normalized);
        return;
      }
      const scopes = matchingExternalScopes(absolute);
      if (scopes.files.length === 0 && scopes.directories.length === 0) {
        throw new WriteDeniedError("project-boundary", path);
      }
      if (!await isExternalWritable(absolute)) throw new WriteDeniedError("manifest-scope", path);
      return;
    }
    let normalized: string;
    try {
      normalized = await project.toRelativePath(manifestPath.path);
    } catch (error) {
      if (error instanceof WriteDeniedError) throw error;
      if (error instanceof RelativePathError) {
        throw new WriteDeniedError("project-boundary", path, { cause: error });
      }
      throw error;
    }
    if (!await isWritable(normalized)) throw new WriteDeniedError("manifest-scope", normalized);
  };
  // Git scope is an index pathname, independent of mutable working-tree entries.
  const gitEntryScopes = [
    ...[...exactWritable].map(path => ({ path: project.absolute(path), directory: false })),
    ...externalFiles.map(({ path }) => ({ path, directory: false })),
    ...writableDirectories.map(({ path }) => ({ path: project.absolute(path), directory: true })),
    ...externalDirectories.map(({ path }) => ({ path, directory: true })),
  ];
  const checkCachedSet = async (directory: string, adds: readonly string[], assertWritePaths?: (paths: readonly string[]) => Promise<void>,
    mission?: { broad: boolean; outside: string[] }): Promise<void> => {
    let stdout: string;
    let repository: string;
    try {
      const top = await execFileAsync("git", ["-C", directory, "rev-parse", "--show-toplevel"], { encoding: "utf8", windowsHide: true });
      repository = top.stdout.replace(/\r?\n$/u, "");
      if (!isAbsolute(repository)) throw new Error("Git worktree root must be absolute");
      ({ stdout } = await execFileAsync(
        "git",
        [
          "-C", repository,
          "-c", "core.quotePath=false",
          "diff", "--cached", "--name-only", "--no-renames", "--no-relative", "-z", "--",
        ],
        { encoding: "utf8", windowsHide: true },
      ));
      // A broad add or `commit -a` also takes whatever is dirty now, including the user's own edits.
      if (mission?.broad) stdout += (await execFileAsync("git", ["-C", repository, "-c", "core.quotePath=false",
        "status", "--porcelain", "--no-renames", "--untracked-files=all", "-z"], { encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 }))
        .stdout.split("\0").filter(Boolean).map(entry => `${entry.slice(3)}\0`).join("");
    } catch (error) {
      if (mission) return; // Not a repository yet, or Git itself will report why it cannot commit.
      throw new WriteDeniedError("manifest-scope", "<cached>", { cause: error });
    }
    let cached: Set<string>;
    const callerPaths = new Set<string>();
    try {
      const insensitive = await isCaseInsensitivePath(repository);
      const key = (path: string): string => insensitive ? resolve(path).toLowerCase() : resolve(path);
      const roots = await Promise.all([project.root, directory].map(async path => ({ path, physical: await realpath(path) })));
      const indexPath = async (path: string, directoryScope = false): Promise<string> => {
        if (isWithin(key(repository), key(path))) return key(path);
        // Resolve a workspace-root alias only; never resolve index-relative ancestors.
        let ancestor = directoryScope ? path : dirname(path);
        while (true) {
          try {
            if (key(await realpath(ancestor)) === key(repository)) return key(resolve(repository, relative(ancestor, path)));
          } catch (error) {
            if (!isRecord(error) || !["ENOENT", "ENOTDIR"].includes(String(error.code))) throw error;
          }
          const parent = dirname(ancestor);
          if (parent === ancestor) break;
          ancestor = parent;
        }
        // A native/project Location can itself alias a repository subdirectory.
        const root = roots.find(root => isWithin(key(root.path), key(path)) && isWithin(key(repository), key(root.physical)));
        return key(root ? resolve(root.physical, relative(root.path, path)) : path);
      };
      const scopedEntries = await Promise.all(gitEntryScopes.map(async scope => ({ ...scope,
        canonical: await indexPath(scope.path, scope.directory) })));
      cached = new Set(stdout.split("\0").filter(Boolean).map(path => resolve(repository, normalizeRelativePath(path))));
      // Native shell runs the whole command after this preflight. Explicit earlier add paths
      // contribute to its prospective index; later adds and other write destinations do not.
      for (const path of adds) {
        const absolute = await indexPath(resolve(roots[1]!.physical, path));
        normalizeRelativePath(relative(repository, absolute));
        cached.add(absolute);
      }
      for (const path of cached) {
        const canonical = key(path);
        const scopes = scopedEntries.filter(scope => scope.directory
          ? isWithin(scope.canonical, canonical) : scope.canonical === canonical);
        if (scopes.length === 0) {
          if (mission) { mission.outside.push(path); continue; }
          throw new WriteDeniedError("manifest-scope", path);
        }
        callerPaths.add(path);
        // Retain both physical and authorized alias spellings for caller prohibitions.
        for (const scope of scopes) callerPaths.add(scope.directory
          ? resolve(scope.path, relative(scope.canonical, canonical)) : scope.path);
      }
    } catch (error) {
      throw new WriteDeniedError("manifest-scope", "<cached>", { cause: error });
    }
    if (cached.size === 0) {
      if (mission) return;
      throw new WriteDeniedError("manifest-scope", "<cached>");
    }
    // Write scope is permission, not a requirement to stage unchanged or removed scratch outputs.
    // Preserve existing staged paths and caller prohibitions in the prospective union.
    await assertWritePaths?.([...callerPaths]);
  };
  const openedAt = Date.now(), scratch = [tmpdir(), "/tmp"].map(path => resolve(path));
  return {
    checkPath,
    async missionShell(tool, args, assertWritePaths) {
      const command = isRecord(args) && typeof args.command === "string" ? args.command : "";
      if (declaredValidation.has(normalizeCommand(command))) return { outside: [] };
      const workdir = resolve(toolDirectory, isRecord(args) && typeof args.workdir === "string" ? args.workdir : ".");
      const extracted = estimateShellWrites(tool, args, toolDirectory);
      const git = gitSegments(command, workdir);
      const outside: string[] = [];
      for (const [index, path] of extracted.paths.entries()) {
        const absolute = resolve(project.root, path);
        const anchor = linkEntries.get(absolute);
        if (extracted.entryPaths?.includes(index) && anchor !== undefined && await realpath(dirname(absolute)).catch(() => undefined) === anchor) continue;
        try { await checkPath(path); }
        catch (error) {
          if (!(error instanceof WriteDeniedError)) throw error;
          // A single file that appeared since this unit was bound is its own scratch. A directory can hold anybody's work.
          if (extracted.removedPaths?.includes(index) && (/[*?\[]/u.test(path) || await lstat(absolute).then(value =>
              value.isDirectory() || value.birthtimeMs < openedAt && !scratch.some(root => isWithin(root, absolute) && !isWithin(root, project.root)), () => false))) {
            error.message = `Write denied for "${safePath(path)}": this deletes existing contents outside the unit's write scope. ` +
              "If they belong to this work, add the path (dir/** for a directory) with expand_unit and rerun; otherwise leave them.";
            throw error;
          }
          // Creating the parent directory of a declared output is part of writing that output.
          if (!gitEntryScopes.some(scope => isWithin(absolute, scope.path))) outside.push(absolute);
        }
      }
      const named = git.flatMap(segment => segment.named);
      if (named.length) await assertWritePaths?.(named);
      named.push(...await Promise.all(named.map(path => canonicalPotentialPath(path).catch(() => path))));
      for (const segment of git) {
        if (segment.verb !== "commit") continue;
        const swept: string[] = [];
        await checkCachedSet(segment.directory, [], assertWritePaths, { outside: swept,
          broad: segment.broad || git.some(item => item.verb === "add" && item.broad && item.directory === segment.directory) });
        const foreign = swept.filter(path => !named.some(name => isWithin(name, path)));
        if (foreign.length) {
          const error = new WriteDeniedError("manifest-scope", foreign[0]!);
          error.message = `Write denied for "${safePath(foreign[0]!)}": this commit would also take ${foreign.length} change(s) outside this unit: ` +
            `${foreign.slice(0, 5).map(path => safePath(path)).join(", ")}${foreign.length > 5 ? ", ..." : ""}. ` +
            "Stage the intended files by name (git add -- <path>), or add them with expand_unit if they belong to this work.";
          throw error;
        }
      }
      return { outside };
    },
    toRelativePath: project.toRelativePath,
    pinnedAppExecEntries: () => new Map(appExecEntries),
    async check(_input, output, options): Promise<void> {
      const command = isRecord(output.args) && typeof output.args.command === "string"
        ? normalizeCommand(output.args.command)
        : undefined;
      const declaredDirectory = !isRecord(output.args) || typeof output.args.workdir !== "string" ||
        resolve(toolDirectory, output.args.workdir) === resolve(toolDirectory);
      if (command !== undefined && declaredValidation.has(command) && declaredDirectory) return;
      // Shell syntax is not an execution permission boundary. Mission workers already use
      // native host permissions; only declared checks produce formal validation evidence.
      const nativeImplementationShell = options?.investigativeShell && ["bash", "shell"].includes(_input.tool);
      const extracted = extractWritePaths(_input.tool, output.args, toolDirectory);
      if (!extracted.applies) return;
      // Unknown program internals are native execution policy, NOT a proof of output scope.
      // Still check every known destination (redirect/copy/etc.) and the existing Git boundary.
      if (extracted.gitAmbiguous || !nativeImplementationShell &&
          (extracted.ambiguous || (extracted.paths.length === 0 && !extracted.gitCommit))) {
        if (extracted.issue !== undefined) {
          throw new WriteDeniedError("unclassified-command", issuePath(extracted.issue));
        }
        throw new WriteDeniedError("path-required", "<missing-path>");
      }
      if (extracted.unresolvedPaths?.length) throw new WriteDeniedError("manifest-scope", extracted.unresolvedPaths[0]!);
      // OpenCode resolves native file-tool paths against its instance directory, not the
      // manifest root. Check the same destination without rewriting the tool arguments.
      const nativeFileTool = /^(?:write|edit)(?:$|[_-])/iu.test(_input.tool) || /patch/iu.test(_input.tool);
      for (const [index, path] of extracted.paths.entries()) {
        try { normalizeManifestPath(path); }
        catch (error) { throw new WriteDeniedError("project-boundary", path, { cause: error }); }
        try {
          const absolute = resolve(nativeFileTool ? toolDirectory : project.root, path);
          // Git can follow an index symlink to a different file, while the caller
          // initially sees only the spelled path. Do not authorize that indirection.
          if (extracted.gitIndexPaths?.includes(index) && await isSymbolicLink(absolute)) {
            throw new WriteDeniedError("manifest-scope", path);
          }
          const anchor = linkEntries.get(absolute);
          const entryOnly = !nativeFileTool && extracted.entryPaths?.includes(index) &&
            !/[\\/]$/u.test(path) && !extracted.ambiguous;
          if (entryOnly && anchor !== undefined && await realpath(dirname(absolute)) === anchor) {
            const pinned = appExecEntries.get(absolute);
            if (pinned !== undefined) {
              const current = await inspectAppExecLink(absolute);
              if (!current || !sameAppExecLink(pinned, current)) throw new WriteDeniedError("manifest-scope", path);
            }
            continue;
          }
          await checkPath(nativeFileTool ? resolve(toolDirectory, path) : path);
          if (extracted.gitIndexPaths?.includes(index) && options?.assertWritePaths) {
            // A parent directory can also be an alias. Preserve caller prohibitions
            // on both the supplied spelling and the current physical destination.
            await options.assertWritePaths([...new Set([absolute, await canonicalPotentialPath(absolute)])]);
          }
        }
        catch (error) {
          if (options?.investigativeShell && error instanceof WriteDeniedError && error.reason === "manifest-scope") {
            error.message += " Use expand_unit with the missing output path (dir/** for a directory), then retry this command in the SAME active Task. Preserve user prohibitions, native permissions, settled units and cumulative spend; no approval or redispatch is needed for an in-request scope repair.";
          }
          throw error;
        }
      }
      if (extracted.gitCommit) {
        const directory = isRecord(output.args) && typeof output.args.workdir === "string"
          ? resolve(toolDirectory, output.args.workdir) : toolDirectory;
        for (const adds of extracted.gitCommitAdds ?? [[]]) await checkCachedSet(directory, adds, options?.assertWritePaths);
      }
    },
  };
}
