/**
 * A provider forgets a conversation it has not seen for about an hour, and a changed host or plugin changes the text
 * in front of it. The next request then pays for the whole conversation again, however small its own work is. When
 * that is about to happen to a long Sortie conversation, continue it from a short checkpoint instead. The checkpoint
 * quotes the saved conversation and costs no model call; the host keeps the newest messages beside it.
 */
type Value = Record<string, unknown>;
const record = (value: unknown): value is Value => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): Value[] => (Array.isArray(value) ? value : record(value) && Array.isArray(value.data) ? value.data : []).filter(record);
const created = (message: Value) => record(message.time) && typeof message.time.created === "number" ? message.time.created : 0;

export const CACHE_LIFETIME = 60 * 60_000;
/** Below this, rewriting the conversation costs about as much as starting from a checkpoint. */
export const LONG_CONTEXT = 120_000;
/** Estimated tokens quoted from the conversation; user messages have their own share so older requests survive. */
const QUOTED = 12_000, QUOTED_USER = 8_000;
/** A longer previous checkpoint is left to the host, whose model condenses it properly. */
const PREVIOUS = 40_000;
const STATE = "## Current Sortie state", NOTE = "This checkpoint quotes the saved conversation after a long pause; no model wrote it.";

/** Latin text is about four characters a token, Japanese about one. */
export function estimateTokens(text: string): number {
  let wide = 0;
  for (const character of text) if (character.charCodeAt(0) >= 0x2e80) wide += 1;
  return Math.ceil((text.length - wide) / 4 + wide);
}

const promptTokens = (message: Value): number => {
  const tokens = record(message.tokens) ? message.tokens : {}, cache = record(tokens.cache) ? tokens.cache : {};
  return [tokens.input, cache.read, cache.write].reduce<number>((sum, value) => sum + (typeof value === "number" ? value : 0), 0);
};

/** `history` is the active context: the last compaction and everything after it. */
export function mustRewrite(history: unknown, prefixChanged: boolean, now = Date.now()): boolean {
  const last = list(history).filter(message => message.type === "assistant" && promptTokens(message) > 0).at(-1);
  if (!last || promptTokens(last) < LONG_CONTEXT) return false;
  // The provider saw the conversation when that request started, not when its tools finished.
  return prefixChanged || now - created(last) >= CACHE_LIFETIME;
}

const clip = (text: string, limit: number) => text.length <= limit ? text
  : `${text.slice(0, Math.ceil(limit * .7))}\n[… ${text.length - limit} characters left out …]\n${text.slice(-Math.floor(limit * .3))}`;
const line = (value: unknown, limit: number) => {
  const text = (typeof value === "string" ? value : JSON.stringify(value) ?? "").replace(/\s+/gu, " ").trim();
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
};

function entry(message: Value): { user: boolean; text: string } | undefined {
  if (message.type === "user") {
    const files = list(message.files).map(file => ` [attached: ${String(file.name ?? file.mime ?? "file")}]`).join("");
    return { user: true, text: `**User:** ${clip(String(message.text ?? ""), 6_000)}${files}` };
  }
  if (message.type === "synthetic") {
    // Only results of other agents and jobs matter later; the host repeats its own notices when they apply.
    if (!record(message.metadata) || typeof message.metadata.source !== "string") return undefined;
    return { user: false, text: `**Result received:** ${clip(String(message.text ?? ""), 2_500)}` };
  }
  if (message.type !== "assistant") return undefined;
  const lines = list(message.content).flatMap(part => {
    if (part.type === "text" && typeof part.text === "string" && part.text.trim()) return [`**Assistant:** ${clip(part.text, 3_000)}`];
    if (part.type !== "tool") return [];
    const state = record(part.state) ? part.state : {};
    return [`- ${String(part.name)} (${String(state.status ?? "unknown")}): ${line(state.input, 220)}`];
  });
  return lines.length ? { user: false, text: lines.join("\n") } : undefined;
}

/** Newest first until each share is spent, then back in order. */
export function checkpoint(history: unknown, state: readonly string[] = []): string | undefined {
  const messages = list(history), index = messages.map(message => message.type === "compaction" && message.status === "completed").lastIndexOf(true);
  const previous = index < 0 ? "" : String(messages[index]!.summary ?? "").split(`\n${STATE}\n`)[0]!.trim();
  // A provider's own compaction has no readable summary to carry forward.
  if (index >= 0 && !previous || estimateTokens(previous) > PREVIOUS) return undefined;
  const entries = messages.slice(index + 1).flatMap(message => entry(message) ?? []);
  let quoted = QUOTED, users = QUOTED_USER, omitted = 0;
  const kept: string[] = [];
  for (const item of [...entries].reverse()) {
    const cost = estimateTokens(item.text);
    if (cost <= quoted) quoted -= cost;
    else if (item.user && cost <= users) users -= cost;
    else { omitted += 1; continue; }
    kept.unshift(item.text);
  }
  if (!kept.length) return undefined;
  return [
    ...(previous ? [previous] : [`${NOTE}\nCommand output and file contents are left out. Reread only what the next step needs; check the current files before editing.`]),
    `## Conversation ${previous ? "since that point" : ""}`.trim(),
    ...(omitted ? [`(${omitted} older entries left out)`] : []),
    ...kept,
    ...(state.length ? [`${STATE}\n${state.join("\n\n")}`] : []),
  ].join("\n\n").replace(`\n\n${STATE}\n`, `\n${STATE}\n`);
}

/** The newest messages in full, for a request that is already being built and cannot be compacted first. */
export function recent(history: unknown, budget = 15_000): string {
  const messages = list(history).filter(message => ["user", "synthetic", "assistant"].includes(String(message.type)));
  const kept: string[] = [];
  for (const [index, message] of [...messages].reverse().entries()) {
    const text = message.type !== "assistant" ? `[${message.type === "user" ? "User" : "Synthetic context"}]: ${String(message.text ?? "")}`
      : list(message.content).flatMap(part => {
        if (part.type === "text") return [`[Assistant]: ${String(part.text ?? "")}`];
        if (part.type !== "tool") return [];
        const state = record(part.state) ? part.state : {}, failure = record(state.error) ? state.error.message : undefined;
        const output = typeof state.content === "string" ? state.content
          : list(state.content).map(item => typeof item.text === "string" ? item.text : `[${String(item.type)}]`).join("\n");
        // The model has not answered the newest results yet; older ones it has already used.
        return [`[Tool call]: ${String(part.name)}(${clip(JSON.stringify(state.input) ?? "", 4_000)})`,
          `[Tool ${failure ? "error" : "result"}]: ${clip(String(failure ?? output), index === 0 ? 16_000 : 1_250)}`];
      }).join("\n");
    budget -= estimateTokens(text);
    if (budget < 0 && kept.length) break;
    kept.unshift(text);
  }
  return kept.join("\n");
}

interface Host {
  history(sessionID: string): Promise<unknown>;
  compact?(sessionID: string): Promise<unknown>;
  eligible(sessionID: string): Promise<boolean>;
  storage?: { get(key: string): Promise<unknown>; set(key: string, value: unknown): Promise<void>; remove?(key: string): Promise<void> };
  /** Whatever decides the text in front of the conversation: host and plugin release. */
  prefix: string;
}

export class ColdResume {
  private readonly seen = new Map<string, number>();
  private readonly tried = new Map<string, string>();
  private readonly waiting = new Set<string>();
  constructor(private readonly host: Host) {}
  private key(sessionID: string): string { return `v2-cache-prefix:${sessionID}`; }

  /** The active conversation when its next request would rewrite all of it, asked at most once per provider response. */
  private async due(sessionID: string): Promise<Value[] | undefined> {
    const now = Date.now(), before = this.seen.get(sessionID);
    this.seen.set(sessionID, now);
    if (!this.host.compact || before !== undefined && now - before < CACHE_LIFETIME) return undefined;
    if (!await this.host.eligible(sessionID)) { this.seen.delete(sessionID); return undefined; }
    const changed = before === undefined && await this.host.storage?.get(this.key(sessionID)) !== this.host.prefix;
    if (changed) await this.host.storage?.set(this.key(sessionID), this.host.prefix);
    const history = list(await this.host.history(sessionID));
    if (!mustRewrite(history, changed, now)) return undefined;
    const last = String(history.filter(message => message.type === "assistant").at(-1)?.id);
    if (this.tried.get(sessionID) === last) return undefined;
    this.tried.set(sessionID, last);
    return history;
  }

  /** Before a model step: the host compacts first, then delivers the waiting input to the shorter conversation. */
  async beforeStep(sessionID: string): Promise<void> {
    if (!await this.due(sessionID)) return;
    this.waiting.add(sessionID);
    try { await this.host.compact!(sessionID); }
    catch (error) { this.waiting.delete(sessionID); throw error; }
  }

  /** A request sent again after a provider's usage limit reset skips that boundary; shorten this one and compact next. */
  async retried(sessionID: string): Promise<string | undefined> {
    const history = await this.due(sessionID), summary = history && checkpoint(history);
    if (!summary) return undefined;
    this.waiting.add(sessionID);
    await this.host.compact!(sessionID).catch(() => this.waiting.delete(sessionID));
    return `<conversation-checkpoint>\n<summary>\n${summary}\n</summary>\n<recent-context>\n${recent(history)}\n</recent-context>\n</conversation-checkpoint>\n\n` +
      "Continue the work above from where it stopped. Do not repeat completed work.";
  }

  /** The checkpoint for a compaction requested here; any other compaction keeps the host's own summary. */
  async summary(sessionID: string, state: readonly string[]): Promise<string | undefined> {
    return this.waiting.delete(sessionID) ? checkpoint(await this.host.history(sessionID), state) : undefined;
  }

  async forget(sessionID: string): Promise<void> {
    this.seen.delete(sessionID); this.tried.delete(sessionID); this.waiting.delete(sessionID);
    await this.host.storage?.remove?.(this.key(sessionID));
  }
}
