// Runs whole Missions on the real OpenCode V2 host with a scripted local model: no credentials, no model cost.
// usage: node scripts/mission-host-probe.mjs <sortie-dogs.tgz> <output-directory> [delegate|relaunch|restart]
// delegate: a Worker receives a note while it runs, uses ordinary shell forms and a multiline check.
// relaunch: our own hook refuses an operation once; the Coordinator then runs it, is checked by review_mission
//           itself, and an unusable Reviewer choice still leads to an independent Review.
// restart:  delegate, but the host is killed while the Worker's shell runs and then started again.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { DatabaseSync } from 'node:sqlite';
import { access, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { command, installedFixture, missionDatabasePath, nativeCLI, spawnPromptCLI, startV2ReleaseServer } from './release-cli.mjs';

const NOTE = 'teammate-fact-7421';
const text = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(part => part.text ?? '').join('\n') : '';
const json = value => { try { return JSON.parse(value.slice(value.indexOf('{'), value.lastIndexOf('}') + 1)); } catch { return undefined; } };

const REMOVE = 'rm -r -- fixture-output';
const EXPECTED_REFUSALS = { delegate: [], relaunch: ['shell'], restart: ['shell'] };

/** Each role answers from what it has already done in this conversation, like a very predictable model. */
export function script(role, messages, scenario = 'delegate', project = '') {
  const relaunch = scenario === 'relaunch', execution = { commands: [REMOVE], directory: project };
  const calls = messages.flatMap(message => message.tool_calls ?? []).map(call => ({ id: call.id, name: call.function.name, args: json(call.function.arguments) ?? {} }));
  const result = id => text(messages.find(message => message.role === 'tool' && message.tool_call_id === id)?.content);
  const last = name => calls.filter(call => call.name === name).at(-1), did = name => calls.some(call => call.name === name);
  const seen = value => messages.some(message => text(message.content).includes(value));
  const tasks = calls.filter(call => call.name === 'subagent');
  const child = tasks[0] && /ses_\w+/u.exec(result(tasks[0].id))?.[0];
  const send = task => ({ name: 'subagent', args: { agent: task.subagent_type, description: task.description, prompt: task.prompt,
    model: `mock/${/coordinator|worker|reviewer/u.exec(task.subagent_type)[0]}` } });
  const ended = () => messages.filter(message => text(message.content).includes('state="completed"')).length;
  if (role === 'operator') {
    if (!did('sortie_v010_start_mission')) return { name: 'sortie_v010_start_mission', args: { requirements: ['Write the requested fact into out/result.txt'], preferred_executor: 'coordinator',
      ...(relaunch ? { kind: 'operation', execution } : {}) } };
    if (!tasks.length) return send(json(result(last('sortie_v010_start_mission').id)).task);
    if (!seen('state="completed"')) return 'Waiting for the Coordinator.';
    if (!did('sortie_v010_complete_mission')) return { name: 'sortie_v010_complete_mission', args: {} };
    return 'Finished.';
  }
  if (role === 'reviewer') return 'PASS\nThe requested directory is gone and the recorded fact matches the check.';
  if (role === 'coordinator' && relaunch) {
    const plans = calls.filter(call => call.name === 'sortie_v010_plan_units'), shells = calls.filter(call => call.name === 'shell');
    const unit = { title: 'Remove once', objective: 'Remove the directory once and record the fact', read: ['check.mjs'], write: ['out/result.txt'], validation: ['node check.mjs'] };
    if (!plans.length) return { name: 'sortie_v010_plan_units', args: { executor: 'worker', units: [unit], execution } };
    if (!tasks.length) return send(json(result(plans[0].id)).task);
    if (!ended()) return 'Waiting for the Worker.';
    if (plans.length === 1) return { name: 'sortie_v010_plan_units', args: { executor: 'self', units: [{ ...unit, write: ['fixture-output/**', 'out/result.txt'] }], execution } };
    if (!shells.length) return { name: 'shell', args: { command: REMOVE, workdir: project } };
    if (shells.length === 1) return { name: 'shell', args: { command: `mkdir -p out && printf '%s\\n' '${NOTE}' > out/result.txt` } };
    if (shells.length === 2) return { name: 'shell', args: { command: 'node check.mjs' } };
    // No finish_direct_unit call, and a Reviewer that this Mission never owned.
    if (!did('sortie_v010_review_mission')) return { name: 'sortie_v010_review_mission', args: { risk_tags: ['public-logic'], mode: 'independent', reviewer_session_id: 'ses_000000000000someoneelse00' } };
    if (tasks.length === 1) { const review = send(json(result(last('sortie_v010_review_mission').id)).task); review.args.sessionID = child; return review; }
    if (ended() < 2) return 'Waiting for the Reviewer.';
    if (!did('sortie_v010_submit_mission')) return { name: 'sortie_v010_submit_mission', args: { status: 'ready', summary: 'The directory was removed once and the fact was recorded.' } };
    return 'Candidate submitted.';
  }
  if (role === 'coordinator') {
    if (!did('sortie_v010_plan_units')) return { name: 'sortie_v010_plan_units', args: { executor: 'worker', units: [{ title: 'Write the fact', objective: 'Write the fact',
      read: ['check.mjs'], write: ['out/result.txt'], validation: ['node check.mjs\nnode check.mjs --twice'] }] } };
    if (!tasks.length) return send(json(result(last('sortie_v010_plan_units').id)).task);
    if (tasks.length === 1) return { name: 'subagent', args: { agent: 'dog-worker-v010', description: 'Extra fact', prompt: `The fact is ${NOTE}`, sessionID: child } };
    if (!seen('state="completed"')) return 'Waiting for the Worker.';
    if (!did('sortie_v010_review_mission')) return { name: 'sortie_v010_review_mission', args: { risk_tags: [] } };
    if (!did('sortie_v010_submit_mission')) return { name: 'sortie_v010_submit_mission', args: { status: 'ready', summary: 'The fact was written and checked.' } };
    return 'Candidate submitted.';
  }
  const prompt = messages.filter(message => message.role === 'user').map(message => text(message.content)).join('\n');
  const line = key => new RegExp(`^${key}: (.+)$`, 'mu').exec(prompt)?.[1];
  const shells = calls.filter(call => call.name === 'shell');
  if (!did('read')) return { name: 'read', args: { path: line('handoff_path') } };
  if (relaunch) return shells.length ? 'PROCESS_DEFECT: the removal was refused before it started.' : { name: 'shell', args: { command: REMOVE, workdir: project } };
  // Ordinary shell forms that used to be refused: a variable destination outside the scope and heredoc comparisons.
  if (!shells.length) return { name: 'shell', args: { command: 'set -eu\nscratch="$PWD/scratch-$$"\nmkdir -p "$scratch" out\nnode - <<\'JS\'\nif (3 > 2) console.log("compared");\nJS\nsleep 6' } };
  const fact = new RegExp(NOTE, 'u').exec(messages.map(message => text(message.content)).join('\n'))?.[0] ?? 'missing';
  if (shells.length === 1) return { name: 'shell', args: { command: `base=out; printf '%s\\n' '${fact}' > "$base/result.txt"` } };
  if (shells.length === 2) return { name: 'shell', args: { command: 'node check.mjs\nnode check.mjs --twice' } };
  return 'DONE - the fact is written and checked.';
}

function startModel(scenario, project) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = ''; for await (const chunk of request) body += chunk;
    const input = body ? JSON.parse(body) : {}, role = String(input.model);
    let answer = 'Title';
    if (input.tools?.length) { try { answer = script(role, input.messages, scenario, project); } catch (error) { answer = `SCRIPT_ERROR ${error.message}`; } }
    // Registered schemas ask for every key; like real models, omit an optional one with an empty string.
    const required = answer.name && input.tools.find(tool => tool.function?.name === answer.name)?.function.parameters?.required;
    if (required && answer.name?.startsWith('sortie_')) answer.args = { ...Object.fromEntries(required.map(key => [key, ''])), ...answer.args };
    requests.push({ role, messages: input.messages?.length, answer });
    const delta = typeof answer === 'string' ? { role: 'assistant', content: answer }
      : { role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: answer.name, arguments: JSON.stringify(answer.args) } }] };
    const event = value => response.write(`data: ${typeof value === 'string' ? value : JSON.stringify({ id: `r${requests.length}`, object: 'chat.completion.chunk', created: 1, model: role, ...value })}\n\n`);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    event({ choices: [{ index: 0, delta, finish_reason: null }] });
    event({ choices: [{ index: 0, delta: {}, finish_reason: typeof answer === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } });
    event('[DONE]'); response.end();
  });
  return new Promise(ready => server.listen(0, '127.0.0.1', () => ready({ server, requests, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

export async function probe(tgz, directory, scenario = 'delegate') {
  const fixture = await installedFixture(resolve(tgz), resolve(directory), 'v017', { nested: false });
  const { project, env } = fixture, model = await startModel(scenario, fixture.project);
  const models = Object.fromEntries(['operator', 'coordinator', 'worker', 'reviewer'].map(id => [id, { modelID: id, name: id,
    capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: 200000, output: 4096 } }]));
  await writeFile(env.OPENCODE_CONFIG, JSON.stringify({ providers: { mock: { name: 'Scripted', package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: model.url, apiKey: 'none' }, models } }, permission: 'allow' }, null, 2));
  await writeFile(join(project, 'check.mjs'), `import { readFileSync } from 'node:fs';\nif (readFileSync('out/result.txt', 'utf8') !== '${NOTE}\\n') process.exit(1);\nconsole.log('PASS', process.argv.slice(2).join(' '));\n`);
  await mkdir(join(project, 'fixture-output')); await writeFile(join(project, 'fixture-output/old.txt'), 'old\n');
  await command('git', ['init', '--quiet'], project, env);
  let server = await startV2ReleaseServer(project, env, {});
  let stdout = '', stderr = '';
  const run = (prompt, extra = []) => new Promise(done => {
    const launch = nativeCLI('opencode', ['run', '--server', server.url, '--format', 'json', '--agent', 'dog-operator', '--model', 'mock/operator', '--auto', ...extra]);
    const child = spawnPromptCLI(launch.executable, launch.args, prompt, { cwd: project, env: { ...server.env, PWD: project } });
    const timer = setTimeout(() => child.kill(), 120_000);
    child.stdout.on('data', data => { stdout += data; }); child.stderr.on('data', data => { stderr += data; });
    child.once('close', code => { clearTimeout(timer); done(code); });
  });
  const database = missionDatabasePath(server.env, project);
  const read = (sql, ...args) => { const db = new DatabaseSync(database, { readOnly: true }); try { return db.prepare(sql).all(...args); } finally { db.close(); } };
  try {
    const prompted = run(scenario === 'relaunch' ? 'Remove fixture-output exactly once, then write the requested fact into out/result.txt.'
      : 'Write the requested fact into out/result.txt. Ask the team for the fact.');
    if (scenario === 'restart') {
      const working = () => model.requests.some(item => item.role === 'worker' && item.answer?.args?.command?.includes('sleep 6'));
      for (const until = Date.now() + 60_000; !working() && Date.now() < until;) await new Promise(wait => setTimeout(wait, 100));
      await new Promise(wait => setTimeout(wait, 2_000));
      process.kill(-server.pid, 'SIGKILL'); await server.closed;
      server = await startV2ReleaseServer(project, env, {});
    }
    const code = await prompted;
    const root = () => read("select id from session_v2 where parent_id is null and agent = 'dog-operator' order by time_created desc limit 1")[0]?.id;
    const state = async area => JSON.parse(await readFile(join(project, fixture.runtime.stateDirectory, area, `${createHash('sha256').update(root()).digest('hex')}.json`), 'utf8'));
    const deadline = Date.now() + 90_000;
    let mission;
    while (Date.now() < deadline) {
      mission = await state('missions').catch(() => undefined);
      if (mission?.phase === 'completed') break;
      await new Promise(wait => setTimeout(wait, 500));
    }
    // Newer hosts keep message content in its own table.
    const parts = read("select name from sqlite_master where name = 'session_part'").length
      ? read("select session_id, data from session_part where type = 'tool' order by time_created, ordinal").map(row => ({ session: row.session_id, ...JSON.parse(row.data) }))
      : read("select session_id, data from session_message where type = 'assistant' order by time_created").flatMap(row => (JSON.parse(row.data).content ?? [])
        .filter(part => part.type === 'tool').map(part => ({ session: row.session_id, ...part })));
    const tools = parts.map(part => ({ session: part.session, name: part.name, status: part.state?.status,
      error: part.state?.error?.message, output: text(part.state?.content).slice(0, 700) }));
    const notes = read("select session_id, data from session_message where type = 'synthetic'").map(row => ({ session: row.session_id, ...JSON.parse(row.data) }));
    const result = { scenario, host: fixture.cliVersion, package: fixture.pkg.version, code, phase: mission?.phase, attempts: mission?.attempts?.map(item => [item.kind, item.status]),
      review: mission?.review && [mission.review.mode, mission.review.verdict], removed: await access(join(project, 'fixture-output')).then(() => false, () => true),
      file: await readFile(join(project, 'out/result.txt'), 'utf8').catch(() => null), tools, notes: notes.map(item => ({ session: item.session, source: item.metadata?.source, state: item.metadata?.state })),
      requests: model.requests, stderr: stderr.slice(-2000), project };
    await writeFile(join(fixture.run, 'result.json'), JSON.stringify(result, null, 2));
    return result;
  } finally { await server.stop(); model.server.close(); }
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  const result = await probe(process.argv[2], process.argv[3], process.argv[4]);
  console.log(JSON.stringify({ ...result, requests: result.requests.length, tools: result.tools.map(item => `${item.name}:${item.status}${item.error ? ` ${item.error}` : ''}`) }, null, 2));
  assert.equal(result.phase, 'completed', 'the Mission did not finish');
  assert.equal(result.file, `${NOTE}\n`, 'the fact was not written');
  assert.equal(result.removed, result.scenario === 'relaunch', 'only the relaunch scenario removes the directory');
  assert.deepEqual(result.tools.filter(item => item.status === 'error').map(item => item.name), EXPECTED_REFUSALS[result.scenario], 'an unexpected tool call was refused or failed');
}
