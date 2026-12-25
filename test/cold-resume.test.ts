import assert from "node:assert/strict";
import test from "node:test";
import { CACHE_LIFETIME, checkpoint, ColdResume, conversationSize, estimateTokens, mustRewrite } from "../dist/plugin/cold-resume.js";
import { reportsEveryIdle, waitForChildren } from "../dist/plugin/child-wait.js";

const HOUR = CACHE_LIFETIME;
const user = (text: string) => ({ type: "user", text, time: { created: 1 } });
const assistant = (id: string, at: number, cached: number, content: unknown[] = [{ type: "text", text: `answer ${id}` }]) =>
  ({ id, type: "assistant", content, time: { created: at }, tokens: { input: 5, output: 9, reasoning: 0, cache: { read: cached, write: 100 } } });

test("only a long conversation the provider has forgotten is worth a checkpoint", () => {
  const now = 10 * HOUR, history = (cached: number, ago: number) => [user("do it"), assistant("a", now - ago, cached)];
  assert.equal(mustRewrite(history(300_000, HOUR + 1), false, now), true);
  assert.equal(mustRewrite(history(300_000, HOUR - 60_000), false, now), false, "still cached");
  assert.equal(mustRewrite(history(300_000, 60_000), true, now), true, "a new host or plugin release changes the text in front");
  assert.equal(mustRewrite(history(40_000, 5 * HOUR), true, now), false, "short enough to send again");
  assert.equal(mustRewrite([user("first request")], true, now), false);
});

test("a long conversation states its size where its author chooses who does the work", () => {
  assert.equal(conversationSize([user("do it"), assistant("a", 1, 40_000)]), undefined);
  assert.equal(conversationSize(undefined), undefined);
  const size = conversationSize([user("do it"), assistant("a", 1, 231_000)])!;
  assert.equal(size.tokens, 231_105);
  assert.match(size.note, /231K tokens/u);
  assert.equal(conversationSize([assistant("a", 1, 231_000), { type: "compaction", status: "completed", summary: "s" }, assistant("b", 2, 30_000)]), undefined,
    "a compacted conversation is short again");
});

test("a checkpoint keeps every request that fits, recent work and the current state, without command output", () => {
  const history = [user("Build the importer. Keep the old file format."),
    ...Array.from({ length: 200 }, (_value, index) => assistant(`m${index}`, index, 200_000, [
      { type: "text", text: `Step ${index}: ${"detail ".repeat(60)}` },
      { type: "tool", name: "shell", state: { status: "completed", input: { command: `run ${index}` }, content: [{ type: "text", text: "SECRET_OUTPUT" }] } }])),
    { type: "synthetic", text: "host notice" },
    { type: "synthetic", text: '<subagent state="completed">Worker finished part 2</subagent>', metadata: { source: "subagent" } },
    user("Now add tests.")];
  const text = checkpoint(history, ["MISSION_STATE"])!;
  assert.match(text, /Build the importer\. Keep the old file format\./u);
  assert.match(text, /Now add tests\./u);
  assert.match(text, /Worker finished part 2/u);
  assert.match(text, /- shell \(completed\): \{"command":"run 199"\}/u);
  assert.match(text, /older entries left out/u);
  assert.match(text, /## Current Sortie state\nMISSION_STATE$/u);
  assert.doesNotMatch(text, /SECRET_OUTPUT|host notice|Step 0:/u);
  assert.ok(estimateTokens(text) < 22_000);

  const next = checkpoint([{ type: "compaction", status: "completed", summary: text }, assistant("n", 1, 200_000), user("And docs.")], ["NEW_STATE"])!;
  assert.match(next, /Keep the old file format[\s\S]*And docs\.[\s\S]*NEW_STATE$/u, "the previous checkpoint is carried forward");
  assert.doesNotMatch(next, /MISSION_STATE/u, "but not its outdated state");
  assert.equal(checkpoint([{ type: "compaction", status: "completed", summary: "" }, user("x")]), undefined, "an unreadable provider checkpoint is left to the host");
  assert.equal(checkpoint([{ type: "compaction", status: "completed", summary: "あ".repeat(45_000) }, user("x")]), undefined, "a long one too");
});

function host(history: unknown[], options: { prefix?: string; sortie?: boolean; reader?: () => string; saved?: Map<string, unknown> } = {}) {
  const compacted: string[] = [], saved = options.saved ?? new Map<string, unknown>();
  const cold = new ColdResume({ history: async () => history, compact: async id => { compacted.push(id); }, current: async () => ({ reader: options.reader?.() ?? "op", sortie: options.sortie !== false }),
    reader: message => String(message.agent ?? "op"), sortie: message => message.agent !== "build",
    storage: { get: async key => saved.get(key), set: async (key, value) => { saved.set(key, value); }, remove: async key => { saved.delete(key); } },
    prefix: options.prefix ?? "host-1 plugin-1" });
  return { cold, compacted, saved };
}

test("a forgotten conversation is compacted once, and only that compaction uses the checkpoint", async () => {
  const { cold, compacted } = host([user("do it"), assistant("a", Date.now() - 2 * HOUR, 300_000)]);
  assert.equal(await cold.summary("s", []), undefined, "an ordinary compaction keeps the host's summary");
  await cold.beforeStep("s");
  assert.deepEqual(compacted, ["s"]);
  assert.match((await cold.summary("s", ["STATE"]))!, /do it[\s\S]*STATE/u);
  await cold.beforeStep("s");
  assert.equal(await cold.retried("s"), undefined);
  assert.deepEqual(compacted, ["s"]);
  assert.equal(await cold.summary("s", []), undefined);
});

test("a restart on the same release keeps a warm conversation, and a new release does not", async () => {
  const history = [user("do it"), assistant("a", Date.now() - 60_000, 300_000)], saved = new Map<string, unknown>();
  await host(history, { saved }).cold.beforeStep("s");
  const same = host(history, { saved }); await same.cold.beforeStep("s");
  assert.deepEqual(same.compacted, []);
  const updated = host(history, { saved, prefix: "host-1 plugin-2" }); await updated.cold.beforeStep("s");
  assert.deepEqual(updated.compacted, ["s"]);
});

test("an agent or model that cannot read the conversation from its own cache continues from a checkpoint", async () => {
  const by = (id: string, agent: string, ago: number, cached: number) => ({ ...assistant(id, Date.now() - ago, cached), agent });
  let reader = "op";
  const history: unknown[] = [user("do it"), by("a", "op", 60_000, 300_000)];
  const taken = host(history, { reader: () => reader, saved: new Map([["v2-cache-prefix:s", "host-1 plugin-1"]]) });
  await taken.cold.beforeStep("s"); assert.deepEqual(taken.compacted, [], "its own warm conversation");
  reader = "build"; await taken.cold.beforeStep("s"); assert.deepEqual(taken.compacted, ["s"], "the change is noticed at once, within the hour");

  const now = Date.now(), read = (message: Record<string, unknown>) => String(message.agent);
  const back = [user("do it"), by("a", "op", 10 * 60_000, 300_000), by("b", "build", 60_000, 330_000)];
  assert.equal(mustRewrite(back, false, now, "op", read), false, "returning soon reads all but the short detour");
  assert.equal(mustRewrite([user("x"), by("a", "op", 2 * HOUR, 300_000), by("b", "build", 60_000, 330_000)], false, now, "op", read), true);
  assert.equal(mustRewrite([user("x"), by("a", "op", 60_000, 90_000)], false, now, "build", read), false, "short enough to send again");
  const foreign = host([user("x"), by("a", "build", 60_000, 300_000)], { sortie: false, reader: () => "plan" });
  await foreign.cold.beforeStep("s"); assert.deepEqual(foreign.compacted, [], "two other agents are not ours");
});

test("other agents and hosts without a public compaction keep the whole conversation", async () => {
  const history = [user("do it"), { ...assistant("a", Date.now() - 2 * HOUR, 300_000), agent: "build" }];
  const build = host(history, { sortie: false, reader: () => "build" }); await build.cold.beforeStep("s");
  assert.deepEqual(build.compacted, []); assert.equal(await build.cold.retried("s"), undefined);
  const old = new ColdResume({ history: async () => history, current: async () => ({ reader: "op", sortie: true }), reader: () => "op", sortie: () => true, prefix: "old" });
  await old.beforeStep("s"); assert.equal(await old.retried("s"), undefined);
});

test("a request repeated after a usage limit is itself shortened and keeps the newest results in full", async () => {
  const result = "line\n".repeat(1_000);
  const { cold, compacted } = host([user("do it"), assistant("old", 1, 300_000, [{ type: "tool", name: "read", state: { status: "completed", input: {}, content: [{ type: "text", text: "x".repeat(50_000) }] } }]),
    assistant("a", Date.now() - 2 * HOUR, 300_000, [{ type: "tool", name: "shell", state: { status: "completed", input: { command: "npm test" }, content: [{ type: "text", text: result }] } }])]);
  const text = (await cold.retried("s"))!;
  assert.ok(text.includes(result), "the model has not seen the newest result yet");
  assert.ok(estimateTokens(text) < 40_000); assert.match(text, /characters left out/u);
  assert.deepEqual(compacted, ["s"], "the saved conversation is shortened at the next step");
});

test("the host's subagent description tells whether every idle turn is reported", () => {
  assert.equal(reportsEveryIdle({ subagent: { description: "you receive a message each time the child goes idle, including after later work." } }), true);
  assert.equal(reportsEveryIdle({ subagent: { description: "you receive a message when the child finishes." } }), false);
  assert.equal(reportsEveryIdle({ read: { description: "read" } }), undefined);
});

test("a Coordinator's turn stays open until its child reports, stops or the turn is interrupted", async () => {
  const event = { sessionID: "co", background: [{ kind: "subagent", sessionID: "co", childSessionID: "worker" }, { kind: "subagent", sessionID: "other", childSessionID: "stranger" }] };
  const run = async (steps: Array<{ inbox?: unknown[]; active: Record<string, unknown> }>, closed = () => false) => {
    let polls = 0; const at = () => steps[Math.min(polls, steps.length - 1)]!;
    await waitForChildren(event, { closed, inbox: async () => at().inbox ?? [], active: async () => { const { active } = at(); polls++; return { data: active }; } }, 1);
    return polls;
  };
  const working = { active: { co: {}, worker: {} } };
  assert.equal(await run([working, working, working, { active: { co: {} }, inbox: [{ id: "report" }] }]), 3, "the report ends the wait");
  assert.equal(await run([working, { active: { worker: {} } }]), 2, "an interrupted turn is not held");
  assert.equal(await run([working, { active: { co: {}, stranger: {} } }]), 6, "a child that stopped without a report is not waited for forever");
  let shut = false; setTimeout(() => { shut = true; }, 20);
  await run([working], () => shut);
  await waitForChildren({ sessionID: "co", background: [] }, { closed: () => false, inbox: async () => assert.fail(), active: async () => assert.fail() }, 1);
});
