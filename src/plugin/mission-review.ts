import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { constants, createReadStream } from "node:fs";
import { access, copyFile, lstat, mkdir, mkdtemp, readFile, readlink, readdir, realpath, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { createInterface } from "node:readline";
import { unitValidation, unitValidationCwd, type OperatorState } from "../core/operator-runtime.js";
import type { GoalEvidence } from "../core/goal-bound.js";
import { TOOL_ENVIRONMENT } from "../runtime-mission-assets.js";
import { MISSION_REVIEW_REFERENCE, missionReviewScope, type MissionEvidenceExcerpt, type MissionReviewScope, type OperatorMission } from "../core/operator-mission.js";
import { canonicalAgent, type RuntimeProfile } from "../core/runtime-profile.js";
import { taskChildSessionID } from "./task-result-repair.js";
import { normalizeManifestScope } from "../core/path.js";
import { declaredArtifacts } from "./declared-artifacts.js";
import { canonicalDeclaredValidationMembers, canonicalObservedValidationMembers, normalizeCommand } from "./gate.js";
import { isDockerContainerID, isDockerWorkspacePath } from "./docker-validation.js";
import { currentSnapshotProtection, isRuntimeControlPath, refreshProtectedSnapshot, snapshotControlExclusion, snapshotScratchExclusion, temporaryOutputs, validationInputSnapshot } from "./protected-snapshot.js";
import type { DirectHandoffValidationCheck, ReviewerCorrectionCheck } from "./runtime-bridge.js";
import { hasNestedGitAlternates, isLocallyControlledNestedGitdir, isWritableNestedGitdir, pinnedGitArguments, sanitizedNestedGitError, trustedNestedGitdir, trustedSubmoduleGitdir } from "./git-submodule-safety.js";

const execute = promisify(execFile);
const runGit = (args: string[], options: { cwd: string; env?: NodeJS.ProcessEnv; maxBuffer?: number }) =>
  execute("git", args, { ...options, windowsHide: true });
const notRepository = (error: unknown) => /fatal: not a git repository \(or (?:any of the parent directories|any parent up to mount point [^\r\n)]+)\)(?:: \.git)?/u
  .test(String((error as { stderr?: string }).stderr ?? ""));
const gitReadEnvironment = (): NodeJS.ProcessEnv => ({ ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" });
type SubmoduleIgnore = "none" | "untracked" | "dirty" | "all";
type GitComparison = "diff" | "status";
type FilterlessGit = ((args: string[]) => Promise<string>) & {
  submoduleIgnore(path: string, command: GitComparison): SubmoduleIgnore;
  originalGitdir?: string;
  projectRoot: string;
};

async function copyGitIndex(source: string, destination: string, optional = false): Promise<void> {
  const before = await stat(source).catch((error: NodeJS.ErrnoException) => {
    if (optional && error.code === "ENOENT") return undefined;
    throw error;
  });
  if (!before) return;
  try { await copyFile(source, destination); }
  catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const after = await stat(source).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  const stable = after && before.dev === after.dev && before.ino === after.ino && before.size === after.size &&
    before.mtimeMs === after.mtimeMs && before.ctimeMs === after.ctimeMs;
  // A newer copy timestamp can turn Git's racy-clean entries into false clean
  // entries. If the original changed during the copy, force a conservative scan;
  // use a nonzero time because Git treats a zero index timestamp specially.
  const modified = stable ? before.mtime : new Date(1_000);
  await utimes(destination, modified, modified);
}

/** Run worktree comparisons with a private index and an overriding attributes file.
 * Git's --no-ext-diff/--no-textconv do not disable clean or process filters. */
async function withFilterlessGit<T>(directory: string, action: (git: FilterlessGit) => Promise<T>, gitdir?: string,
  projectRoot = directory): Promise<T> {
  // Missing promised objects are unavailable input, not permission to fetch or run a remote helper.
  const readEnv = gitReadEnvironment();
  const sanitize = isLocallyControlledNestedGitdir(directory, gitdir) || await isWritableNestedGitdir(projectRoot, gitdir);
  const original = async (args: string[]) => {
    try {
      return (await runGit([...pinnedGitArguments(directory, gitdir), "-c", "core.fsmonitor=false", ...args],
        { cwd: directory, env: readEnv, maxBuffer: 8 * 1024 * 1024 })).stdout;
    } catch (error) { throw sanitize ? sanitizedNestedGitError(error) : error; }
  };
  const line = (value: string) => value.replace(/\r?\n$/u, "");
  const path = async (name: string) => resolve(directory, line(await original(["rev-parse", "--git-path", name])));
  const root = line(await original(["rev-parse", "--show-toplevel"]));
  const objects = await path("objects"), index = await path("index"), config = await path("config");
  const worktreeConfig = await path("config.worktree"), attributes = await path("info/attributes");
  const objectFormat = line(await original(["rev-parse", "--show-object-format"]));
  // Gitdir-conditional settings otherwise resolve against the temporary repository.
  // Carry the effective worktree and diff settings, but not executable drivers.
  const coreSettings = new Set(["core.filemode", "core.ignorecase", "core.symlinks", "core.autocrlf", "core.eol", "core.safecrlf",
    "core.checkstat", "core.trustctime", "core.ignorestat", "core.sparsecheckout", "core.sparsecheckoutcone", "core.untrackedcache",
    "core.excludesfile", "core.quotepath", "core.attributesfile"]);
  const configEntries = (value: string) => value.split("\0").filter(Boolean).map(entry => {
    const separator = entry.indexOf("\n");
    return [separator < 0 ? entry : entry.slice(0, separator), separator < 0 ? "true" : entry.slice(separator + 1)] as const;
  });
  const configuration = new Map(configEntries(await original(["config", "--null", "--list", "--includes"])));
  const modulesPath = join(root, ".gitmodules"), modulesInfo = await lstat(modulesPath).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
  });
  const modules = new Map(modulesInfo?.isFile() ? configEntries(await original(["config", "--null", "--file", modulesPath, "--list"])) : []);
  const moduleNames = new Map([...modules].flatMap(([key, value]) => {
    const match = /^submodule\.([\s\S]+)\.path$/u.exec(key);
    return match ? [[resolve(root, value), match[1]!] as const] : [];
  }));
  const ignoreMode = (value: string): SubmoduleIgnore => {
    if (!["none", "untracked", "dirty", "all"].includes(value)) {
      throw new Error(`mission-review-git: invalid submodule ignore mode${sanitize ? "" : `: ${value}`}`);
    }
    return value as SubmoduleIgnore;
  };
  const submoduleIgnore = (path: string, command: GitComparison): SubmoduleIgnore => {
    const name = moduleNames.get(resolve(directory, path)), key = `submodule.${name}.ignore`;
    return ignoreMode((name === undefined ? undefined : configuration.get(key) ?? modules.get(key)) ??
      configuration.get("diff.ignoresubmodules") ?? (command === "status" ? "none" : "untracked"));
  };
  const effective = [...configuration].flatMap(([key, value]) => {
    const lower = key.toLowerCase();
    if (!coreSettings.has(lower) && !(lower.startsWith("diff.") && lower !== "diff.external" &&
        !lower.endsWith(".command") && !lower.endsWith(".textconv"))) return [];
    return ["-c", `${key}=${value}`];
  });
  let head: string | undefined;
  try { head = line(await original(["rev-parse", "--verify", "HEAD"])); }
  catch (error) {
    if (!/fatal: Needed a single revision/u.test(String((error as { stderr?: string }).stderr ?? ""))) throw error;
  }
  const headRef = await original(["symbolic-ref", "--quiet", "HEAD"]).then(line, error => {
    if ((error as { code?: number }).code === 1) return undefined;
    throw error;
  });
  if (headRef) await original(["check-ref-format", headRef]);
  const shared = line(await original(["rev-parse", "--shared-index-path"]));
  const privateGit = await mkdtemp(join(tmpdir(), "sortie-review-git-"));
  try {
    const initEnv: NodeJS.ProcessEnv = { ...readEnv, GIT_DEFAULT_HASH: objectFormat === "sha256" ? "sha256" : "sha1" };
    for (const key of ["GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"]) delete initEnv[key];
    await runGit(["init", "--quiet", "--bare", "--template=", ...(objectFormat === "sha256" ? ["--object-format=sha256"] : []), privateGit],
      { cwd: directory, env: initEnv });
    // Load repository and worktree settings while keeping the real index out of the comparison.
    const include = async (file: string) => { await runGit(["config", "--file", join(privateGit, "config"), "--add", "include.path", file],
      { cwd: directory, env: initEnv }); };
    await include(config);
    const worktreeEnabled = await original(["config", "--bool", "--get", "extensions.worktreeConfig"]).then(value => line(value) === "true", error => {
      if ((error as { code?: number }).code === 1) return false;
      throw error;
    });
    if (worktreeEnabled) await include(worktreeConfig);
    await mkdir(join(privateGit, "info"), { recursive: true });
    const originalAttributes = await readFile(attributes).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return Buffer.alloc(0);
    });
    const separator = originalAttributes.length && originalAttributes.at(-1) !== 10 ? "\n" : "";
    await writeFile(join(privateGit, "info", "attributes"), Buffer.concat([originalAttributes, Buffer.from(`${separator}* -filter\n`)]));
    // Retain the symbolic branch for status and includeIf.onbranch settings.
    if (headRef) {
      if (head) {
        await mkdir(dirname(join(privateGit, headRef)), { recursive: true });
        await writeFile(join(privateGit, headRef), `${head}\n`);
      }
      await writeFile(join(privateGit, "HEAD"), `ref: ${headRef}\n`);
    } else if (head) await writeFile(join(privateGit, "HEAD"), `${head}\n`);
    else throw new Error("mission-review-git: missing HEAD and symbolic reference");
    await copyGitIndex(index, join(privateGit, "index"), true);
    if (shared && shared !== "--shared-index-path") await copyGitIndex(resolve(directory, shared), join(privateGit, basename(shared)));
    const env: NodeJS.ProcessEnv = { ...readEnv, GIT_INDEX_FILE: join(privateGit, "index"), GIT_OBJECT_DIRECTORY: objects, GIT_OPTIONAL_LOCKS: "0" };
    delete env.GIT_COMMON_DIR;
    // Git otherwise spawns a second status in each submodule, using that repository's
    // own attributes. Inspect dirty submodules separately through this same boundary.
    const safeGit: FilterlessGit = Object.assign(async (args: string[]) => {
      const command = args[0] === "diff" || args[0] === "status" ? args[0] : undefined;
      // Even ignore=dirty can cause Git to read a submodule's writable .git file to
      // compare HEAD. Suppress all implicit recursion and inspect HEAD separately
      // through the verified gitdir below; staged gitlinks remain visible to Git.
      const submodules = command ? ["-c", "diff.ignoreSubmodules=all",
        ...[...moduleNames].flatMap(([, name]) => ["-c", `submodule.${name}.ignore=all`])] : [];
      // Included config is needed for ordinary settings such as core.filemode.
      // Do not render arbitrary included diff-prefix values into Review output.
      const prefixes = sanitize ? ["-c", "diff.srcPrefix=a/", "-c", "diff.dstPrefix=b/"] : [];
      try {
        return (await runGit(["--no-optional-locks", `--git-dir=${privateGit}`, `--work-tree=${root}`,
          ...effective, ...submodules, ...prefixes, "-c", "core.bare=false", "-c", "core.fsmonitor=false", ...args],
          { cwd: directory, env, maxBuffer: 8 * 1024 * 1024 })).stdout;
      } catch (error) { throw sanitize ? sanitizedNestedGitError(error) : error; }
    }, { submoduleIgnore, originalGitdir: gitdir, projectRoot });
    return await action(safeGit);
  } finally { await rm(privateGit, { recursive: true, force: true }); }
}

async function currentGitDiff(git: (args: string[]) => Promise<string>, paths: string[]): Promise<string> {
  try { return await git(["diff", "--no-ext-diff", "--no-textconv", "HEAD", "--", ...paths]); }
  catch (error) {
    try { await git(["rev-parse", "--verify", "HEAD"]); }
    catch (headError) {
      if (!/fatal: Needed a single revision/u.test(String((headError as { stderr?: string }).stderr ?? ""))) throw headError;
      return git(["diff", "--no-ext-diff", "--no-textconv", "--", ...paths]); // Unborn HEAD only.
    }
    throw error; // A real HEAD with missing/corrupt objects needs repair, not an empty diff.
  }
}

async function dirtyGitSubmodules(directory: string, git: FilterlessGit, paths: string[], command: GitComparison = "diff",
  ignoreUntracked = false, pin?: (path: string, head: string) => void, gitlinks?: string[]): Promise<{ path: string; diff: string }[]> {
  const tracked = await git(["ls-files", "--stage", "-z", "--", ...paths]);
  const names = new Map<string, string>();
  for (const entry of tracked.split("\0")) {
    const match = /^160000 ([a-f0-9]{40,64}) ([0-3])\t([\s\S]+)$/u.exec(entry);
    if (match && (match[2] === "0" || !names.has(match[3]!))) names.set(match[3]!, match[1]!);
  }
  const dirty: { path: string; diff: string }[] = [];
  for (const [path, indexedHead] of names) {
    const ignore = git.submoduleIgnore(path, command);
    if (ignore === "all") { pin?.(path, indexedHead); continue; }
    gitlinks?.push(path);
    const untracked = ignoreUntracked || ignore === "untracked";
    let root = resolve(directory), accessible = true;
    for (const part of path.split("/")) {
      if (!part || part === "." || part === "..") { accessible = false; break; }
      root = join(root, part);
      const info = await lstat(root).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
      if (!info?.isDirectory()) { accessible = false; break; } // Do not traverse a replaced symlink.
    }
    if (!accessible) { pin?.(path, indexedHead); continue; }
    const marker = await lstat(join(root, ".git")).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    if (!marker) { pin?.(path, indexedHead); continue; } // An uninitialized submodule has no worktree to inspect.
    const gitdir = await trustedSubmoduleGitdir(directory, root, git.originalGitdir, git.projectRoot);
    if (!gitdir) throw new Error(`untrusted Git submodule metadata: ${path}`);
    const found = await withFilterlessGit(root, async subGit => {
      const head = (await subGit(["rev-parse", "--verify", "HEAD"])).trim();
      if (ignore === "dirty") return { head, diff: "", modified: false };
      const status = await subGit(["status", "--porcelain=v2", `--untracked-files=${untracked ? "no" : "all"}`, "-z"]);
      const nested = await dirtyGitSubmodules(root, subGit, ["."], "status", untracked,
        pin ? (child, nestedHead) => pin(`${path}/${child}`, nestedHead) : undefined);
      const modified = Boolean(status || nested.length);
      return { head, modified, diff: modified ? (await currentGitDiff(subGit, ["."])) + submoduleDiff(nested) : "" };
    }, gitdir, git.projectRoot);
    pin?.(path, found.head);
    if (command === "diff" && found.head !== indexedHead) {
      // Compare the effective worktree gitlink, not an intermediate staged
      // pointer. Only the private index changes; delivery still sees the real index.
      await git(["update-index", "--cacheinfo", "160000", found.head, path]);
    }
    if (found.modified || command === "status" && found.head !== indexedHead) {
      dirty.push({ path, diff: found.diff });
    }
  }
  return dirty;
}

async function gitlinkPatches(git: FilterlessGit, paths: readonly string[], scopes: readonly string[], baseline?: string): Promise<Map<string, string>> {
  const patches = new Map<string, string>();
  // Deleted gitlinks no longer appear in ls-files. Find both old and new
  // gitlink modes in the cached comparison without following their worktrees.
  const raw = (await git(["diff", "--cached", "--ignore-submodules=none", "--no-ext-diff", "--no-textconv", "--raw", "--no-renames", "-z",
    ...(baseline ? [baseline] : []), "--", ...scopes])).split("\0");
  const changed = [...paths];
  for (let index = 0; index + 1 < raw.length; index += 2) {
    const modes = /^:([0-7]{6}) ([0-7]{6}) /u.exec(raw[index]!);
    if (modes && (modes[1] === "160000" || modes[2] === "160000")) changed.push(raw[index + 1]!);
  }
  for (const path of new Set(changed)) {
    if (git.submoduleIgnore(path, "diff") === "all") continue;
    // --cached compares only the private index and tree. The explicit override
    // restores gitlink output without making Git inspect a writable worktree.
    const patch = await git(["diff", "--cached", "--ignore-submodules=none", "--no-ext-diff", "--no-textconv",
      ...(baseline ? [baseline] : []), "--", path]);
    if (patch) patches.set(path, patch);
  }
  return patches;
}

function submoduleDiff(items: readonly { path: string; diff: string }[]): string {
  return items.map(item => `\n--- dirty submodule: ${item.path} ---\n${item.diff || "[modified or untracked submodule content]\n"}`).join("");
}
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
export const validationDirectoryMatches = (commands: readonly string[], actual: string | undefined, directory?: string,
  directories?: Readonly<Record<string, string>>): boolean => directory === undefined || commands.every(command =>
    resolve(directory, directories?.[normalizeCommand(command)] ?? ".") === resolve(directory, actual ?? "."));

/** Project measured evidence without copying the host's protected snapshot recipe. */
export function missionEvidenceView(items: readonly GoalEvidence[]) {
  return items.map(({ protected_binding, ...evidence }) => ({
    ...evidence,
    ...(protected_binding ? { protected_binding_ref: {
      manifest_path: protected_binding.manifest_path,
      manifest_hash: protected_binding.manifest_hash,
      source_policy: protected_binding.source_policy,
      ...(protected_binding.docker_workspace ? { docker_workspace: protected_binding.docker_workspace } : {}),
    } } : {}),
  }));
}

/** Reviewer-facing evidence preserves execution/coverage; the host retains the full snapshot recipe. */
export function missionReviewValidation(run: OperatorState, statePath: string) {
  return run.units.map(unit => ({
    unit_id: unit.unit.id,
    command: unitValidation(unit),
    ...(unitValidationCwd(unit) ? {
      validation_cwd: unitValidationCwd(unit),
    } : {}),
    evidence: missionEvidenceView(unit.evidence),
    ...(unit.reviewerCorrection ? { correction_checks: (unit.reviewerCorrection.checks ?? []).map(check => ({
      call_id: check.callID, dispatch_call_id: check.dispatchCallID, child_session_id: check.childSessionID,
      command: check.command, directory: check.directory, exit_code: check.exitCode, started_at: check.startedAt, ended_at: check.endedAt,
      source: check.source, candidate: check.candidate, fresh_when_observed: check.fresh,
      details_ref: { path: statePath, run_id: run.runID, unit_id: unit.unit.id, field: "units[].reviewerCorrection.checks" },
    })) } : {}),
    details_ref: { path: statePath, run_id: run.runID, unit_id: unit.unit.id,
      field: "units[].evidence", omitted: "host snapshot recipe: source/candidate paths and freshness environment" },
  }));
}

function nativeToolText(value: unknown): string | undefined {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return undefined;
  const texts = value.flatMap(item => record(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : []);
  return texts.length ? texts.join("\n") : undefined;
}

function dockerExecExitCode(state: Record<string, unknown>): number | null {
  if (state.status !== "completed") return null;
  const metadataStatus = record(state.metadata) ? state.metadata.status : undefined;
  if (metadataStatus === "error" || metadataStatus === "cancel" || metadataStatus === "cancelled" ||
      metadataStatus === "canceled" || metadataStatus === "interrupted") return null;
  const metadataExit = record(state.metadata) ? state.metadata.exit : undefined;
  const output = nativeToolText(state.output) ?? nativeToolText(state.content);
  const match = output?.match(/^exit_code=(0|[1-9]\d*|-[1-9]\d*|unknown)(?:\r?\n|$)/u);
  const outputExit = match && match[1] !== "unknown" ? Number(match[1]) : null;
  const explicit = typeof metadataExit === "number" && Number.isSafeInteger(metadataExit) ? metadataExit : undefined;
  if (explicit !== undefined && match && explicit !== outputExit) return null;
  return explicit ?? outputExit;
}

/** Show native command outcomes to the Reviewer without turning non-criterion checks into acceptance evidence. */
export function observedMissionValidation(validation: readonly string[], childSessionID: string | null,
  history: readonly Record<string, unknown>[], notBefore?: number, directory?: string, directories?: Readonly<Record<string, string>>,
  includeUnobservedDockerCwd = false): {
    attempts: readonly { command: string; native_command?: string; directory?: string; directory_status?: "unobserved";
      observed_members?: readonly string[]; exit_code: number | null; started_ms: number | null; completed_ms: number | null }[];
    not_observed: readonly string[]; omitted_attempts: number;
  } {
  const declared = validation.map(normalizeCommand);
  const time = (value: unknown): number | null => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
  type RawAttempt = { command: string; directory?: string; directory_status?: "unobserved"; docker?: boolean;
    exit_code: number | null; started_ms: number | null; completed_ms: number | null };
  const rawAttempts: RawAttempt[] = childSessionID === null ? [] : history.flatMap<RawAttempt>(message => {
    if (!record(message.info) || message.info.role !== "assistant" || message.info.sessionID !== childSessionID ||
        !Array.isArray(message.parts)) return [];
    return message.parts.flatMap<RawAttempt>(part => {
      if (!record(part) || part.type !== "tool" || !record(part.state) || !["completed", "error"].includes(String(part.state.status))) return [];
      const started = record(part.time) ? time(part.time.ran) : record(part.state.time) ? time(part.state.time.start) : null;
      const completed = record(part.time) ? time(part.time.completed) : record(part.state.time) ? time(part.state.time.end) : null;
      if (notBefore !== undefined && (started === null || completed === null || started < notBefore || completed < started)) return [];
      if (["bash", "shell", "powershell", "pwsh"].includes(String(part.tool))) {
        if (!record(part.state.input) || typeof part.state.input.command !== "string") return [];
        // Match raw input first: whitespace normalization destroys Python heredoc boundaries.
        const exit = record(part.state.metadata) ? part.state.metadata.exit : undefined;
        return [{ command: part.state.input.command,
          directory: typeof part.state.input.workdir === "string" ? part.state.input.workdir : undefined,
          exit_code: typeof exit === "number" && Number.isSafeInteger(exit) ? exit : null,
          started_ms: started, completed_ms: completed }];
      }
      if ((part.tool === "fh_docker_exec" || part.tool === "fh.docker_exec") && record(part.state.input) &&
          typeof part.state.input.command === "string") {
        const input = part.state.input;
        return [{ command: part.state.input.command,
          ...(isDockerWorkspacePath(input.cwd) ? { directory: input.cwd } : { directory_status: "unobserved" as const }),
          docker: true, exit_code: dockerExecExitCode(part.state),
          started_ms: started, completed_ms: completed }];
      }
      // Codemode's outer `execute` record retains the real namespaced call in toolCalls,
      // while its result carries the Docker plugin's explicit exit_code header. Only a
      // single completed Docker call can be paired unambiguously with that result.
      if (part.tool !== "execute" || part.state.status !== "completed" || !record(part.state.metadata) ||
          !Array.isArray(part.state.metadata.toolCalls) || part.state.metadata.toolCalls.length !== 1) return [];
      const [call] = part.state.metadata.toolCalls;
      if (!record(call) || call.tool !== "fh.docker_exec" || call.status !== "completed" ||
          !record(call.input) || typeof call.input.command !== "string") return [];
      return [{ command: call.input.command,
        ...(isDockerWorkspacePath(call.input.cwd) ? { directory: call.input.cwd } : { directory_status: "unobserved" as const }),
        docker: true,
        exit_code: dockerExecExitCode(part.state), started_ms: started, completed_ms: completed }];
    });
  });
  let occurrence = 0;
  const attempts = rawAttempts.sort((a, b) => (a.started_ms ?? 0) - (b.started_ms ?? 0) || (a.completed_ms ?? 0) - (b.completed_ms ?? 0)).flatMap(attempt => {
    const exact = canonicalDeclaredValidationMembers(attempt.command, declared, occurrence);
    const members = exact ?? (attempt.exit_code === 0 ? canonicalObservedValidationMembers(attempt.command, declared, occurrence) : undefined);
    // Ordinary Worker diagnostics historically retained cwd-less Docker exits as
    // explicitly unbound observations. This opt-in never changes formal matching.
    const directoryMatches = attempt.directory_status === "unobserved" ? directory === undefined || includeUnobservedDockerCwd && attempt.docker === true
      : validationDirectoryMatches(members ?? [], attempt.directory, directory, directories);
    if (!members || !directoryMatches) return [];
    if (attempt.exit_code !== 0) occurrence = 0;
    else for (const command of members) {
      if (command !== declared[occurrence]) occurrence = 0;
      if (command === declared[occurrence]) occurrence = (occurrence + 1) % declared.length;
    }
    const { directory: actual, docker, ...visible } = attempt;
    return [{ ...visible, command: members.join(" && "), ...(!exact ? { native_command: attempt.command } : {}),
      ...(actual && (docker || directory && resolve(directory, actual) !== resolve(directory))
        ? { directory: docker ? actual : resolve(directory!, actual) } : {}), ...(members.length > 1 ? { observed_members: members } : {}) }];
  });
  // Retain early attempts and the latest checks if a Worker retried many times.
  const shown = attempts.length > 32 ? [...attempts.slice(0, 8), ...attempts.slice(-24)] : attempts;
  return { attempts: shown, not_observed: declared.filter(command => !attempts.some(item => item.command === command || item.observed_members?.includes(command))),
    omitted_attempts: attempts.length - shown.length };
}

/** All inherited checks must have fresh real successful outcomes in this correction admission. */
export function reviewerCorrectionValidation(validation: readonly string[], child: string,
  history: readonly Record<string, unknown>[], notBefore: number, checks?: readonly ReviewerCorrectionCheck[], directory?: string,
  directories?: Readonly<Record<string, string>>, registeredAt?: Readonly<Record<string, string>>, nativeWorkerChecks = false): {
    ready: boolean; reason?: string; failure?: { command: readonly string[]; outcome: "fail"; exitCode: number | null };
    matched?: readonly { callID: string; member: number; occurrence: number }[];
    nextOccurrence?: number; next_action?: string;
  } {
  const declared = validation.map(normalizeCommand);
  if (!Number.isFinite(notBefore)) return { ready: false, reason: "mission-review-correction-validation-admission-unavailable" };
  if (!declared.length) return { ready: false, reason: "mission-review-correction-validation-missing", nextOccurrence: 0 };
  const attempts: { callID: string; command: string; directory?: string; dockerWorkspace?: { container_id: string; cwd: string };
    exit: number | null; started: number; completed: number }[] = [];
  const seen = new Set<string>();
  let editedAt = notBefore;
  // Unlike the display excerpt, this acceptance comparison scans ALL native attempts.
  for (const message of history) {
    if (!record(message.info) || message.info.role !== "assistant" || message.info.sessionID !== child || !Array.isArray(message.parts)) continue;
    for (const part of message.parts) {
      if (record(part) && part.type === "tool" && ["edit", "write", "patch", "apply_patch"].includes(String(part.tool)) &&
          record(part.state) && part.state.status === "completed") {
        const end = record(part.time) ? part.time.completed : record(part.state.time) ? part.state.time.end : undefined;
        if (typeof end === "number" && Number.isFinite(end) && end >= notBefore) editedAt = Math.max(editedAt, end);
        continue;
      }
      if (record(part) && part.type === "tool" && (part.tool === "fh_docker_exec" || part.tool === "fh.docker_exec") &&
          record(part.state) && record(part.state.input) && typeof part.state.input.command === "string" &&
          isDockerContainerID(part.state.input.container_id) && isDockerWorkspacePath(part.state.input.cwd)) {
        const input = part.state.input, command = input.command, containerID = input.container_id, cwd = input.cwd;
        const callID = typeof part.callID === "string" ? part.callID
          : typeof part.id === "string" ? part.id : undefined;
        const timing = record(part.time) ? { started: part.time.ran, completed: part.time.completed }
          : record(part.state.time) ? { started: part.state.time.start, completed: part.state.time.end } : undefined;
        if (!callID || seen.has(callID) || !timing || typeof timing.started !== "number" || typeof timing.completed !== "number" ||
            !Number.isFinite(timing.started) || !Number.isFinite(timing.completed) || timing.started < notBefore || timing.completed < timing.started) continue;
        seen.add(callID);
        attempts.push({ callID, command: command as string, directory: cwd as string,
          dockerWorkspace: { container_id: containerID as string, cwd: cwd as string }, exit: dockerExecExitCode(part.state),
          started: timing.started, completed: timing.completed });
        continue;
      }
      if (!record(part) || part.type !== "tool" || !["bash", "shell", "powershell", "pwsh"].includes(String(part.tool)) ||
          !record(part.state) || !["completed", "error"].includes(String(part.state.status)) ||
           !record(part.state.input) || typeof part.state.input.command !== "string") continue;
      const callID = typeof part.callID === "string" ? part.callID : typeof part.id === "string" ? part.id : undefined;
      if (!callID || seen.has(callID)) continue;
      const timing = record(part.time) ? { started: part.time.ran, completed: part.time.completed }
        : record(part.state.time) ? { started: part.state.time.start, completed: part.state.time.end } : undefined;
      if (!timing || typeof timing.started !== "number" || typeof timing.completed !== "number" ||
          !Number.isFinite(timing.started) || !Number.isFinite(timing.completed) ||
          timing.started < notBefore || timing.completed < timing.started) continue;
      const rawExit = record(part.state.metadata) ? part.state.metadata.exit : undefined;
      const exit = part.state.status === "completed" && Number.isSafeInteger(rawExit) ? rawExit as number : null;
      seen.add(callID);
      attempts.push({ callID, command: part.state.input.command,
        directory: typeof part.state.input.workdir === "string" ? part.state.input.workdir : undefined,
        exit, started: timing.started, completed: timing.completed });
    }
  }
  if (nativeWorkerChecks) for (const check of checks ?? []) {
    const started = Date.parse(check.startedAt), completed = Date.parse(check.endedAt);
    if (check.childSessionID !== child || !check.nativeCommand || seen.has(check.callID) || !Number.isFinite(started) ||
        !Number.isFinite(completed) || started < notBefore || completed < started) continue;
    seen.add(check.callID);
    const workspace = check.binding.docker_workspace;
    attempts.push({ callID: check.callID, command: check.nativeCommand, directory: check.directory,
      ...(workspace ? { dockerWorkspace: { container_id: workspace.container_id, cwd: workspace.cwd } } : {}),
      exit: check.exitCode, started, completed });
  }
  const matched: { callID: string; member: number; occurrence: number }[] = [];
  const checkDirectoryMatches = (check: ReviewerCorrectionCheck, attempt: (typeof attempts)[number], command: string): boolean => {
    if (attempt.dockerWorkspace) {
      const workspace = check.binding.docker_workspace;
      return workspace?.container_id === attempt.dockerWorkspace.container_id && workspace.cwd === attempt.dockerWorkspace.cwd &&
        check.directory === attempt.dockerWorkspace.cwd && validationDirectoryMatches([command], check.directory, directory, directories);
    }
    return check.binding?.docker_workspace === undefined && validationDirectoryMatches([command], check.directory, directory, directories);
  };
  // Reuse the completed-sequence binding predicate before retaining an incomplete
  // prefix too; an exit-zero call with an invalid saved check is not reusable proof.
  const bindingUnavailable = (item: (typeof matched)[number]): boolean => {
    if (!checks) return false;
    const command = declared[item.occurrence]!;
    const check = checks.find(check => check.callID === item.callID && check.childSessionID === child);
    const attempt = attempts.find(attempt => attempt.callID === item.callID);
    return !check || !attempt || !check.fresh || check.exitCode !== 0 || check.command[item.member] !== command ||
      !checkDirectoryMatches(check, attempt, command) ||
      directory !== undefined && resolve(directory, check.directory ?? ".") !== resolve(directory, attempt.directory ?? ".") ||
      !Number.isFinite(Date.parse(check.startedAt)) || !Number.isFinite(Date.parse(check.endedAt)) ||
      Date.parse(check.startedAt) < notBefore || Date.parse(check.endedAt) < Date.parse(check.startedAt);
  };
  // Registration repairs replace only affected recipes. Retain the ordered actual
  // occurrences of unchanged checks and join the changed checks after their own
  // registration, rather than making an inserted/corrected command rerun its neighbors.
  const groups = new Map<string, number[]>();
  for (const [occurrence, command] of declared.entries()) {
    const registration = checks && registeredAt ? registeredAt[command] ?? "" : "";
    const group = groups.get(registration) ?? [];
    group.push(occurrence); groups.set(registration, group);
  }
  const complete: typeof matched = [];
  let incomplete: { ready: false; reason: string; nextOccurrence: number } | undefined;
  for (const occurrences of groups.values()) {
    const required = occurrences.map(index => declared[index]!);
    const partial: typeof matched = [];
    let completed: typeof matched | undefined;
    let previousEnd = notBefore, overlap = false, failed: { command: readonly string[]; outcome: "fail"; exitCode: number | null } | undefined;
    for (const attempt of attempts.sort((a, b) => a.started - b.started || a.completed - b.completed)) {
      // Bound native checks are compared with their actual input bytes below. A later
      // report/cache write is not itself a source change. Unbound history stays conservative.
      if (!checks && attempt.started < editedAt) continue;
      const recorded = checks?.find(check => check.callID === attempt.callID && check.childSessionID === child);
      const recipes = registeredAt && recorded ? recorded.command : declared;
      const occurrence = registeredAt && recorded ? 0 : occurrences[partial.length % required.length] ?? 0;
      const commands = canonicalDeclaredValidationMembers(attempt.command, recipes, occurrence)
        // Mixed native input needs its original live binding, not a snapshot added
        // to retained logs. Nonzero/unknown chain exits cannot prove the tail ran.
        ?? (recorded && attempt.exit === 0 ? canonicalObservedValidationMembers(attempt.command, recipes, occurrence) : undefined);
      if (!commands || registeredAt && recorded && JSON.stringify(commands) !== JSON.stringify(recorded.command)) continue;
      const members = commands.flatMap((command, member) => required.includes(command) &&
        (attempt.dockerWorkspace
          ? recorded?.binding?.docker_workspace?.container_id === attempt.dockerWorkspace.container_id &&
             recorded.binding?.docker_workspace?.cwd === attempt.dockerWorkspace.cwd && recorded.directory === attempt.dockerWorkspace.cwd &&
             validationDirectoryMatches([command], attempt.directory, directory, directories)
          : recorded?.binding?.docker_workspace === undefined && validationDirectoryMatches([command], attempt.directory, directory, directories)) &&
        (registeredAt?.[command] === undefined || Number.isFinite(Date.parse(registeredAt[command]!)) &&
          attempt.started >= Date.parse(registeredAt[command]!)) ? [{ command, member }] : []);
      if (!members.length || !registeredAt && members.length !== commands.length) continue;
      if (attempt.started < previousEnd) {
        completed = undefined; partial.length = 0; failed = undefined; overlap = true;
        previousEnd = Math.max(previousEnd, attempt.completed);
        continue;
      }
      previousEnd = attempt.completed;
      // A final-check-only refresh must replace its old binding, not force the
      // unchanged prefix to run again. Repeated declarations stay ambiguous;
      // preserve their existing occurrence rules and validate every saved input.
      if (completed && partial.length === required.length && members.length === 1 &&
          members[0]!.command === required.at(-1) && required.indexOf(members[0]!.command) === required.length - 1) {
        partial.splice(0, partial.length, ...completed.slice(0, -1));
        completed = undefined;
      }
      if (members[0]!.command !== required[partial.length] || partial.length === required.length) partial.length = 0;
      failed = undefined;
      // A failed && chain proves no member, even if earlier members could have passed.
      if (attempt.exit !== 0) {
        // A standalone, unique final check can be retried after setup repair without
        // replaying its passed prefix. It still fails until an actual successful retry;
        // the retained prefix and replacement tail must pass the usual binding/freshness checks.
        const retryableTail = commands.length === 1 && members.length === 1 &&
          partial.length === required.length - 1 && members[0]!.command === required.at(-1) &&
          required.indexOf(members[0]!.command) === required.length - 1 &&
          partial.every(item => !bindingUnavailable(item));
        completed = undefined;
        if (!retryableTail) partial.length = 0;
        failed = { command: commands, outcome: "fail", exitCode: attempt.exit };
        continue;
      }
      for (const { member, command } of members) {
        if (command !== required[partial.length]) {
          partial.length = 0;
          if (command !== required[0]) continue;
        }
        partial.push({ callID: attempt.callID, member, occurrence: occurrences[partial.length]! });
        if (partial.length === required.length) { completed = [...partial]; overlap = false; }
      }
    }
    if (failed) return { ready: false, reason: `mission-review-correction-validation-failed:${failed.command.join(" && ")}`, failure: failed,
      nextOccurrence: occurrences[partial.length] ?? occurrences[0]! };
    if (!completed) {
      const next = occurrences[partial.length] ?? occurrences[0]!;
      if (!incomplete || next < incomplete.nextOccurrence) incomplete = { ready: false,
        reason: overlap && !partial.length ? "mission-review-correction-validation-order:overlap"
          : `mission-review-correction-validation-missing:${declared[next]}`, nextOccurrence: next };
    } else complete.push(...completed);
    matched.push(...partial);
  }
  if (incomplete) return incomplete;
  complete.sort((a, b) => a.occurrence - b.occurrence);
  for (const item of complete) {
    const command = declared[item.occurrence]!;
    if (bindingUnavailable(item)) {
      const check = checks?.find(check => check.callID === item.callID && check.childSessionID === child);
      return { ready: false, reason: `mission-review-correction-validation-binding-unavailable:${command}`,
        ...(check?.exitCode === 0 && check.fresh === false && check.generatedInputs !== undefined ? {
          next_action: "The command exited 0, but its declared read inputs changed or became unavailable during execution. " +
            "Do not blindly rerun the same check or split build again: retained per-run logs inside a declared read directory can cause this on every run. " +
            "Inspect the actual read/write scopes and command outputs. Prepare real generated inputs before validation; " +
            "if output-only logs were included in an estimated read scope, the owning controller can use plan_units with a concrete reason " +
            "to replan the SAME Mission with true source/fixture/binary inputs still in read and per-run outputs in write. " +
            "Keep acceptance, source, old manifests, failed checks and cumulative spend; run affected checks under the corrected declaration. " +
            "Do not exclude genuine inputs, edit the ledger or relabel this exit-zero check as fresh."
        } : {}) };
    }
  }
  return { ready: true, matched: complete, nextOccurrence: matched.length % declared.length };
}

/** Refresh each actual run's saved recipe; never attach today's snapshot to historical native logs. */
export async function validationCheckFresh(projectRoot: string, check: ReviewerCorrectionCheck): Promise<boolean> {
  const current = await refreshProtectedSnapshot(projectRoot, check.binding).catch(() => undefined);
  return !!(check.generatedInputs !== undefined
    ? current && await validationInputSnapshot(projectRoot, check.binding).catch(() => undefined) === check.generatedInputs
    : current?.source === check.source && current?.candidate === check.candidate);
}

export async function reviewerCorrectionValidationFresh(validation: readonly string[], child: string,
  history: readonly Record<string, unknown>[], notBefore: number, checks: readonly ReviewerCorrectionCheck[], projectRoot: string,
  directories?: Readonly<Record<string, string>>, registeredAt?: Readonly<Record<string, string>>, nativeWorkerChecks = false) {
  const checked = reviewerCorrectionValidation(validation, child, history, notBefore, checks, projectRoot, directories, registeredAt, nativeWorkerChecks);
  if (!checked.ready) return checked;
  for (const callID of new Set(checked.matched?.map(item => item.callID))) {
    const check = checks.find(item => item.callID === callID)!;
    if (!await validationCheckFresh(projectRoot, check)) return { ready: false, reason: `mission-review-correction-validation-stale:${check.command.join(" && ")}` };
  }
  return checked;
}

/** Preserve a current ordered prefix while the next author executes the remaining recipe. */
export async function directHandoffValidationChecks(...args: Parameters<typeof reviewerCorrectionValidationFresh>): Promise<readonly DirectHandoffValidationCheck[]> {
  const [validation, child, history, started, checks, root, directories, registeredAt] = args;
  for (let count = validation.length; count > 0; count--) {
    const result = await reviewerCorrectionValidationFresh(validation.slice(0, count), child, history, started, checks, root, directories, registeredAt);
    if (result.ready) return checks.flatMap(check => {
      const matchedOccurrences = result.matched?.filter(item => item.callID === check.callID)
        .map(({ member, occurrence }) => ({ member, occurrence })) ?? [];
      return matchedOccurrences.length ? [{ ...check, matchedOccurrences }] : [];
    });
  }
  return [];
}

/** Summary-only native reader: unavailable API/error is not a successfully observed empty history. */
export async function observedMissionValidationSummary(validation: readonly string[], childSessionID: string,
  read?: () => Promise<unknown>, notBefore?: number, directory?: string, directories?: Readonly<Record<string, string>>,
  includeUnobservedDockerCwd = false): Promise<Record<string, unknown>> {
  if (!read) throw new Error("native-worker-history-api-unavailable");
  const response = await read();
  if (record(response) && response.error !== undefined && response.error !== null) throw new Error("native-worker-history-api-error");
  const data = record(response) && "data" in response ? response.data : response;
  if (!Array.isArray(data)) throw new Error("native-worker-history-response-not-array");
  const observed = observedMissionValidation(validation, childSessionID, data.filter(record), notBefore, directory, directories, includeUnobservedDockerCwd);
  const grouped = new Map<string, { command: string; native_command?: string; directory?: string; directory_status?: "unobserved";
    exit_code: number | null; observed_attempts: number;
    latest_started_ms: number | null; latest_completed_ms: number | null }>();
  for (const attempt of observed.attempts) {
    const key = JSON.stringify([attempt.command, attempt.native_command, attempt.directory, attempt.directory_status, attempt.exit_code]);
    const previous = grouped.get(key);
    grouped.set(key, { command: attempt.command, ...(attempt.native_command ? { native_command: attempt.native_command } : {}),
      ...(attempt.directory ? { directory: attempt.directory } : {}),
      ...(attempt.directory_status ? { directory_status: attempt.directory_status } : {}), exit_code: attempt.exit_code,
      observed_attempts: (previous?.observed_attempts ?? 0) + 1,
      latest_started_ms: attempt.started_ms, latest_completed_ms: attempt.completed_ms });
  }
  return { commands: [...grouped.values()], not_observed: observed.not_observed,
    omitted_attempts: observed.omitted_attempts,
    details_ref: { method: "session.messages", session_id: childSessionID,
      omitted: "full native tool records and repeated attempts; summary contains only declared commands and observed exits" } };
}

/** Use the space left by short references for longer requested branches, without starving later references. */
function focusedAllowances(sizes: readonly number[], budget: number): number[] {
  const allowances = sizes.map(() => 0);
  let remaining = budget;
  let pending = sizes.map((_, index) => index);
  while (pending.length && remaining > 0) {
    const share = Math.floor(remaining / pending.length);
    const complete = pending.filter(index => sizes[index]! <= share);
    if (!complete.length) {
      for (const index of pending) allowances[index] = share;
      for (const index of pending.slice(0, remaining - share * pending.length)) allowances[index]!++;
      break;
    }
    for (const index of complete) { allowances[index] = sizes[index]!; remaining -= sizes[index]!; }
    pending = pending.filter(index => !complete.includes(index));
  }
  return allowances;
}

function visibleLineCount(lines: readonly string[], allowance: number): number {
  let bytes = 0, count = 0;
  for (const line of lines) {
    const size = Buffer.byteLength(line);
    if (bytes + size > allowance) break;
    bytes += size;
    count++;
  }
  return count;
}

export async function missionReviewBaseline(directory: string): Promise<string | undefined> {
  try {
    const { stdout } = await runGit(["rev-parse", "--verify", "HEAD^{commit}"], { cwd: directory, env: gitReadEnvironment() });
    const oid = stdout.trim();
    return /^[a-f0-9]{40,64}$/u.test(oid) ? oid : undefined;
  } catch { return undefined; } // A mission can start before Git is initialized.
}

/** Read-only Git observation at a workflow boundary, independent of who made the commit. */
export async function missionDeliveryObservation(directory: string, runID: string) {
  try {
    // Status may refresh same-sized files through their clean filter too.
    const { stdout, submodules } = await withFilterlessGit(directory, async git => ({
      stdout: await git(["status", "--porcelain=v2", "--branch", "--untracked-files=all", "-z"]),
      submodules: await dirtyGitSubmodules(directory, git, ["."], "status"),
    }));
    const entries = stdout.split("\0").filter(Boolean);
    const head = entries.find(line => line.startsWith("# branch.oid "))?.slice(13);
    const branch = entries.find(line => line.startsWith("# branch.head "))?.slice(14);
    return { run_id: runID, observed_at: new Date().toISOString(),
      head: head && /^[a-f0-9]{40,64}$/u.test(head) ? head : null,
      branch: branch && branch !== "(detached)" ? branch : null,
      clean: !entries.some(line => !line.startsWith("# ")) && submodules.length === 0,
      source: "host:git status --porcelain=v2 --branch --untracked-files=all -z" as const };
  } catch { return undefined; }
}

/** A child ID alone cannot establish the initial phase after a restart or failed dispatch. */
export function initialMissionReviewPrompt(mission: OperatorMission, prompts: readonly string[]): string | undefined {
  return [mission.review?.initialPrompt, ...(mission.corrections ?? []).map(item => item.initialPrompt), ...prompts].find(prompt => typeof prompt === "string" &&
    prompt.startsWith(`candidate_id: ${mission.id}\n`) && /^review_phase: initial$/mu.test(prompt) &&
    /^canonical_validation_exit: 0$/mu.test(prompt));
}

/** Recover from native completion records, never from the pending review's inherited child ID. */
export async function completedMissionReviewPrompts(mission: OperatorMission | undefined, profile: RuntimeProfile,
  root: string, requestedPrompt: string,
  host: { get(id: string): Promise<unknown>; messages(id: string): Promise<readonly Record<string, unknown>[]> },
): Promise<string[]> {
  if (!mission || mission.root !== root || ["completed", "cancelled"].includes(mission.phase) ||
      mission.review?.task?.prompt !== requestedPrompt) return [];
  // The completion hook has already bound this prompt to a real independent Reviewer child.
  // Avoid a second V2 history read when its page/list API is temporarily unavailable.
  const initial = initialMissionReviewPrompt(mission, []);
  if (initial) return [initial];
  const owner = mission.coordinator ?? root;
  if (mission.coordinator !== null) {
    const coordinator = await host.get(owner);
    if (!record(coordinator) || coordinator.parentID !== root || canonicalAgent(profile, coordinator.agent as string) !== "dog-operator") return [];
  }
  const prompts: string[] = [];
  for (const message of (await host.messages(owner)).slice(-1000)) {
    if (!record(message.info) || message.info.role !== "assistant" || message.info.sessionID !== owner ||
        !Array.isArray(message.parts)) continue;
    for (const part of message.parts) {
      if (!record(part) || part.type !== "tool" || part.tool !== "task" || !record(part.state) || part.state.status !== "completed" ||
          !record(part.state.input) || canonicalAgent(profile, part.state.input.subagent_type as string) !== "dog-reviewer" ||
          typeof part.state.input.prompt !== "string" || part.state.input.task_id) continue;
      const childID = taskChildSessionID(part.state);
      if (!childID) continue;
      const child = await host.get(childID);
      if (!record(child) || child.parentID !== owner || canonicalAgent(profile, child.agent as string) !== "dog-reviewer") continue;
      let prompt = part.state.input.prompt;
      if (prompt.startsWith(MISSION_REVIEW_REFERENCE)) {
        let ref: unknown;
        try { ref = JSON.parse(prompt.slice(MISSION_REVIEW_REFERENCE.length)); } catch { continue; }
        if (!record(ref) || ref.r !== root || ref.m !== mission.id || typeof ref.n !== "string" ||
            typeof ref.h !== "string" || !/^[a-f0-9]{64}$/u.test(ref.h)) continue;
        // Some hosts retain the opaque Task input. Resolve only its exact hash-bound child prompt;
        // a native subagent preamble may precede the host-generated candidate header.
        const matches = (await host.messages(childID)).flatMap(message => {
          if (!record(message.info) || message.info.role !== "user" || message.info.sessionID !== childID || !Array.isArray(message.parts)) return [];
          return message.parts.filter(record).flatMap(part => {
            if (part.type !== "text" || part.synthetic === true || typeof part.text !== "string") return [];
            const start = part.text.indexOf(`candidate_id: ${mission.id}\n`);
            if (start < 0 || (start > 0 && part.text[start - 1] !== "\n")) return [];
            const text = part.text.slice(start);
            return createHash("sha256").update(text).digest("hex") === ref.h ? [text] : [];
          });
        });
        if (new Set(matches).size !== 1) continue;
        prompt = matches[0]!;
      }
      const candidates = [...prompt.matchAll(/^candidate_id: (.+)$/gmu)];
      if (candidates.length === 1 && candidates[0]![1] === mission.id) prompts.push(prompt);
    }
  }
  return prompts;
}

/** Pin all scoped tracked/untracked source bytes, including deletions; display a bounded excerpt only. */
export async function missionReviewSource(directory: string, run: OperatorState,
  evidence: readonly MissionEvidenceExcerpt[] = [], baseline?: string, priorScope?: MissionReviewScope, displayBaseline = baseline): Promise<{
    fingerprint: string; candidateFingerprint: string; excerpt: string; truncatedEvidence: string[]; truncatedSource: string[];
    uninspectedHistoricalFiles: string[] }> {
  const scope = missionReviewScope(priorScope, run);
  const bindings = scope.validationBindings ?? [];
  const rootScope = (path: string) => path === "." || path === "**";
  const manifestScope = (path: string) => rootScope(path) ? `${resolve(directory)}/**` : path;
  // Revisit every captured validation cwd, not only scope roots: a broad Location
  // grant can contain a nested checkout whose newly tracked scratch is real input.
  const manifest = { read: scope.read.map(manifestScope), write: scope.write.map(manifestScope) };
  const directories = new Set(bindings.flatMap(binding => binding.freshness?.toolchain?.directory ? [binding.freshness.toolchain.directory] : []));
  // Only a checkout already conservatively protected by a captured validation
  // recipe may use a filesystem-only Review inventory. It never becomes safe Git.
  const filesystemOnlyAlternateRoots = [...new Set(bindings.flatMap(binding => binding.freshness?.protected_paths ?? []))];
  const protection = [...new Set((await Promise.all([undefined, ...directories].map(cwd =>
    currentSnapshotProtection(directory, manifest, cwd, { filesystemOnlyAlternateRoots })))).flat())];
  const scratch = bindings.map(binding => ({ binding, excludes: snapshotScratchExclusion(binding, protection) }));
  const controls = bindings.map(binding => ({ binding, excludes: snapshotControlExclusion(directory, binding, protection) }));
  const scopes = [...scope.read, ...scope.write].map(path => resolve(directory, normalizeManifestScope(manifestScope(path)).path));
  const broadOutput = scope.write.some(path => resolve(directory, normalizeManifestScope(manifestScope(path)).path) === resolve(directory));
  const explicit = [...scopes, ...protection].filter(path => path !== resolve(directory));
  const related = (root: string, path: string) => {
    const rest = relative(root, path);
    return rest === "" || rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest);
  };
  // A retired estimate is not evidence that every file below it was changed. Do
  // not turn an unreadable historical file into a missing current input or proof:
  // active scopes and every retained validation binding still require its bytes.
  const requiredFiles = [
    ...run.units.flatMap(({ unit }) => [...(unit.read ?? []), ...unit.write])
      .map(path => resolve(directory, normalizeManifestScope(manifestScope(path)).path)),
    ...bindings.flatMap(binding => [...binding.source_paths, ...binding.candidate_paths, ...(binding.freshness?.protected_paths ?? [])])
      .map(path => resolve(directory, path)),
    ...(scope.legacyValidationPaths ?? []).map(path => resolve(directory, path)),
  ];
  // A current exact input can reach the same bytes through a link, including a
  // link in an ancestor component or a hard link. An inaccessible resolution
  // remains unknown rather than an unrelated historical file.
  let physicalRequired: Promise<({ path: string; dev: number; ino: number } | null | undefined)[]> | undefined;
  const reportHistoricalFile = async (path: string) => {
    physicalRequired ??= Promise.all(requiredFiles.map(root => realpath(root).then(async path => {
      const info = await stat(path);
      return { path, dev: info.dev, ino: info.ino };
    }).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return undefined;
      if (error.code === "EACCES" || error.code === "EPERM") return null;
      throw error;
    })));
    const physical = await physicalRequired;
    const existing = physical.filter((root): root is { path: string; dev: number; ino: number } => !!root);
    const file = await lstat(path);
    return !physical.includes(null) && ![...requiredFiles, ...existing.map(root => root.path)]
      .some(root => related(root, resolve(directory, path))) &&
      !(file.ino && existing.some(root => root.ino === file.ino && root.dev === file.dev));
  };
  const excluded = (path: string) => {
    const absolute = resolve(directory, path);
    const covers = (binding: typeof bindings[number]) => [...binding.source_paths, ...binding.candidate_paths].some(root => {
      const rest = relative(resolve(directory, root), absolute);
      return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
    });
    const first = path.replaceAll("\\", "/").split("/")[0]!;
    const config = (process.platform === "win32" ? first.toLowerCase() : first) === ".opencode";
    if (broadOutput && (config || isRuntimeControlPath(path)) && !explicit.some(root => related(root, absolute) || related(absolute, root))) {
      // An old snapshot cannot silently acquire the new config exclusion. Review
      // uses the same saved recipe when bindings exist, including mixed old/new proof.
      if (!config || !bindings.length || controls.some(item => covers(item.binding) && item.excludes(absolute)) &&
          !controls.some(item => covers(item.binding) && !item.excludes(absolute))) return true;
    }
    return scratch.some(item => item.excludes(absolute)) &&
      !scratch.some(item => covers(item.binding) && !item.excludes(absolute));
  };
  const hash = createHash("sha256").update(JSON.stringify({ baseline,
    scope: bindings.length ? { read: scope.read, ...(scope.legacyValidationPaths ? { legacyValidationPaths: scope.legacyValidationPaths } : {}) } : scope,
    units: run.units.map(unit => bindings.length ? { id: unit.unit.id, read: unit.unit.read, validation: unit.unit.validation,
      acceptance: unit.unit.acceptance_indices } : { unit: unit.unit, hashes: unit.hashes }) }));
  const candidateHash = hash.copy(); // Optional excerpt selection is presentation, not candidate bytes.
  const sourceUpdate = (value: string | Buffer) => { hash.update(value); candidateHash.update(value); };
  const writes = [...new Set(scope.write.map(path => rootScope(path) ? "." : normalizeManifestScope(path).path))];
  const focused: { entry: MissionEvidenceExcerpt; lines: string[]; bytes: number; lineCapped: boolean }[] = [];
  for (const entry of evidence) {
    const absolute = resolve(directory, entry.path);
    const local = relative(resolve(directory), absolute);
    // Review references are read-only context, not new execution/validation inputs.
    // Keep the declared external-artifact route across narrower replans as well.
    const allowed = (local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local)) ||
      [...scope.read, ...scope.write].some(path => {
        const root = resolve(directory, path === "." ? path : normalizeManifestScope(path).path), rest = relative(root, absolute);
        return rest === "" || (rest !== ".." && !rest.startsWith(`..${sep}`) && !isAbsolute(rest));
      });
    const fail = (reason: string) => new Error(`mission-review-evidence: ${entry.path}: ${reason}`);
    if (!allowed) throw fail("outside the project and declared inputs/outputs; select a project file or an existing declared input/output");
    if (!Number.isSafeInteger(entry.offset) || entry.offset < 1 || !Number.isSafeInteger(entry.limit) || entry.limit < 1) {
      throw fail("use a positive safe-integer line offset and limit");
    }
    try {
      const info = await lstat(absolute);
      if (!info.isFile()) throw new Error("select a regular file");
      hash.update(JSON.stringify(entry)).update(String(info.size));
      const stream = createReadStream(absolute);
      stream.on("data", chunk => hash.update(chunk));
      const lines = createInterface({ input: stream, crlfDelay: Infinity });
      // The iterator still rejects on the forwarded error. Keep an error listener
      // through cleanup too: readline can emit again as the failed stream closes.
      lines.on("error", () => {});
      stream.on("error", error => lines.emit("error", error));
      const excerpt: string[] = [];
      let number = 0, bytes = 0;
      try {
        for await (const line of lines) {
          number++;
          if (number >= entry.offset && number - entry.offset < Math.min(entry.limit, 200)) {
            const text = `${number}: ${line.slice(0, 2_000)}\n`;
            excerpt.push(text);
            bytes += Buffer.byteLength(text);
          }
        }
      } finally { lines.close(); stream.destroy(); }
      if (entry.offset > number) throw new Error(`offset ${entry.offset} exceeds ${number} lines; select existing lines`);
      focused.push({ entry, lines: excerpt, bytes, lineCapped: entry.limit > 200 && number - entry.offset >= 200 });
    } catch (error) {
      throw fail(error instanceof Error ? error.message : String(error));
    }
  }
  // Keep room for the baseline diff. Reserve notices only after the allocated whole lines show
  // truncation; pre-reserving every possible notice can hide all six otherwise fitting references.
  const heading = (entry: MissionEvidenceExcerpt) => `\n--- evidence: ${entry.path}:${entry.offset} ---\n`;
  const truncated = (entry: MissionEvidenceExcerpt) => `[FOCUSED EXCERPT TRUNCATED: ${entry.path}:${entry.offset}; Reviewer can read the remaining lines directly]\n`;
  // Read-only reviews retain their smaller existing envelope; code reviews may use the space
  // previously reserved for automatic diff prefixes, while leaving room for changed-file context.
  const limit = writes.length ? 18_000 : 11_000;
  const headings = focused.reduce((size, { entry }) => size + Buffer.byteLength(heading(entry)), 0);
  const needsNotice = focused.map(({ lineCapped }) => lineCapped);
  let allowances: number[];
  while (true) {
    const notices = focused.reduce((size, { entry }, index) =>
      size + (needsNotice[index] ? Buffer.byteLength(truncated(entry)) : 0), 0);
    allowances = focusedAllowances(focused.map(item => item.bytes), Math.max(0, limit - headings - notices));
    let changed = false;
    for (const [index, item] of focused.entries()) {
      if (!needsNotice[index] && visibleLineCount(item.lines, allowances[index]!) < item.lines.length) {
        needsNotice[index] = true;
        changed = true;
      }
    }
    if (!changed) break;
  }
  let selected = "";
  for (const [index, item] of focused.entries()) {
    selected += heading(item.entry);
    selected += item.lines.slice(0, visibleLineCount(item.lines, allowances[index]!)).join("");
    if (needsNotice[index]) selected += truncated(item.entry);
  }
  const truncatedEvidence = focused.flatMap(({ entry }, index) => needsNotice[index] ? [`${entry.path}:${entry.offset}`] : []);
  if (writes.length === 0) return { fingerprint: `sha256:${hash.digest("hex")}`, candidateFingerprint: `sha256:${candidateHash.digest("hex")}`,
    excerpt: selected + "[Read-only units: no declared output files. Review the supplied observations, traces and validation evidence.]",
    truncatedEvidence, truncatedSource: [], uninspectedHistoricalFiles: [] };
  // The shared dependency environment is local tooling, never reviewed or pinned source.
  const external: string[] = [], local: string[] = [];
  // What any check accepted as part of its result stays reviewed, even when another unit only worked beside it.
  // An accepted file or directory inside a shared one is its own entry and does not bring the rest back.
  const accepted = bindings.flatMap(binding => binding.candidate_paths.map(path => resolve(binding.project_root ?? directory, path)));
  const temporary = new Set([...await temporaryOutputs(directory, manifest, [...directories])].filter(path =>
    !accepted.some(item => { const inside = relative(item, path); return inside !== ".." && !/^\.\.[\\/]/u.test(inside) && !isAbsolute(inside); })));
  for (const path of writes) {
    if (temporary.has(resolve(directory, path))) continue;
    const scoped = relative(directory, resolve(directory, path)).replaceAll("\\", "/");
    if (scoped === ".." || scoped.startsWith("../") || isAbsolute(scoped)) external.push(resolve(path));
    else local.push(scoped || ".");
  }
  const toolInput = scope.read.some(path => normalizeManifestScope(path).path.startsWith(TOOL_ENVIRONMENT));
  const untracked = new Set<string>(), currentFiles = new Set<string>();
  const collected = new Set<string>();
  const uninspectedGit = new Set<string>();
  const internalGit = new Set<string>();
  const unreadableLocal = new Map<string, string>();
  const unreadableLocalFiles = new Map<string, string>();
  // A Location may inherit an ancestor repository while its actual outputs live in a
  // nested repository/worktree. Resolve that boundary before asking the outer Git:
  // ls-files can return the whole ignored repository (or fail internally) for a narrow output.
  const rootLocal: string[] = [], nested = new Map<string, string[]>();
  for (const path of local) {
    let current = resolve(directory), repository: string | undefined, deniedDirectory: string | undefined;
    for (const part of path.split("/")) {
      current = resolve(current, part);
      const info = await lstat(current).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT" && error.code !== "ENOTDIR") throw error;
        return undefined;
      });
      if (!info?.isDirectory()) break; // Missing files and symlink targets are not traversed.
      if (current === resolve(directory)) continue;
      const metadata = await lstat(join(current, ".git")).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "EACCES" || error.code === "EPERM") {
          // Probing metadata searches the directory too. Preserve this boundary as
          // uninspected, without traversing or widening a narrower declared output.
          deniedDirectory = relative(directory, current).replaceAll("\\", "/");
          unreadableLocal.set(deniedDirectory, error.code);
          return undefined;
        }
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (deniedDirectory !== undefined) break;
      if (metadata) repository = current; // Includes .git files and broken worktrees: Git must diagnose them.
    }
    if (deniedDirectory !== undefined) { collected.add(deniedDirectory); untracked.add(deniedDirectory); }
    else if (repository) nested.set(repository, [...(nested.get(repository) ?? []), relative(repository, resolve(directory, path)).replaceAll("\\", "/") || "."]);
    else rootLocal.push(path);
  }
  const gitScopes = [...rootLocal, ...(toolInput ? [] : [`:(exclude)${TOOL_ENVIRONMENT}`])];
  // Review inventories can enter Worker-writable repositories. Do not execute their
  // configured fsmonitor hooks while gathering review source outside native permissions.
  const git = async (args: string[]) => (await runGit(["-c", "core.fsmonitor=false", ...args], { cwd: directory, maxBuffer: 8 * 1024 * 1024 })).stdout;
  let names = "", ignored = "", repository = true, scopedDiff = "";
  const directoryChildren = async (absolute: string, path: string) => {
    if (unreadableLocal.has(path)) return undefined;
    try {
      // A non-Git Mission inventories historical outputs in place. A denied cwd must
      // not become a Git spawn failure, nor may an executable Git failure be called
      // "not a repository". Apply only the existing review-only coverage disclosure.
      await access(absolute, constants.R_OK | constants.X_OK);
      return await readdir(absolute, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") throw error;
      unreadableLocal.set(path, code);
      return undefined;
    }
  };
  // Apply the same metadata boundary to every enclosing worktree, including
  // nested output repositories, before producing any automatic diff.
  const checkedInternalGit = new Set<string>();
  const detectInternalGit = async (names: readonly string[]) => {
    for (const name of names.filter(Boolean)) {
      const parts = name.split("/");
      for (let count = 1; count < parts.length; count++) {
        const path = parts.slice(0, count).join("/");
        if (checkedInternalGit.has(path) || [...internalGit].some(root => path === root || path.startsWith(`${root}/`))) continue;
        checkedInternalGit.add(path);
        const absolute = resolve(directory, path);
        const head = await lstat(join(absolute, "HEAD")).catch((error: NodeJS.ErrnoException) => {
          if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code ?? "")) return undefined;
          throw error;
        });
        if (!head?.isFile()) continue;
        const probe = await runGit(["-c", "core.fsmonitor=false", "rev-parse", "--is-inside-git-dir", "--is-inside-work-tree"],
          { cwd: absolute, maxBuffer: 8 * 1024 * 1024 }).catch(() => undefined);
        if (probe?.stdout.replaceAll("\r", "").trim() === "true\nfalse") internalGit.add(path);
      }
    }
  };
  const collectRepository = async (absolute: string, path: string, pathspec: string[]): Promise<void> => {
    const marker = await lstat(join(absolute, ".git")).catch((error: NodeJS.ErrnoException) => { if (error.code !== "ENOENT") throw error; });
    let gitdir: string | undefined;
    try { gitdir = marker ? await trustedNestedGitdir(directory, absolute) : undefined; }
    catch (error) {
      const samePath = (other: string) => process.platform === "win32"
        ? resolve(other).toLowerCase() === resolve(absolute).toLowerCase() : resolve(other) === resolve(absolute);
      if (!hasNestedGitAlternates(error, absolute) || !filesystemOnlyAlternateRoots.some(samePath)) throw error;
      // Do not invoke Git, follow object alternates, or invent a diff. Inventory
      // only the declared filesystem outputs, with an explicit history gap below.
      for (const spec of pathspec) {
        const target = resolve(absolute, spec), within = relative(absolute, target);
        if (within === ".." || within.startsWith(`..${sep}`) || isAbsolute(within)) throw error;
        const scoped = relative(directory, target).replaceAll("\\", "/") || ".";
        collected.add(scoped); untracked.add(scoped);
      }
      uninspectedGit.add(path);
      sourceUpdate(JSON.stringify(["uninspected-git-history", path]));
      return;
    }
    const sanitize = isLocallyControlledNestedGitdir(absolute, gitdir) || await isWritableNestedGitdir(directory, gitdir);
    const scopedGit = async (args: string[]) => {
      try {
        return (await runGit([...pinnedGitArguments(absolute, gitdir), "-c", "core.fsmonitor=false", ...args],
          { cwd: absolute, maxBuffer: 8 * 1024 * 1024 })).stdout;
      } catch (error) { throw sanitize ? sanitizedNestedGitError(error) : error; }
    };
    const tracked = await scopedGit(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...pathspec]);
    const prefix = (name: string) => join(path, name).replaceAll("\\", "/");
    for (const name of tracked.split("\0").filter(Boolean)) { collected.add(prefix(name)); currentFiles.add(prefix(name)); }
    for (const name of (await scopedGit(["ls-files", "-z", "--others", "--exclude-standard", "--", ...pathspec])).split("\0").filter(Boolean)) untracked.add(prefix(name));
    const ignored = await scopedGit(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...pathspec]);
    for (const name of ignored.split("\0").filter(Boolean)) {
      collected.add(prefix(name)); untracked.add(prefix(name));
    }
    await detectInternalGit([...tracked.split("\0"), ...ignored.split("\0")].filter(Boolean).map(prefix));
    const diffPaths = [...pathspec, ...[...internalGit].filter(root => related(absolute, resolve(directory, root)))
      .map(root => `:(exclude)${relative(absolute, resolve(directory, root)).replaceAll("\\", "/")}/**`)];
    // The Mission baseline belongs to its root, not these different repositories.
    // Without a baseline here, committed outputs still appear as current content.
    const delta = await withFilterlessGit(absolute, async git => {
      const gitlinks: string[] = [];
      const dirty = await dirtyGitSubmodules(absolute, git, diffPaths, "diff", false,
        (child, head) => sourceUpdate(JSON.stringify(["gitlink", prefix(child), head])), gitlinks);
      const patches = await gitlinkPatches(git, gitlinks, diffPaths);
      for (const item of dirty) currentFiles.add(prefix(item.path));
      for (const path of patches.keys()) currentFiles.add(prefix(path));
      return (await currentGitDiff(git, diffPaths)) + [...patches.values()].join("") + submoduleDiff(dirty);
    }, gitdir, directory);
    if (delta) scopedDiff += `\n--- repository output: ${path} ---\n${delta}`;
  };
  for (const [absolute, paths] of nested) {
    await collectRepository(absolute, relative(directory, absolute).replaceAll("\\", "/"), paths);
  }
  try {
    if (rootLocal.length) {
      names = await git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...gitScopes]);
      for (const path of (await git(["ls-files", "-z", "--others", "--exclude-standard", "--", ...gitScopes])).split("\0").filter(Boolean)) untracked.add(path);
      ignored = await git(["ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--", ...gitScopes]);
    }
  } catch (error) {
    if (!notRepository(error)) throw error;
    repository = false;
    // Mission storage can be outside Git while its declared outputs are repositories,
    // worktrees or plain files. Inventory those outputs in place, not the storage root.
    const walked = new Set<string>();
    const collect = async (path: string): Promise<void> => {
      if (walked.has(path) || excluded(path)) return;
      walked.add(path);
      if (!toolInput && (path === TOOL_ENVIRONMENT || path.startsWith(`${TOOL_ENVIRONMENT}/`))) return;
      const absolute = resolve(directory, path);
      const stat = await lstat(absolute).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
        return undefined;
      });
      if (!stat?.isDirectory()) { collected.add(path); untracked.add(path); return; }
      const children = await directoryChildren(absolute, path);
      if (!children) { collected.add(path); untracked.add(path); return; }
      // Shared tooling is rooted at the Mission, not each output repository.
      try { await collectRepository(absolute, path, ["."]); }
      catch (error) {
        let gitInternal = false;
        if (/fatal: this operation must be run in a work tree/u.test(String((error as NodeJS.ErrnoException & { stderr?: string }).stderr ?? ""))) {
          const marker = await lstat(join(absolute, ".git")).catch((failure: NodeJS.ErrnoException) => {
            if (failure.code === "ENOENT") return undefined;
            throw failure;
          });
          if (!marker) {
            const probe = await runGit(["-c", "core.fsmonitor=false", "rev-parse", "--is-inside-git-dir", "--is-inside-work-tree"],
              { cwd: absolute, maxBuffer: 8 * 1024 * 1024 }).catch(() => undefined);
            gitInternal = probe?.stdout.replaceAll("\r", "").trim() === "true\nfalse";
          }
        }
        // Git-internal directories have no worktree to enumerate. They are still
        // declared filesystem outputs: descend and fingerprint their bytes, rather
        // than treating an unrelated Git error as permission to skip them.
        if (!notRepository(error) && !gitInternal) throw error;
        if (gitInternal && ![...internalGit].some(root => path === root || path.startsWith(`${root}/`))) internalGit.add(path);
        for (const child of children.map(child => child.name).filter(name => name !== ".git").sort()) {
          await collect(join(path, child).replaceAll("\\", "/"));
        }
        return;
      }
    };
    for (const path of rootLocal) await collect(path);
  }
  names = [...new Set([...names.split("\0").filter(Boolean), ...collected])].sort().join("\0");
  // A parent worktree can enumerate a separate Git directory as ordinary files.
  // Detect its root before producing either automatic file previews or Git diffs:
  // both can otherwise disclose config and other metadata to the Reviewer.
  if (repository) {
    await detectInternalGit([...names.split("\0"), ...ignored.split("\0")]);
    for (const path of internalGit) gitScopes.push(`:(exclude)${path}/**`);
  }
  // Go's ignored in-project caches may be writable during validation but are not candidate
  // output. Keep every other ignored declared output visible and fingerprinted, including
  // directories of generated artifacts; focused references can still pin a cache file.
  for (const path of ignored.split("\0").filter(Boolean)) untracked.add(path);
  const omitted: string[] = [];
  const unreadable: string[] = [];
  const unreadableExternalFiles: string[] = [];
  const outsideLinks: string[] = [];
  let diff = scopedDiff;
  if (repository && rootLocal.length && displayBaseline) {
    // HEAD-only diffs are empty once the author commits. Display the original mission delta
    // or the focused correction delta without changing the full fingerprint basis.
    await withFilterlessGit(directory, async git => {
      const gitlinks: string[] = [];
      const dirty = await dirtyGitSubmodules(directory, git, gitScopes, "diff", false,
        (path, head) => sourceUpdate(JSON.stringify(["gitlink", path, head])), gitlinks);
      const patches = await gitlinkPatches(git, gitlinks, gitScopes, displayBaseline);
      for (const item of dirty) currentFiles.add(item.path);
      for (const path of patches.keys()) currentFiles.add(path);
      const changed = [...new Set([...(await git(["diff", "--name-only", "-z", "--no-ext-diff", displayBaseline, "--", ...gitScopes]))
        .split("\0").filter(path => path && !excluded(path)), ...[...patches.keys(), ...dirty.map(item => item.path)].filter(path => !excluded(path))])];
      const shown = changed.slice(0, 16);
      const heading = changed.length ? `Changed since ${displayBaseline === baseline ? "mission" : "correction"} baseline (${displayBaseline}; ${changed.length} paths):\n` : "";
      const headers = shown.map(path => `\n--- changed: ${path} ---\n`);
      const available = Math.max(0, 24_000 - Buffer.byteLength(selected + heading) -
        headers.reduce((size, title) => size + Buffer.byteLength(title), 0) - 500);
      const allowance = shown.length ? Math.min(3_000, Math.floor(available / shown.length)) : 0;
      diff += heading;
      for (const [index, path] of shown.entries()) {
        const patch = (await git(["diff", "--no-ext-diff", "--no-textconv", displayBaseline, "--", path])) + (patches.get(path) ?? "") +
          submoduleDiff(dirty.filter(item => item.path === path));
        const bytes = Buffer.from(patch);
        if (allowance <= 0) { omitted.push(path); continue; }
        diff += `${headers[index]}${bytes.subarray(0, allowance).toString("utf8")}`;
        if (bytes.length > allowance) omitted.push(path);
      }
      omitted.push(...changed.slice(shown.length));
    });
  } else if (repository && rootLocal.length) {
    diff += await withFilterlessGit(directory, async git => {
      const gitlinks: string[] = [];
      const dirty = await dirtyGitSubmodules(directory, git, gitScopes, "diff", false,
        (path, head) => sourceUpdate(JSON.stringify(["gitlink", path, head])), gitlinks);
      const patches = await gitlinkPatches(git, gitlinks, gitScopes);
      for (const item of dirty) currentFiles.add(item.path);
      for (const path of patches.keys()) currentFiles.add(path);
      return (await currentGitDiff(git, gitScopes)) + [...patches.values()].join("") + submoduleDiff(dirty);
    });
  }
  const unchanged = diff.length === 0;
  let excerpt = selected + diff;
  const paths = [...new Set([...names.split("\0"), ...ignored.split("\0")].filter(Boolean))].sort();
  const visited = new Set<string>();
  const visit = async (path: string, includedByParent = false): Promise<void> => {
    if (excluded(path)) return;
    if (visited.has(path)) return;
    visited.add(path);
    sourceUpdate(JSON.stringify(path));
    try {
      const absolute = resolve(directory, path), stat = await lstat(absolute);
      sourceUpdate(String(stat.mode));
      // Git metadata may contain credentials; pin its bytes without placing its
      // contents in the automatic Reviewer excerpt.
      const internal = [...internalGit].some(root => path === root || path.startsWith(`${root}/`));
      const include = !internal && (includedByParent || untracked.has(path) || currentFiles.has(path) || unchanged);
      const heading = `\n--- ${includedByParent || untracked.has(path) ? "new file" : "current file"}: ${path} ---\n`;
      const room = include ? Math.max(0, 24_000 - Buffer.byteLength(excerpt) - Buffer.byteLength(heading)) : 0;
      let preview = Buffer.alloc(0);
      if (stat.isSymbolicLink()) {
        const content = Buffer.from(await readlink(absolute));
        sourceUpdate(String(content.length)); sourceUpdate(content);
        preview = content.subarray(0, room);
      } else if (stat.isDirectory()) {
        sourceUpdate("directory");
        // Keep denied directories in the candidate fingerprint and outside the clipped
        // preview notice. This is missing Review coverage, never validation evidence.
        const children = await directoryChildren(absolute, path);
        if (!children) {
          sourceUpdate(`uninspected-directory:${unreadableLocal.get(path)}`);
          if (include) {
            const notice = heading + "[not inspected: permission denied; select specific result files as review evidence]\n";
            if (Buffer.byteLength(excerpt) + Buffer.byteLength(notice) <= 24_000) excerpt += notice;
          }
          return;
        }
        if (include) {
          const marker = "[directory; contained artifacts follow]\n";
          const headingFits = Buffer.byteLength(excerpt) + Buffer.byteLength(heading) + Buffer.byteLength(marker) <= 24_000;
          if (headingFits) excerpt += heading + marker;
          else omitted.push(path);
        }
        // Nested repository metadata is not candidate output and can crowd out its actual files.
        const ordered = children.filter(child => child.name !== ".git")
          .sort((left, right) => Number(left.isDirectory()) - Number(right.isDirectory()) ||
            (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));
        for (const child of ordered) {
          await visit(join(path, child.name).replaceAll("\\", "/"), include);
        }
      } else {
        if (!stat.isFile()) throw new Error("mission-review-source: unsupported artifact type");
        sourceUpdate(String(stat.size));
        let received = false;
        try {
          for await (const part of createReadStream(absolute)) {
            received = true;
            const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part);
            sourceUpdate(bytes);
            if (preview.length < room) preview = Buffer.concat([preview, bytes.subarray(0, room - preview.length)]);
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (received || !["EACCES", "EPERM"].includes(code ?? "") || !(await reportHistoricalFile(absolute))) throw error;
          sourceUpdate(`uninspected-file:${code}`);
          unreadableLocalFiles.set(path, code!);
          if (include) {
            const notice = heading + "[not inspected: permission denied; file bytes not fingerprinted]\n";
            if (Buffer.byteLength(excerpt) + Buffer.byteLength(notice) <= 24_000) excerpt += notice;
          }
          return;
        }
      }
      if (include && !stat.isDirectory()) {
        const headingFits = Buffer.byteLength(excerpt) + Buffer.byteLength(heading) <= 24_000;
        if (headingFits) {
          const rendered = preview.includes(0) ? "[binary artifact: bytes fingerprinted]" : preview.toString("utf8");
          let shown = rendered;
          if (Buffer.byteLength(rendered) > room) {
            let used = 0;
            const chars: string[] = [];
            for (const char of rendered) {
              const bytes = Buffer.byteLength(char);
              if (used + bytes > room) break;
              chars.push(char);
              used += bytes;
            }
            shown = chars.join("");
          }
          excerpt += heading + shown;
          if (stat.size > room || Buffer.byteLength(rendered) > room) omitted.push(path);
        } else omitted.push(path);
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; sourceUpdate("deleted"); }
  };
  for (const path of paths) await visit(path);
  if (external.length) {
    // A declared write scope can also be a host-managed runtime directory (e.g. Docker's data root).
    // Do not make review depend on listing it; record the missing coverage instead. Protected
    // validation still requires readable outputs and does not use this review-only option.
    const artifacts = await declaredArtifacts(external, Math.max(1, 24_000 - Buffer.byteLength(excerpt)),
      { reportUnreadableDirectories: true, reportUnreadableFile: reportHistoricalFile, reportOutsideLinks: true });
    sourceUpdate(JSON.stringify(artifacts.entries));
    excerpt += artifacts.excerpt;
    if (artifacts.truncated) omitted.push("external artifacts");
    unreadable.push(...artifacts.unreadable);
    unreadableExternalFiles.push(...artifacts.unreadableFiles);
    outsideLinks.push(...artifacts.entries.filter(([, kind]) => kind === "target-not-inspected:outside-scope").map(([path]) => path));
  }
  const bytes = Buffer.from(excerpt);
  const truncatedSource = [...new Set(omitted)];
  const uninspectedHistoricalFiles = [...new Set([...unreadableLocalFiles.keys(), ...unreadableExternalFiles])].sort();
  if (bytes.length > 24_000 && truncatedSource.length === 0) truncatedSource.push("(source diff exceeds excerpt budget)");
  // Missing coverage is not a clipped source preview: disclose it even after that
  // budget is exhausted. Full link identities remain in the fingerprint above.
  const outsideNotice = outsideLinks.length ? `\n[UNINSPECTED EXTERNAL LINK TARGETS: ${outsideLinks.length} link(s); outside declared artifact roots; ` +
    `target contents not inspected or fingerprinted through these links. Link entries (first 20, clipped preview): ` +
    `${Buffer.from(JSON.stringify(outsideLinks.slice(0, 20))).subarray(0, 2_000).toString("utf8")}]` : "";
  return { fingerprint: `sha256:${hash.digest("hex")}`, candidateFingerprint: `sha256:${candidateHash.digest("hex")}`, excerpt: (bytes.length > 24_000 ? bytes.subarray(0, 24_000).toString("utf8") : excerpt) +
    (temporary.size ? `\n[TEMPORARY WORKING DIRECTORIES: ${[...temporary].slice(0, 20).join(", ")}; not part of the accepted result, contents not shown or fingerprinted. If the result was built from source there, read that source directly.]` : "") +
    (truncatedSource.length ? `\n[EXCERPT TRUNCATED: ${truncatedSource.slice(0, 20).join(", ")}; Reviewer can read/search the relevant source directly]` : "") +
    (unreadableLocal.size ? `\n[UNINSPECTED LOCAL DIRECTORIES: ${[...unreadableLocal.keys()].slice(0, 20).join(", ")}; permission denied; contents not inspected or fingerprinted; select specific result files as review evidence]` : "") +
    (unreadable.length ? `\n[UNINSPECTED EXTERNAL DIRECTORIES: ${unreadable.slice(0, 20).join(", ")}; select specific result files as review evidence]` : "") + outsideNotice +
    (internalGit.size ? `\n[GIT INTERNAL FILES: ${[...internalGit].slice(0, 20).join(", ")}; bytes fingerprinted, contents omitted from automatic excerpts; Git history and diffs are not established.]` : "") +
    (uninspectedHistoricalFiles.length ? `\n[UNINSPECTED HISTORICAL FILES: ${uninspectedHistoricalFiles.slice(0, 20).join(", ")}; permission denied; file bytes not inspected or fingerprinted. Historical scope alone does not establish whether they changed or are relevant; assess any material coverage gap explicitly.]` : "") +
    (uninspectedGit.size ? `\n[UNINSPECTED GIT HISTORY: ${[...uninspectedGit].slice(0, 20).join(", ")}; current declared files only. Git was not run against writable alternates; baseline diffs and tracked deletions are not established.]` : ""),
    truncatedEvidence, truncatedSource, uninspectedHistoricalFiles };
}
