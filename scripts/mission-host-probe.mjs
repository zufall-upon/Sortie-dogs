// Runs whole Missions on the real OpenCode V2 host with a scripted local model: no credentials, no model cost.
// usage: node scripts/mission-host-probe.mjs <sortie-dogs.tgz> <output-directory> [delegate|relaunch|restart|limit|cold|scout|sequence|switch|aside|later] [codemode]
// delegate: a Worker receives a note while it runs, uses ordinary shell forms and a multiline check.
// relaunch: our own hook refuses an operation once; the Coordinator then runs it, is checked by review_mission
//           itself, and an unusable Reviewer choice still leads to an independent Review.
// restart:  delegate, but the host is killed while the Worker's shell runs and then started again.
// limit:    delegate, but the Worker's provider refuses it once with a spent quota that resets in a few seconds.
// cold:     limit, but the Worker's conversation is long and the wait outlasts the provider's cache; afterwards the user
//           returns to a long Operator conversation. Both continue from a checkpoint. The hour is 20 seconds here.
// scout:    delegate, after the Operator asked a Scout that needs more than eight reads to answer.
// sequence: two parts with the same final check, planned one after the other, each in a fresh Worker.
// switch:   the user answers two messages with Build, once while the Worker runs and once to add work through the
//           existing Coordinator, then returns to the Operator, which accepts the same Mission. Build then takes over
//           the long Operator conversation, whose cache only the Operator can read, from a checkpoint.
// aside:    the user asks for separate work while the first Mission waits for acceptance. The second is completed first;
//           the first is then continued by its own Coordinator, checked again and accepted.
// later:    the Coordinator ends its turn because the rest has to wait. The user returns after the cache expired, so the
//           Operator continues from a checkpoint that no longer shows the launch, and sends the same Coordinator on.
// codemode: the host's `full_codemode` flag, on by default in OpenCode Dev, where models reach read and shell
//           only through scripts sent to `execute`.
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
const EXPECTED_REFUSALS = { delegate: [], relaunch: ['shell'], restart: ['shell'], limit: [], cold: [], scout: [], sequence: [], switch: [], aside: [], later: [] };
const SCOUT_READS = 12, LATER = 'Is anything left to do?', COLD_AFTER = 20;
const ASIDE = 'A question for Build only.', FOLLOW = 'Please also record the follow-up.', BACK = 'Operator, please accept it.';
const CONTINUE = 'The time has come, please do the rest.', HELD = 'Waiting until later.';
const SEPARATE = 'Separately, please write the second file now.', RETURN = 'Go back to the first request and finish it.';

/** Each role answers from what it has already done in this conversation, like a very predictable model. */
export function script(role, messages, scenario = 'delegate', project = '') {
  const relaunch = scenario === 'relaunch', execution = { commands: [REMOVE], directory: project };
  const calls = messages.flatMap(message => message.tool_calls ?? []).map(call => {
    const args = json(call.function.arguments) ?? {}, inner = call.function.name === 'execute' && /^return await tools\.(\w+)\((.*)\)$/su.exec(args.code);
    return inner ? { id: call.id, name: inner[1], args: JSON.parse(inner[2]) } : { id: call.id, name: call.function.name, args };
  });
  const result = id => text(messages.find(message => message.role === 'tool' && message.tool_call_id === id)?.content);
  const last = name => calls.filter(call => call.name === name).at(-1), did = name => calls.some(call => call.name === name);
  const seen = value => messages.some(message => text(message.content).includes(value));
  const tasks = calls.filter(call => call.name === 'subagent');
  const child = tasks[0] && /ses_\w+/u.exec(result(tasks[0].id))?.[0];
  const send = task => ({ name: 'subagent', args: { agent: task.subagent_type, description: task.description, prompt: task.prompt,
    model: `mock/${/coordinator|worker|reviewer/u.exec(task.subagent_type)[0]}` } });
  const ended = () => messages.filter(message => text(message.content).includes('state="completed"')).length;
  if (role === 'build') {
    if (seen(LATER)) return 'Nothing is left.';
    if (!seen(FOLLOW)) return 'Build answered.';
    return tasks.some(task => task.args.prompt === FOLLOW) ? 'Build passed it on.'
      : { name: 'subagent', args: { agent: 'dogs-coordinator', description: 'Follow-up', prompt: FOLLOW, sessionID: child } };
  }
  if (role === 'operator' && scenario === 'aside') {
    const named = name => calls.filter(call => call.name === name), starts = named('sortie_v010_start_mission'), completes = named('sortie_v010_complete_mission');
    const start = args => ({ name: 'sortie_v010_start_mission', args });
    const next = () => { const { task } = json(result(starts.at(-1).id)), call = send(task); if (task.sessionID ?? task.task_id) call.args.sessionID = task.sessionID ?? task.task_id; return call; };
    if (!starts.length) return start({ requirements: ['Write the requested fact into out/result.txt'], preferred_executor: 'coordinator' });
    if (tasks.length < starts.length) return next();
    if (starts.length === 1) return !seen(SEPARATE) ? 'Waiting for the user.' : start({ intent: 'new', requirements: ['Write out/second.txt'], preferred_executor: 'worker',
      unit: { title: 'Write second', objective: 'Write second', read: ['check.mjs'], write: ['out/second.txt'], validation: ['node check.mjs\nnode check.mjs --twice'] } });
    if (ended() < starts.length) return 'Waiting for the team.';
    if (!did('sortie_v010_review_mission')) return { name: 'sortie_v010_review_mission', args: { risk_tags: [] } };
    if (completes.length < starts.length - 1) return { name: 'sortie_v010_complete_mission', args: {} };
    if (starts.length === 2) return !seen(RETURN) ? 'The second file is done.' : start({ mission_id: json(result(completes[0].id)).set_aside_missions[0].mission_id });
    return 'Finished.';
  }
  if (role === 'operator' && scenario === 'later' && seen(CONTINUE)) {
    if (!did('sortie_v010_operator_status')) return { name: 'sortie_v010_operator_status', args: {} };
    if (!tasks.length) return { name: 'subagent', args: { agent: 'dogs-coordinator', description: 'Do the rest', prompt: CONTINUE, model: 'mock/coordinator',
      sessionID: /coordinator_session_id\W+(ses_\w+)/u.exec(result(last('sortie_v010_operator_status').id))?.[1] } };
    if (result(tasks[0].id).includes('Not delivered')) return 'The Coordinator could not be reached.';
    if (!messages.slice(messages.findLastIndex(message => message.tool_calls?.some(call => call.id === tasks[0].id))).some(message => text(message.content).includes('state="completed"'))) return 'Waiting for the Coordinator.';
    if (!did('sortie_v010_complete_mission')) return { name: 'sortie_v010_complete_mission', args: {} };
    return 'Finished.';
  }
  if (role === 'operator') {
    if (seen(LATER)) return 'Nothing is left.';
    if (!did('sortie_v010_start_mission')) return { name: 'sortie_v010_start_mission', args: { requirements: ['Write the requested fact into out/result.txt'], preferred_executor: 'coordinator',
      ...(relaunch ? { kind: 'operation', execution } : {}) } };
    const scouted = scenario !== 'scout' || tasks.some(task => task.args.agent === 'dog-scout-v010');
    if (!scouted) return { name: 'subagent', args: { agent: 'dog-scout-v010', description: 'Find the check', model: 'mock/scout',
      prompt: `missing_evidence_code: validation\nproject_root: ${project}\nWhich file checks the result?` } };
    if (scenario === 'scout' && tasks.length === 1 && !seen('SCOUT_ANSWER')) return 'Waiting for the Scout.';
    const own = tasks.filter(task => task.args.agent !== 'dog-scout-v010');
    if (!own.length) return send(json(result(last('sortie_v010_start_mission').id)).task);
    if (ended() < (scenario === 'scout' && seen('state="completed"') && messages.some(message => text(message.content).includes('SCOUT_ANSWER') && text(message.content).includes('state="completed"')) ? 2 : 1)) return 'Waiting for the Coordinator.';
    if (scenario === 'switch' && !seen(BACK)) return 'Waiting for the user.';
    if (scenario === 'later') return HELD;
    if (!did('sortie_v010_complete_mission')) return { name: 'sortie_v010_complete_mission', args: {} };
    return 'Finished.';
  }
  if (role === 'scout') return calls.length < SCOUT_READS ? { name: calls.length % 2 ? 'grep' : 'read', args: calls.length % 2 ? { pattern: 'result', path: project } : { path: `${project}/check.mjs` } }
    : 'SCOUT_ANSWER {"missing_evidence_code":"validation","facts":["check.mjs checks the result"],"evidence_paths":["check.mjs:2"],"risks":[]}';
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
  if (role === 'coordinator' && ['sequence', 'aside'].includes(scenario)) {
    const plans = calls.filter(call => call.name === 'sortie_v010_plan_units');
    const part = name => ({ name: 'sortie_v010_plan_units', args: { executor: 'worker', reason: name, units: [{ title: `Write ${name}`, objective: `Write ${name}`,
      read: ['check.mjs'], write: [`out/${name}.txt`], validation: ['node check.mjs\nnode check.mjs --twice'] }] } });
    const count = name => calls.filter(call => call.name === name).length, rounds = seen(RETURN) ? 2 : 1;
    if (!plans.length || scenario === 'aside' && plans.length < rounds) return part('result');
    if (tasks.length < plans.length) return send(json(result(plans.at(-1).id)).task);
    if (ended() < plans.length) return 'Waiting for the Worker.';
    if (plans.length === 1 && scenario === 'sequence') return part('second');
    if (count('sortie_v010_review_mission') < rounds) return { name: 'sortie_v010_review_mission', args: { risk_tags: [] } };
    if (count('sortie_v010_submit_mission') < rounds) return { name: 'sortie_v010_submit_mission', args: { status: 'ready', summary: 'Both parts were written and checked.' } };
    return 'Candidate submitted.';
  }
  if (role === 'coordinator') {
    if (!did('sortie_v010_plan_units')) return { name: 'sortie_v010_plan_units', args: { executor: 'worker', units: [{ title: 'Write the fact', objective: 'Write the fact',
      read: ['check.mjs'], write: ['out/result.txt'], validation: ['node check.mjs\nnode check.mjs --twice'] }] } };
    if (!tasks.length) return send(json(result(last('sortie_v010_plan_units').id)).task);
    if (tasks.length === 1) return { name: 'subagent', args: { agent: 'dog-worker-v010', description: 'Extra fact', prompt: `The fact is ${NOTE}`, sessionID: child } };
    if (!seen('state="completed"')) return 'Waiting for the Worker.';
    if (scenario === 'switch' && !seen(FOLLOW)) return 'Waiting for the follow-up.';
    if (!did('sortie_v010_review_mission')) return { name: 'sortie_v010_review_mission', args: { risk_tags: [] } };
    if (scenario === 'later' && !did('sortie_v010_submit_mission')) return { name: 'sortie_v010_submit_mission', args: { status: 'blocked', summary: 'Written and checked. The rest has to wait.' } };
    if (scenario === 'later' && !seen(CONTINUE)) return HELD;
    if (calls.filter(call => call.name === 'sortie_v010_submit_mission').length < (scenario === 'later' ? 2 : 1)) return { name: 'sortie_v010_submit_mission', args: { status: 'ready', summary: 'The fact was written and checked.' } };
    return 'Candidate submitted.';
  }
  const prompt = messages.filter(message => message.role === 'user').map(message => text(message.content)).join('\n');
  const line = key => new RegExp(`^${key}: (.+)$`, 'mu').exec(prompt)?.[1];
  const shells = calls.filter(call => call.name === 'shell');
  if (!did('read')) return { name: 'read', args: { path: line('handoff_path') } };
  if (relaunch) return shells.length ? 'PROCESS_DEFECT: the removal was refused before it started.' : { name: 'shell', args: { command: REMOVE, workdir: project } };
  // Ordinary shell forms that used to be refused: a variable destination outside the scope and heredoc comparisons.
  if (!shells.length) return { name: 'shell', args: { command: 'set -eu\nscratch="$PWD/scratch-$$"\nmkdir -p "$scratch" out\nnode - <<\'JS\'\nif (3 > 2) console.log("compared");\nJS\nsleep 6' } };
  if (['sequence', 'aside'].includes(scenario) && shells.length === 1) {
    const name = seen('Write second') ? 'second' : 'result';
    return { name: 'shell', args: { command: `printf '%s\\n' '${NOTE}' > out/${name}.txt` } };
  }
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
    if (['limit', 'cold'].includes(scenario) && role === 'worker' && requests.filter(item => item.role === 'worker').length === 2 && !requests.limited) {
      requests.limited = Date.now();
      response.writeHead(429, { 'content-type': 'application/json', 'retry-after': '40' });
      response.end(JSON.stringify({ error: { message: 'Usage limit reached for this plan.', type: 'insufficient_quota', code: 'insufficient_quota' } }));
      return;
    }
    let answer = 'Title';
    if (input.tools?.length) { try { answer = script(role, input.messages, scenario, project); } catch (error) { answer = `SCRIPT_ERROR ${error.message}`; } }
    // Registered schemas ask for every key; like real models, omit an optional one with an empty string.
    const required = answer.name && input.tools.find(tool => tool.function?.name === answer.name)?.function.parameters?.required;
    if (required && answer.name?.startsWith('sortie_')) answer.args = { ...Object.fromEntries(required.map(key => [key, ''])), ...answer.args };
    // The script asks for direct tools; with full Code Mode the host offers the same ones only inside `execute`.
    if (answer.name && !input.tools.some(tool => tool.function?.name === answer.name) && input.tools.some(tool => tool.function?.name === 'execute')) {
      answer = { name: 'execute', args: { code: `return await tools.${answer.name}(${JSON.stringify(answer.args)})` } };
    }
    requests.push({ role, at: Date.now(), size: body.length, checkpoint: body.includes('no model wrote it'), launch: body.includes('SORTIE_MISSION_REF'), later: body.includes(LATER), tools: input.tools?.map(tool => tool.function?.name), messages: input.messages?.length, answer });
    const delta = typeof answer === 'string' ? { role: 'assistant', content: answer }
      : { role: 'assistant', tool_calls: [{ index: 0, id: `call_${requests.length}`, type: 'function', function: { name: answer.name, arguments: JSON.stringify(answer.args) } }] };
    const event = value => response.write(`data: ${typeof value === 'string' ? value : JSON.stringify({ id: `r${requests.length}`, object: 'chat.completion.chunk', created: 1, model: role, ...value })}\n\n`);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    event({ choices: [{ index: 0, delta, finish_reason: null }] });
    const size = scenario === 'cold' && role === 'worker' || ['cold', 'switch'].includes(scenario) && answer === 'Finished.' || role === 'operator' && answer === HELD ? 150_000 : 10;
    event({ choices: [{ index: 0, delta: {}, finish_reason: typeof answer === 'string' ? 'stop' : 'tool_calls' }], usage: { prompt_tokens: size, completion_tokens: 5, total_tokens: size + 5 } });
    event('[DONE]'); response.end();
  });
  return new Promise(ready => server.listen(0, '127.0.0.1', () => ready({ server, requests, url: `http://127.0.0.1:${server.address().port}/v1` })));
}

export async function probe(tgz, directory, scenario = 'delegate', codemode = false) {
  const fixture = await installedFixture(resolve(tgz), resolve(directory), 'v017', { nested: false });
  const { project } = fixture, env = { ...fixture.env, OPENCODE_FLAGS: codemode ? 'full_codemode' : '-full_codemode' }, model = await startModel(scenario, fixture.project);
  const models = Object.fromEntries(['operator', 'coordinator', 'worker', 'reviewer', 'scout', 'build'].map(id => [id, { modelID: id, name: id,
    capabilities: { tools: true, input: ['text'], output: ['text'] }, limit: { context: ['cold', 'later'].includes(scenario) ? 1_000_000 : 200_000, output: 4096 } }]));
  await writeFile(env.OPENCODE_CONFIG, JSON.stringify({ providers: { mock: { name: 'Scripted', package: '@opencode/ai/providers/openai-compatible',
    settings: { baseURL: model.url, apiKey: 'none' }, models } }, permission: 'allow' }, null, 2));
  await writeFile(join(project, 'check.mjs'), `import { readFileSync } from 'node:fs';\nif (readFileSync('out/result.txt', 'utf8') !== '${NOTE}\\n') process.exit(1);\nconsole.log('PASS', process.argv.slice(2).join(' '));\n`);
  await mkdir(join(project, 'fixture-output')); await writeFile(join(project, 'fixture-output/old.txt'), 'old\n');
  await command('git', ['init', '--quiet'], project, env);
  if (['cold', 'later'].includes(scenario)) {
    const file = join(fixture.installed, 'dist/plugin/cold-resume.js'), source = await readFile(file, 'utf8');
    assert.ok(source.includes('60 * 60_000')); await writeFile(file, source.replace('60 * 60_000', `${COLD_AFTER} * 1_000`));
  }
  let server = await startV2ReleaseServer(project, env, {});
  let stdout = '', stderr = '';
  const run = (prompt, extra = [], agent = ['dog-operator', 'mock/operator']) => new Promise(done => {
    const launch = nativeCLI('opencode', ['run', '--server', server.url, '--format', 'json', '--agent', agent[0], '--model', agent[1], '--auto', ...extra]);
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
    const until = async condition => { for (const end = Date.now() + 60_000; !await condition() && Date.now() < end;) await new Promise(wait => setTimeout(wait, 100)); };
    const working = () => model.requests.some(item => item.role === 'worker' && item.answer?.args?.command?.includes('sleep 6'));
    if (scenario === 'restart') {
      await until(working);
      await new Promise(wait => setTimeout(wait, 2_000));
      process.kill(-server.pid, 'SIGKILL'); await server.closed;
      server = await startV2ReleaseServer(project, env, {});
    }
    const code = await prompted;
    const root = () => read('select id from session_v2 where parent_id is null order by time_created desc limit 1')[0]?.id;
    const state = async area => JSON.parse(await readFile(join(project, fixture.runtime.stateDirectory, area, `${createHash('sha256').update(root()).digest('hex')}.json`), 'utf8'));
    if (scenario === 'switch') {
      const build = ['build', 'mock/build'], said = (role, answer) => model.requests.some(item => item.role === role && item.answer === answer);
      await until(working); await run(ASIDE, ['--session', root()], build);
      await until(() => said('coordinator', 'Waiting for the follow-up.')); await new Promise(wait => setTimeout(wait, 2_000));
      await run(FOLLOW, ['--session', root()], build);
      await until(async () => (await state('missions')).phase === 'submitted'); await new Promise(wait => setTimeout(wait, 2_000));
      await run(BACK, ['--session', root()]);
    }
    let first, second;
    if (scenario === 'aside') {
      const settled = async phase => { let value; await until(async () => (value = await state('missions').catch(() => undefined))?.phase === phase); await new Promise(wait => setTimeout(wait, 2_000)); return value?.id; };
      first = await settled('submitted'); await run(SEPARATE, ['--session', root()]);
      second = await settled('completed'); await run(RETURN, ['--session', root()]);
    }
    if (scenario === 'later') {
      await until(() => model.requests.some(item => item.role === 'operator' && item.answer === HELD));
      await new Promise(wait => setTimeout(wait, (COLD_AFTER + 3) * 1_000));
      await run(CONTINUE, ['--session', root()]);
    }
    const deadline = Date.now() + (['limit', 'cold'].includes(scenario) ? 180_000 : 90_000);
    let mission;
    while (Date.now() < deadline) {
      mission = await state('missions').catch(() => undefined);
      if (mission?.phase === 'completed' && (!first || mission.id === first)) break;
      await new Promise(wait => setTimeout(wait, 500));
    }
    if (scenario === 'switch') {
      await until(() => model.requests.some(item => item.answer === 'Finished.')); await new Promise(wait => setTimeout(wait, 2_000));
      await run(LATER, ['--session', root()], ['build', 'mock/build']);
    }
    if (scenario === 'cold') {
      const answered = () => model.requests.some(item => item.role === 'operator' && item.answer === 'Finished.');
      while (!answered() && Date.now() < deadline) await new Promise(wait => setTimeout(wait, 500));
      await new Promise(wait => setTimeout(wait, (COLD_AFTER + 3) * 1_000));
      await run(LATER, ['--session', root()]);
    }
    // Newer hosts keep message content in its own table.
    const parts = read("select name from sqlite_master where name = 'session_part'").length
      ? read("select session_id, data from session_part where type = 'tool' order by time_created, ordinal").map(row => ({ session: row.session_id, ...JSON.parse(row.data) }))
      : read("select session_id, data from session_message where type = 'assistant' order by time_created").flatMap(row => (JSON.parse(row.data).content ?? [])
        .filter(part => part.type === 'tool').map(part => ({ session: row.session_id, ...part })));
    const tools = parts.map(part => ({ session: part.session, name: part.name, status: part.state?.status,
      error: part.state?.error?.message, output: text(part.state?.content).slice(0, 700) }));
    const notes = read("select session_id, data from session_message where type = 'synthetic'").map(row => ({ session: row.session_id, ...JSON.parse(row.data) }));
    const result = { scenario, codemode, missions: [first, second, mission?.id], host: fixture.cliVersion, package: fixture.pkg.version, code, phase: mission?.phase, attempts: mission?.attempts?.map(item => [item.kind, item.status]),
      review: mission?.review && [mission.review.mode, mission.review.verdict], removed: await access(join(project, 'fixture-output')).then(() => false, () => true),
      file: await readFile(join(project, 'out/result.txt'), 'utf8').catch(() => null), second: await readFile(join(project, 'out/second.txt'), 'utf8').catch(() => null), tools, notes: notes.map(item => ({ session: item.session, source: item.metadata?.source, interim: /^<[^>]* state="running"/u.test(text(item.text)) })),
      limited_at: model.requests.limited, requests: model.requests, stderr: stderr.slice(-2000), project };
    await writeFile(join(fixture.run, 'result.json'), JSON.stringify(result, null, 2));
    return result;
  } finally { await server.stop(); model.server.close(); }
}

if (process.argv[1] && import.meta.url === new URL(`file://${resolve(process.argv[1])}`).href) {
  const result = await probe(process.argv[2], process.argv[3], process.argv[4], process.argv[5] === 'codemode');
  console.log(JSON.stringify({ ...result, requests: result.requests.length, tools: result.tools.map(item => `${item.name}:${item.status}${item.error ? ` ${item.error}` : ''}`) }, null, 2));
  assert.equal(result.phase, 'completed', 'the Mission did not finish');
  assert.equal(result.file, `${NOTE}\n`, 'the fact was not written');
  assert.equal(result.removed, result.scenario === 'relaunch', 'only the relaunch scenario removes the directory');
  assert.ok(!result.notes.some(item => item.interim), 'a parent was woken while its child still had work');
  if (result.scenario === 'cold') {
    const worker = result.requests.filter(item => item.role === 'worker' && item.at > result.limited_at);
    assert.ok(worker[0]?.checkpoint, 'the first request after the wait carried the whole conversation');
    const later = result.requests.filter(item => item.role === 'operator' && item.later);
    assert.ok(later.length === 1 && later[0].checkpoint, 'the returning user paid for the whole conversation');
    assert.ok(!result.requests.some(item => typeof item.answer === 'string' && /^(?:Title|SCRIPT_ERROR)/u.test(item.answer) && item.messages > 3), 'a model was asked to summarize');
  }
  if (['limit', 'cold'].includes(result.scenario)) assert.ok(result.requests.some(item => item.role === 'worker' && item.at > result.limited_at + 40_000), 'the Worker did not resume after the reset');
  if (result.scenario === 'switch') {
    assert.ok(result.requests.some(item => item.answer === 'Build passed it on.'), 'Build could not reach the Coordinator');
    const later = result.requests.filter(item => item.role === 'build' && item.later);
    assert.ok(later.length === 1 && later[0].checkpoint, 'the agent that took over paid for the whole conversation');
  }
  if (result.scenario === 'later') {
    const status = result.requests.find(item => item.role === 'operator' && item.answer?.name === 'sortie_v010_operator_status' || item.role === 'operator' && String(item.answer?.args?.code).includes('operator_status'));
    assert.ok(status?.checkpoint, 'the Operator did not continue from a checkpoint');
    assert.ok(!result.requests.some(item => item.answer === 'The Coordinator could not be reached.'), 'a Coordinator that ended was still treated as working');
  }
  if (result.scenario === 'aside') {
    const [first, second, last] = result.missions;
    assert.ok(first && second && first !== second && last === first, 'the separate work replaced the first Mission');
    assert.equal(result.second, `${NOTE}\n`, 'the separate work was not done');
  }
  if (result.scenario === 'sequence') {
    assert.equal(result.second, `${NOTE}\n`, 'the second part was not written');
    assert.equal(new Set(result.tools.filter(item => /PASS --twice/u.test(item.output)).map(item => item.session)).size, 2, 'both parts ran in one context');
  }
  if (result.scenario === 'scout') {
    const asked = result.requests.filter(item => item.role === 'scout');
    assert.ok(asked.length > SCOUT_READS && String(asked.at(-1).answer).startsWith('SCOUT_ANSWER'), 'the Scout was stopped before it answered');
    assert.ok(['glob', 'grep', 'read'].every(name => asked[0].tools.includes(name)) && !asked[0].tools.includes('execute'), 'the Scout did not get its own search tools');
  }
  // A script reports a refused call in its own completed result.
  const refused = result.tools.filter(item => item.status === 'error' || item.name === 'execute' && /^Error: Write denied/u.test(item.output)).map(item => item.name === 'execute' ? 'shell' : item.name);
  // A script cut off by the restart is resumed or reported by the host, not refused.
  assert.deepEqual(refused, result.scenario === 'restart' && result.tools.some(item => item.name === 'execute') ? [] : EXPECTED_REFUSALS[result.scenario], 'an unexpected tool call was refused or failed');
}
