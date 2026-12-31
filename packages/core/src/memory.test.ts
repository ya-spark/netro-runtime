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
import { groupName, placesLine, usualMemory } from '@netro-runtime/contracts';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { startRuntime, stopRuntime, testFolder } from './testing/start.js';

let folder: DataFolder;
let runtime: NetroRuntime;
/** What the product was asked about limits. */
let asked: { chatId?: string; projectId?: string }[];
/** The memories that the product leaves to a job that others can read. */
let left: string[] | undefined;
/** The tools that an agent used, as the product saw them. */
let around: string[];

beforeEach(async () => {
  asked = [];
  left = undefined;
  around = [];
  folder = testFolder(await mkdtemp(join(tmpdir(), 'netrobot-')));
  const packages = async (path: string) => {
    const root = fileURLToPath(new URL(path, import.meta.url));
    const found = await readPackages(root, { bundled: true, version: '0.5.0' });
    return found.filter((item): item is PluginPackage => 'manifest' in item);
  };
  const ours = ['framework', 'memory'];
  runtime = await startRuntime({
    folder,
    product: {
      forbid: async (about) => {
        asked.push(about);
        return undefined;
      },
      memories: async () => left,
      around: (gateways) => ({
        ...gateways,
        toolsFor: async (scope) =>
          (await gateways.toolsFor(scope)).filter(({ name }) => name !== 'folder_search'),
        call: async (scope, call) => {
          around.push(call.tool);
          return { noted: await gateways.call(scope, call) };
        },
      }),
    },
    packages: [
      ...(await packages('../test-plugins/good/')).filter((i) => !ours.includes(i.manifest.type)),
      ...(await packages('../../../plugins/')).filter((i) => ours.includes(i.manifest.type)),
    ],
  });
});
afterEach(async () => {
  await stopRuntime(runtime);
  await rm(folder.root, { recursive: true, maxRetries: 5 });
});

const person = () => runtime.scopes.make({ workspaceId: 'home', userId: 'owner' });
const remembered = async () =>
  (await (await runtime.plugins.use('memory')).list(person(), {})).items;

/** The test model says the message back, so the message is also what it "finds" to keep. */
async function say(text: string, projectId?: string) {
  const agents = await runtime.plugins.use('agents');
  const [existing] = await agents.list(person());
  const agent =
    existing ??
    (await agents.create(person(), {
      name: 'Helper',
      role: '',
      instructions: 'Help.',
      model: { pluginId: 'example-models', model: 'echo' },
      gatewayIds: [],
      skillIds: [],
    }));
  if (!agent.model) {
    await agents.update(person(), agent.id, {
      model: { pluginId: 'example-models', model: 'echo' },
    });
  }
  const job = await runtime.jobs.send(person(), {
    agentId: agent.id,
    text,
    ...(projectId !== undefined && { projectId }),
  });
  await vi.waitFor(
    async () => expect(await runtime.jobs.status(person(), job.id)).toBe('done'),
    10_000,
  );
  return { agentId: agent.id, ...job };
}

test('something said in one chat is remembered, with where it came from', async () => {
  const job = await say('[{"text": "Likes green tea", "about": "user", "sensitive": false}]');
  await vi.waitFor(async () => expect(await remembered()).toHaveLength(1), 10_000);
  expect(await remembered()).toMatchObject([
    { text: 'Likes green tea', layer: 'user', source: { id: `${job.agentId}/${job.chatId}` } },
  ]);
  const memory = await runtime.plugins.use('memory');
  const scope = runtime.scopes.make({ workspaceId: 'home', agentId: job.agentId });
  expect(await memory.recall(scope, 'my usual drink', 5)).toMatchObject([
    { text: 'Likes green tea' },
  ]);
});

test('something sensitive is saved only after a yes', async () => {
  await say('[{"text": "Has asthma", "about": "user", "sensitive": true}]');
  await vi.waitFor(
    async () => expect(await runtime.learner.waiting(person())).toHaveLength(1),
    10_000,
  );
  expect(await remembered()).toEqual([]);
  const [waiting] = await runtime.learner.waiting(person());
  await runtime.learner.answer(person(), waiting!.id, true);
  expect(await remembered()).toMatchObject([{ text: 'Has asthma', sensitive: true }]);
  expect(await runtime.learner.waiting(person())).toEqual([]);
});

test('nothing is saved once learning is turned off', async () => {
  await runtime.learner.setLearning(person(), false);
  await say('[{"text": "Likes green tea", "about": "user"}]');
  await runtime.learner.stop();
  expect(await remembered()).toEqual([]);
});

test('work that others can read uses only what may be shared', async () => {
  const job = await say('Good morning');
  const memory = await runtime.plugins.use('memory');
  const at = new Date().toISOString();
  const source = { type: 'person' as const, id: 'owner', at };
  const keep = (text: string, more: object) =>
    memory.save(person(), {
      text,
      layer: 'user',
      ownerId: 'owner',
      source,
      sensitive: false,
      ...more,
    });
  await keep('Tea is in the kitchen', {});
  await keep('Tea is what the user likes', { group: 'About you' });
  await keep('Tea is bad for the asthma', { sensitive: true });
  await keep('Tea for the secret party', { layer: 'agent', ownerId: job.agentId });

  const own = runtime.memories.guard(memory);
  const scope = runtime.scopes.make({ workspaceId: 'home', agentId: job.agentId, jobId: job.id });
  const seen = async () => (await own.list(scope, {})).items.map(({ text }) => text).sort();
  expect(await seen()).toHaveLength(4);
  left = ['shared'];
  expect(await seen()).toEqual(['Tea is in the kitchen']);
  expect((await own.recall(scope, 'tea', 9)).map(({ text }) => text)).toEqual(await seen());
  const [secret] = (await memory.list(person(), {})).items.filter(({ layer }) => layer === 'agent');
  await expect(own.delete(scope, secret!.id)).rejects.toThrow('does not exist');
  expect((await runtime.memories.forAgent(scope)).map(({ id }) => id)).toEqual(['shared']);
});

test('what is remembered in one project does not appear in another', async () => {
  const [app, other] = [
    await runtime.projects.add(person(), 'App'),
    await runtime.projects.add(person(), 'Other'),
  ];
  const job = await say('[{"text": "Uses tabs", "memory": "Project App"}]', app);
  await vi.waitFor(async () => expect(await remembered()).toHaveLength(1), 10_000);
  expect(await remembered()).toMatchObject([{ layer: 'project', ownerId: app }]);
  expect(await runtime.projects.chats(person(), app)).toMatchObject([{ id: job.chatId }]);

  const elsewhere = await say('Good morning to you', other);
  const outside = await say('Good morning again');
  const memory = runtime.memories.guard(await runtime.plugins.use('memory'));
  const of = ({ id, agentId }: { id: string; agentId: string }) =>
    runtime.scopes.make({ workspaceId: 'home', agentId, jobId: id });
  const seen = async (one: { id: string; agentId: string }) => [
    (await memory.recall(of(one), 'tabs', 5)).length,
    (await memory.list(of(one), {})).items.length,
  ];
  expect(await seen(job)).toEqual([1, 1]);
  expect(await seen(elsewhere)).toEqual([0, 0]);
  expect(await seen(outside)).toEqual([0, 0]);
  // Not by its id either, and nothing can be put there from another project.
  const [item] = await remembered();
  await expect(memory.delete(of(elsewhere), item!.id)).rejects.toThrow('does not exist');
  const { id: _, savedAt: __, ...same } = item!;
  await expect(memory.save(of(elsewhere), same)).rejects.toThrow('not attached');

  // The product is told where an action is, so that a limit can be for one project.
  const action = {
    name: 'x.y',
    effect: 'read',
    summary: 'Look',
    details: {},
    targets: {},
  } as const;
  await runtime.gate.act('x', of(job), 'call', action, async () => null).catch(() => undefined);
  expect(asked[0]).toMatchObject({ chatId: job.chatId, projectId: app });
});

test('a project goes with its memory, and its chats stay', async () => {
  const app = await runtime.projects.add(person(), 'App');
  const job = await say('[{"text": "Uses tabs", "memory": "Project App"}]', app);
  await vi.waitFor(async () => expect(await remembered()).toHaveLength(1), 10_000);
  const own = runtime.scopes.make({ workspaceId: 'home', agentId: job.agentId, jobId: job.id });
  await expect(runtime.projects.delete(own, app)).rejects.toThrow('Only you');

  await runtime.projects.delete(person(), app);
  expect(await remembered()).toEqual([]);
  expect(await runtime.projects.list(person())).toEqual([]);
  expect(await runtime.projects.around(own)).toEqual({ chatId: job.chatId });
  expect(await runtime.chats.get(person(), job.chatId)).toBeDefined();
  await expect(say('Hello once more', app)).rejects.toThrow('That project does not exist.');
});

test('a product stands around the tools of the runtime itself', async () => {
  const { agentId } = await say('Good morning to you');
  const path = await mkdtemp(join(tmpdir(), 'netrobot-work-'));
  await runtime.folders.save(person(), {
    agentId,
    path,
    access: 'read',
    commands: false,
    trusted: true,
  });
  const { id, chatId } = await say('use folder_list, folder_search');
  await rm(path, { recursive: true });
  expect(around).toContain('folder_list');
  const { steps } = (await runtime.trails.inChat('home', chatId))[id]!;
  expect(steps).toMatchObject([{ action: 'folder_list', state: 'done' }, {}]);
  const [row] = await runtime.db
    .selectFrom('calls')
    .select('result')
    .where('jobId', '=', id)
    .execute();
  // The gate is behind it, so what it adds is not what was done.
  expect(row!.result).not.toContain('noted');
});

test('a product says what goes in a memory, and a group can be a long path', () => {
  const place = { kind: 'agent' as const, agentIds: [] };
  const places = [
    { id: 'shared', name: 'Shared', kind: 'shared' as const, agentIds: [] },
    { ...place, id: 'n', name: 'Netro', about: 'all about the user', usual: true },
  ];
  expect(usualMemory(places).id).toBe('n');
  expect(placesLine(places, 'n')).toContain('- "Netro": all about the user');
  const path = 'Clients / Acme Manufacturing / Billing contacts';
  expect(groupName(path, [])).toBe(path);
});
