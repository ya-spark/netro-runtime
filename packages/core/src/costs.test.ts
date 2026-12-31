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
let runtime: NetroRuntime;

beforeEach(async () => {
  folder = testFolder(await mkdtemp(join(tmpdir(), 'netrobot-')));
  const packages = async (path: string) => {
    const root = fileURLToPath(new URL(path, import.meta.url));
    const found = await readPackages(root, { bundled: true, version: '0.5.0' });
    return found.filter((item): item is PluginPackage => 'manifest' in item);
  };
  runtime = await startRuntime({
    folder,
    packages: [
      ...(await packages('../test-plugins/good/')).filter((i) => i.manifest.type !== 'framework'),
      ...(await packages('../../../plugins/')).filter((i) => i.manifest.type === 'framework'),
    ],
  });
});
afterEach(async () => {
  await stopRuntime(runtime);
  await rm(folder.root, { recursive: true, maxRetries: 5 });
});

const person = () => runtime.scopes.make({ workspaceId: 'home', userId: 'owner' });

async function agent(name: string) {
  const agents = await runtime.plugins.use('agents');
  const made = await agents.create(person(), {
    name,
    role: '',
    instructions: 'Help.',
    model: { pluginId: 'example-models', model: 'echo' },
    gatewayIds: [],
    skillIds: [],
  });
  return made.id;
}

async function ask(agentId: string, status: string) {
  const job = await runtime.jobs.send(person(), { agentId, text: 'hello there' });
  await vi.waitFor(
    async () => expect(await runtime.jobs.status(person(), job.id)).toBe(status),
    5000,
  );
  return job;
}

/** A price high enough that one request passes a limit of a dollar. */
const costly = () =>
  runtime.costs.setPrice(person(), 'example-models', 'echo', { input: 1e6, output: 0 });

test('a job stops at the limit, and carries on once it is raised', async () => {
  const helper = await agent('Helper');
  await costly();
  await runtime.costs.setCap(person(), 1);
  await ask(helper, 'done');

  const job = await ask(helper, 'failed');
  const steps = await Array.fromAsync(await runtime.jobs.watch(person(), job.id));
  expect(steps).toEqual([
    { type: 'trail', trail: expect.objectContaining({ steps: [] }), text: '' },
    { type: 'error', retry: false, message: expect.stringContaining('limit of $1.00') },
  ]);

  await runtime.costs.setCap(person(), 1e6);
  await runtime.jobs.retry(person(), job.id);
  await vi.waitFor(
    async () => expect(await runtime.jobs.status(person(), job.id)).toBe('done'),
    10_000,
  );
});

test("each agent's costs add up to the total", async () => {
  const [first, second] = [await agent('First'), await agent('Second')];
  await costly();
  await ask(first, 'done');
  await ask(second, 'done');
  await ask(second, 'done');

  const { total, agents, uncounted } = await runtime.costs.summary(person());
  const of = (id: string) => agents.find(({ agentId }) => agentId === id)!.cost;
  expect(of(second)).toBeGreaterThan(of(first));
  expect(of(first) + of(second)).toBeCloseTo(total);
  expect(uncounted).toEqual([]);
});

test('a model on this computer costs nothing, and is never stopped', async () => {
  const helper = await agent('Helper');
  await runtime.costs.setCap(person(), 0);
  await ask(helper, 'done');
  expect((await runtime.costs.summary(person())).total).toBe(0);
});

test('only a person can change the limit', async () => {
  const own = runtime.scopes.make({ workspaceId: 'home', agentId: 'a' });
  await expect(runtime.costs.setCap(own, 100)).rejects.toMatchObject({ code: 'not_allowed' });
});

test('one task stops to ask at its own limit, and may spend as much again when told', async () => {
  const helper = await agent('Helper');
  expect((await runtime.costs.summary(person())).jobCap).toBe(1);
  await costly();
  await runtime.costs.setJobCap(person(), 0);
  const job = await ask(helper, 'failed');
  const steps = await Array.fromAsync(await runtime.jobs.watch(person(), job.id));
  expect(steps).toEqual([
    { type: 'trail', trail: expect.objectContaining({ steps: [] }), text: '' },
    { type: 'error', retry: false, message: expect.stringContaining('stopped to check with you') },
  ]);

  // A schedule that tries again by itself does not say yes for the person.
  await runtime.costs.setJobCap(person(), 1);
  const own = runtime.scopes.make({ workspaceId: 'home', agentId: helper, jobId: job.id });
  const models = await runtime.plugins.use('models');
  const spend = async () => {
    const messages = [{ role: 'user' as const, text: 'hello' }];
    const request = { model: 'echo', messages, tools: [] };
    await Array.fromAsync(runtime.costs.meter('example-models', models).run(own, request));
  };
  await spend();
  await expect(spend()).rejects.toMatchObject({ code: 'not_allowed' });
  await runtime.jobs.retry(person(), job.id, 'schedule');
  await vi.waitFor(
    async () => expect(await runtime.jobs.status(person(), job.id)).toBe('failed'),
    10_000,
  );
  await runtime.jobs.retry(person(), job.id);
  await vi.waitFor(
    async () => expect(await runtime.jobs.status(person(), job.id)).toBe('done'),
    10_000,
  );

  await runtime.costs.setJobCap(person(), null);
  expect((await runtime.costs.summary(person())).jobCap).toBe(null);
  await spend();
  await spend();
});

test('what a provider had kept is counted at its own price', async () => {
  const price = { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 };
  const used = { inputTokens: 1_000_000, cacheReadTokens: 800_000, cacheWriteTokens: 100_000 };
  const metered = runtime.costs.meter('some-models', {
    health: async () => ({ ok: true }),
    features: async () => [],
    list: async () => [
      { id: 'm', name: 'M', local: false, tools: true, contextTokens: 1_000_000, price },
    ],
    async *run() {
      yield { type: 'end', reason: 'done', outputTokens: 10_000, ...used };
    },
  });
  await Array.fromAsync(metered.run(person(), { model: 'm', messages: [], tools: [] }));
  // 0.4 for what is new, 0.16 and 0.5 for what was kept, and 0.2 for the answer.
  expect((await runtime.costs.summary(person())).total).toBeCloseTo(1.26);
});

test('auto uses one model for the whole of a task, by how hard it is', async () => {
  const used: string[] = [];
  let says = 'strong';
  const model = { local: true, tools: true };
  const metered = () =>
    runtime.costs.meter('some-models', {
      health: async () => ({ ok: true }),
      features: async () => [],
      list: async () => [
        { ...model, id: 's', name: 'S', contextTokens: 9, level: 'light' as const },
        { ...model, id: 'm', name: 'M', contextTokens: 8, suggested: true },
        { ...model, id: 'l', name: 'L', contextTokens: 7, level: 'strong' as const },
      ],
      async *run(_scope, { model, messages }) {
        used.push(model);
        if (messages[0]?.role === 'system') yield { type: 'text', text: says };
        yield { type: 'end', reason: 'done', inputTokens: 1, outputTokens: 1 };
      },
    });
  const work = async (jobId?: string) => {
    const scope = runtime.scopes.make({
      workspaceId: 'home',
      agentId: 'a',
      ...(jobId !== undefined && { jobId }),
    });
    const messages = [{ role: 'user' as const, text: 'Plan the move' }];
    await Array.fromAsync(metered().run(scope, { model: 'auto', messages, tools: [] }));
    return used.splice(0);
  };
  expect(await work('one')).toEqual(['s', 'l']);
  says = 'light';
  expect(await work('one')).toEqual(['l']);
  expect(await work('two')).toEqual(['s', 's']);
  says = 'I cannot say';
  expect(await work('three')).toEqual(['s', 'm']);
  expect(await work()).toEqual(['m']);
  expect((await metered().list(person())).at(-1)).toMatchObject({ id: 'auto', contextTokens: 7 });
});
