/**
 * Calls a Code Mode script makes are absent from native history: the host keeps only the outer `execute` part.
 * With OpenCode's `full_codemode` flag (on by default in Dev builds) read, edit and shell are reachable only that
 * way, so a passing check looked as if it had never run. Every such call still reaches the plugin hooks with its own
 * ID; retain it and show it in history as the direct call it stands for.
 */
type Value = Record<string, unknown>;
interface Storage {
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown): Promise<void>;
  remove?(key: string): Promise<void>;
  scan?(input: { prefix: string; after?: string; limit?: number }): Promise<{ entries: readonly { key: string; value: unknown }[]; next?: string }>;
}

const PREFIX = "v2-nested-call:";
const NATIVE = new Set(["read", "edit", "write", "patch", "shell"]);
const OUTPUT_LIMIT = 16_000;
const EDIT_TEXT_LIMIT = 2_000;
const record = (value: unknown): value is Value => value !== null && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const clip = (text: string, limit: number) => text.length > limit ? `${text.slice(0, limit)}\n[truncated]` : text;
const plain = (value: unknown): unknown => { try { return JSON.parse(JSON.stringify(value)); } catch { return undefined; } };

/** Paths and commands stay exact; only file bodies, which no later comparison reads, are shortened. */
function retainedInput(tool: string, input: unknown): Value {
  const value = plain(input);
  if (!record(value)) return {};
  if (tool === "edit" || tool === "write") for (const key of ["content", "oldString", "newString"]) {
    if (typeof value[key] === "string") value[key] = clip(value[key], EDIT_TEXT_LIMIT);
  }
  return value;
}

function retainedMetadata(value: unknown): Value | undefined {
  const metadata = plain(value);
  if (!record(metadata)) return undefined;
  if (Array.isArray(metadata.files)) metadata.files = metadata.files.map(file => {
    if (!record(file)) return file;
    const { patch: _patch, diff: _diff, before: _before, after: _after, ...rest } = file;
    return rest;
  });
  return metadata;
}

const contentText = (content: unknown): string => typeof content === "string" ? content
  : list(content).flatMap(item => record(item) && item.type === "text" && typeof item.text === "string" ? [item.text] : []).join("\n");

/** Whether one of this message's scripts can still be running the call. */
function scriptLive(message: Value, history: readonly unknown[]): boolean {
  return list(message.content).some(part => {
    if (!record(part) || part.type !== "tool" || (part.name ?? part.tool) !== "execute" || !record(part.state)) return false;
    if (!["completed", "error"].includes(String(part.state.status))) return true;
    return scriptJobRunning(part.state, history);
  });
}

/** A script past its timeout continues as a Job; its own notification, not the launch result, ends it. */
function scriptJobRunning(state: Value, history: readonly unknown[]): boolean {
  const job = state.status === "completed" && record(state.metadata) ? state.metadata.jobID : undefined;
  return typeof job === "string" && !history.some(item => record(item) && item.type === "synthetic" &&
    record(item.metadata) && item.metadata.jobID === job);
}

export class NestedCalls {
  constructor(private readonly storage: Storage | undefined) {}

  private key(event: Value): string { return `${PREFIX}${event.sessionID}:${event.id}`; }

  private async save(event: Value, part: Value): Promise<void> {
    try { await this.storage!.set(this.key(event), { messageID: event.messageID, part }); }
    catch (error) {
      // Losing the record can only hide evidence, never invent it; the call itself must go on.
      console.warn("[sortie-dogs-v010] Code Mode call could not be retained", error instanceof Error ? error.message : "unknown");
    }
  }

  /** Our own roles' native tools only. Other sessions and other Code Mode tools are left alone. */
  owns(event: Value): boolean {
    return event.codemode === true && !!this.storage?.scan && NATIVE.has(String(event.tool)) &&
      typeof event.agent === "string" && /^dogs?-/u.test(event.agent) &&
      [event.sessionID, event.messageID, event.id].every(value => typeof value === "string" && value.length > 0);
  }

  async started(event: Value): Promise<number> {
    const ran = Date.now();
    await this.save(event, { type: "tool", id: event.id, name: event.tool, time: { created: ran, ran },
      state: { status: "running", input: retainedInput(String(event.tool), event.input) } });
    return ran;
  }

  /** A refusal by our own hook: the host never starts the tool and sends no after-event. */
  async refused(event: Value, ran: number, error: unknown): Promise<void> {
    await this.save(event, { type: "tool", id: event.id, name: event.tool, time: { created: ran, ran, completed: Date.now() },
      state: { status: "error", input: retainedInput(String(event.tool), event.input),
        error: { type: "tool.execution", message: error instanceof Error ? error.message : String(error) } } });
  }

  async settled(event: Value): Promise<void> {
    const saved = await this.storage!.get(this.key(event)).catch(() => undefined);
    const part = record(saved) && record(saved.part) ? saved.part : undefined;
    const time = part && record(part.time) ? part.time : undefined;
    // Without the observed start there is no interval to claim, so keep the outcome out of history.
    if (!time) return;
    const result = record(event.result) ? event.result : {}, failure = record(event.error) ? event.error : {};
    const metadata = retainedMetadata(result.metadata ?? failure.metadata);
    const text = contentText(result.content);
    await this.save(event, { type: "tool", id: event.id, name: event.tool, time: { ...time, completed: Date.now() },
      state: { status: event.status === "completed" ? "completed" : "error", input: retainedInput(String(event.tool), event.input),
        ...(metadata ? { metadata } : {}), ...(text ? { content: [{ type: "text", text: clip(text, OUTPUT_LIMIT) }] } : {}),
        ...(event.status === "completed" ? {} : { error: { type: "tool.execution", message: String(failure.message ?? event.status) } }) } });
  }

  private async entries(prefix: string): Promise<{ key: string; value: unknown }[]> {
    const found: { key: string; value: unknown }[] = [];
    let after: string | undefined;
    do {
      const page = await this.storage!.scan!({ prefix, ...(after ? { after } : {}) });
      found.push(...page.entries);
      after = page.next;
    } while (after);
    return found;
  }

  /** Native messages with each script's calls beside its `execute` part, in the order they ran. */
  async project(session: string, messages: readonly unknown[]): Promise<unknown[]> {
    const scripted = (message: unknown): message is Value => record(message) && message.type === "assistant" &&
      list(message.content).some(part => record(part) && part.type === "tool" && (part.name ?? part.tool) === "execute");
    if (!this.storage?.scan || !messages.some(scripted)) return [...messages];
    const calls = new Map<string, Value[]>();
    for (const { value } of await this.entries(`${PREFIX}${session}:`)) {
      if (!record(value) || typeof value.messageID !== "string" || !record(value.part) || !record(value.part.time)) continue;
      calls.set(value.messageID, [...(calls.get(value.messageID) ?? []), value.part]);
    }
    return messages.map(message => {
      if (!scripted(message)) return message;
      const live = scriptLive(message, messages);
      const nested = (calls.get(String(message.id)) ?? []).sort((left, right) =>
        Number((left.time as Value).ran) - Number((right.time as Value).ran)).map(part => {
        // A script that ended, was stopped or died with its host takes its unfinished calls along.
        if (live || !record(part.state) || part.state.status !== "running") return part;
        return { ...part, state: { ...part.state, status: "error", error: { type: "tool.execution", message: "The script ended before this call finished." } } };
      });
      const content = list(message.content).map(part => record(part) && part.type === "tool" && (part.name ?? part.tool) === "execute" &&
        record(part.state) && scriptJobRunning(part.state, messages)
        ? { ...part, state: { ...part.state, metadata: { ...(part.state.metadata as Value), status: "running" } } } : part);
      // `Bun.write` has no call of its own, only the script's file list. Its start is the one certain bound: it marks
      // earlier checks as outdated without discarding a check the same script ran afterwards.
      const written = list(message.content).flatMap(part => {
        if (!record(part) || part.type !== "tool" || (part.name ?? part.tool) !== "execute" || !record(part.state) || !record(part.time)) return [];
        const file = record(part.state.metadata) ? list(part.state.metadata.files).find(record) : undefined;
        const ran = part.time.ran;
        return file && typeof ran === "number" ? [{ type: "tool", id: `${part.id}:files`, name: "write", time: { created: ran, ran, completed: ran },
          state: { status: "completed", input: { path: file.file } } }] : [];
      });
      const last = content.reduce<number>((found, part, index) => record(part) && part.type === "tool" && (part.name ?? part.tool) === "execute" ? index : found, -1);
      return { ...message, content: [...content.slice(0, last + 1), ...written, ...nested, ...content.slice(last + 1)] };
    });
  }

  async forget(session: string): Promise<void> {
    if (!this.storage?.scan || !this.storage.remove) return;
    for (const { key } of await this.entries(`${PREFIX}${session}:`)) await this.storage.remove(key);
  }
}
