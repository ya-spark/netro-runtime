import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DataFolder,
  type NetroRuntime,
  type PluginPackage,
  readPackages,
} from '@netro-runtime/core';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { startRuntime, stopRuntime, testFolder } from './testing/start.js';

let folder: DataFolder;
let runtime: NetroRuntime | undefined;

beforeEach(async () => {
  folder = testFolder(await mkdtemp(join(tmpdir(), 'netrobot-')));
});
afterEach(async () => {
  await stopRuntime(runtime);
  runtime = undefined;
  await rm(folder.root, { recursive: true, maxRetries: 5 });
});

async function packages(path: string): Promise<PluginPackage[]> {
  const root = fileURLToPath(new URL(path, import.meta.url));
  const found = await readPackages(root, { bundled: true, version: '0.5.0' });
  return found.filter((item): item is PluginPackage => 'manifest' in item);
}

/** The test plugins, with the real agent framework. */
async function start(oneAtATime = false) {
  const items = [
    ...(await packages('../test-plugins/good/')).filter((i) => i.manifest.type !== 'framework'),
    ...(await packages('../../../plugins/')).filter((i) => i.manifest.type === 'framework'),
  ];
  await stopRuntime(runtime);
  runtime = await startRuntime({ folder, packages: items, product: { oneAtATime } });
  return runtime;
}

async function setup(oneAtATime = false) {
  const bot = await start(oneAtATime);
  const person = () => runtime!.scopes.make({ workspaceId: 'home', userId: 'owner' });
  const gateway = await (
    await bot.plugins.use('gateways')
  ).save(person(), { name: 'Everyday', tools: [{ pluginId: 'example-tools' }] });
  const agent = await (
    await bot.plugins.use('agents')
  ).create(person(), {
    name: 'Helper',
    role: 'Assistant',
    instructions: 'Help.',
    model: { pluginId: 'example-models', model: 'echo' },
    gatewayIds: [gateway.id],
    skillIds: [],
  });
  const echo = `${gateway.id}.example-tools.echo`;
  const becomes = (jobId: string, status: string) =>
    vi.waitFor(async () => expect(await runtime!.jobs.status(person(), jobId)).toBe(status), 5000);
  const replies = async (chatId: string) =>
    (await runtime!.chats.messages(person(), chatId)).items
      .filter(({ from }) => from === 'agent')
      .map(({ text }) => text);
  return { person, agentId: agent.id, echo, becomes, replies };
}

test('an approval and the chat both carry on after a restart', async () => {
  const { person, agentId, echo, becomes, replies } = await setup();
  const job = await runtime!.jobs.send(person(), { agentId, text: `use ${echo}` });
  await becomes(job.id, 'waiting');

  await start();
  const [waiting] = await runtime!.gate.waiting(person());
  await runtime!.gate.answer(person(), waiting!.approvalId, 'allow');
  await becomes(job.id, 'done');
  expect(await replies(job.chatId)).toEqual([`You said: use ${echo}`]);

  await start();
  const next = await runtime!.jobs.send(person(), { agentId, chatId: job.chatId, text: 'again' });
  await becomes(next.id, 'done');
  expect(await replies(job.chatId)).toEqual([`You said: use ${echo}`, 'You said: again']);
}, 20_000);

test('two messages sent quickly to one chat are answered in order', async () => {
  const { person, agentId, becomes, replies } = await setup();
  const first = await runtime!.jobs.send(person(), { agentId, text: 'slowly one two three' });
  const second = await runtime!.jobs.send(person(), {
    agentId,
    chatId: first.chatId,
    text: 'four',
    from: { type: 'channel', id: 'somewhere' },
  });
  await becomes(second.id, 'done');
  expect(await replies(first.chatId)).toEqual(['You said: slowly one two three', 'You said: four']);
});

test('a job cut off by stopping is finished at the next start', async () => {
  const { person, agentId, becomes, replies } = await setup();
  const text = `slowly ${'word '.repeat(60)}`;
  const job = await runtime!.jobs.send(person(), { agentId, text });
  await becomes(job.id, 'running');
  await start();
  await becomes(job.id, 'done');
  expect(await replies(job.chatId)).toEqual([`You said: ${text}`]);
}, 20_000);

test('Pause everything holds a running job and refuses new ones, until Resume', async () => {
  const { person, agentId, becomes, replies } = await setup();
  const text = `slowly ${'word '.repeat(60)}`;
  const job = await runtime!.jobs.send(person(), { agentId, text });
  await becomes(job.id, 'running');
  await runtime!.pauseEverything(person(), true);
  await becomes(job.id, 'paused');
  await expect(runtime!.jobs.send(person(), { agentId, text: 'more' })).rejects.toThrow('paused');
  await expect(runtime!.jobs.resume(person(), job.id)).rejects.toThrow('paused');

  await start();
  expect(await runtime!.jobs.status(person(), job.id)).toBe('paused');
  await runtime!.pauseEverything(person(), false);
  await becomes(job.id, 'done');
  expect(await replies(job.chatId)).toHaveLength(1);
}, 20_000);

test('a chat carries on after changing from LangGraph to Strands and back', async () => {
  const { person, agentId, echo, becomes, replies } = await setup();
  const first = await runtime!.jobs.send(person(), { agentId, text: 'hello' });
  await becomes(first.id, 'done');
  const waiting = await runtime!.jobs.send(person(), {
    agentId,
    chatId: first.chatId,
    text: `use ${echo}`,
  });
  await becomes(waiting.id, 'waiting');

  const { others } = await runtime!.library.shelf(person());
  expect(others).toContainEqual({ id: 'strands', name: 'Strands', type: 'framework' });
  const change = await runtime!.library.plan(person(), 'strands');
  expect(change).toMatchObject({ replaces: 'LangGraph', jobs: [`use ${echo}`] });
  await expect(runtime!.library.use(person(), 'strands')).rejects.toThrow('not finished');
  await runtime!.library.use(person(), 'strands', { stopJobs: true });

  const next = await runtime!.jobs.send(person(), { agentId, chatId: first.chatId, text: 'on' });
  await becomes(next.id, 'done');
  await runtime!.library.goBack(person(), 'framework');
  const last = await runtime!.jobs.send(person(), { agentId, chatId: first.chatId, text: 'back' });
  await becomes(last.id, 'done');
  expect(await replies(first.chatId)).toEqual([
    'You said: hello',
    'You said: on',
    'You said: back',
  ]);
}, 20_000);

const slowly = `slowly ${'word '.repeat(60)}`;

test('an agent takes one task at a time, in order, and the list survives a restart', async () => {
  const { person, agentId, becomes, replies } = await setup(true);
  const send = (text: string) => runtime!.jobs.send(person(), { agentId, text });
  const texts = async () =>
    (await runtime!.jobs.list(person(), agentId)).map(({ text, status }) => [text.trim(), status]);
  const [first, second, third] = [await send(slowly), await send('second'), await send('third')];
  await becomes(first.id, 'running');
  expect(await texts()).toEqual([
    [slowly.trim(), 'running'],
    ['second', 'queued'],
    ['third', 'queued'],
  ]);
  await runtime!.jobs.move(person(), third.id, second.id);
  await expect(runtime!.jobs.move(person(), first.id)).rejects.toThrow('have not begun');

  await start(true);
  expect((await texts()).slice(1)).toEqual([
    ['third', 'queued'],
    ['second', 'queued'],
  ]);
  const watched: string[] = [];
  for await (const step of await runtime!.jobs.watch(person(), second.id)) watched.push(step.type);
  expect(watched).toContain('text');
  await becomes(second.id, 'done');
  // The one that was moved up had its turn by then.
  expect(await runtime!.jobs.status(person(), third.id)).toBe('done');
  expect(await replies(second.chatId)).toEqual(['You said: second']);
  await vi.waitFor(async () =>
    expect((await runtime!.jobs.list(person()))[0]).toMatchObject({
      outcome: 'done',
      result: 'You said: third',
      job: { from: { type: 'person', id: 'owner' } },
    }),
  );
}, 20_000);

test('a task can be taken off the list, and one that waits for a person holds up nothing', async () => {
  const { person, agentId, echo, becomes } = await setup(true);
  const send = (text: string) => runtime!.jobs.send(person(), { agentId, text });
  const asks = await send(`use ${echo}`);
  await becomes(asks.id, 'waiting');
  const running = await send(slowly);
  await becomes(running.id, 'running');
  const off = await send('never');
  const gone = await send('its chat is deleted');
  const last = await send('last');
  await runtime!.jobs.stop(person(), off.id);
  expect(await runtime!.jobs.status(person(), off.id)).toBe('stopped');
  await runtime!.chats.delete(person(), gone.chatId);
  await runtime!.jobs.stop(person(), running.id);
  await becomes(last.id, 'done');
  expect(await runtime!.jobs.status(person(), gone.id)).toBe('stopped');
  expect(await runtime!.jobs.status(person(), asks.id)).toBe('waiting');
}, 20_000);

test('Pause everything also holds the list', async () => {
  const { person, agentId, becomes } = await setup(true);
  const first = await runtime!.jobs.send(person(), { agentId, text: slowly });
  const second = await runtime!.jobs.send(person(), { agentId, text: 'second' });
  await becomes(first.id, 'running');
  await runtime!.pauseEverything(person(), true);
  await becomes(first.id, 'paused');
  await start(true);
  expect(await runtime!.jobs.status(person(), second.id)).toBe('queued');
  await runtime!.pauseEverything(person(), false);
  await becomes(second.id, 'done');
}, 20_000);
