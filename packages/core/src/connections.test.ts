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
import { afterEach, beforeEach, expect, test } from 'vitest';
import { startRuntime, stopRuntime, testFolder } from './testing/start.js';

let folder: DataFolder;
let runtime: NetroRuntime;
let start: () => Promise<NetroRuntime>;

/** On the web, and lets nobody in without a key. */
const guarded: PluginPackage = {
  bundled: true,
  folder: tmpdir(),
  manifest: {
    id: 'guarded',
    type: 'tools',
    name: 'Guarded',
    description: 'Needs a key',
    author: { name: 'Test' },
    version: '1.0.0',
    runtime: '>=0.0.0',
    interface: 1,
    entry: { mcp: { url: 'http://127.0.0.1:9/mcp' } },
    permissions: {},
    signIn: { key: { name: 'Authorization', prefix: 'Bearer ' } },
    tools: { look: { effect: 'read' } },
    dataVersion: 1,
  },
};

beforeEach(async () => {
  folder = testFolder(await mkdtemp(join(tmpdir(), 'netrobot-')));
  const packages = async (path: string) => {
    const root = fileURLToPath(new URL(path, import.meta.url));
    const found = await readPackages(root, { bundled: true, version: '0.5.0' });
    return found.filter((item): item is PluginPackage => 'manifest' in item);
  };
  start = async () =>
    startRuntime({
      folder,
      packages: [
        guarded,
        ...(await packages('../test-plugins/good/')).filter((i) => i.manifest.type !== 'gateways'),
        ...(await packages('../../../plugins/')).filter((i) => i.manifest.type === 'gateways'),
      ],
    });
  runtime = await start();
});
afterEach(async () => {
  await stopRuntime(runtime);
  await rm(folder.root, { recursive: true, maxRetries: 5 });
});

const person = () => runtime.scopes.make({ workspaceId: 'home', userId: 'owner' });
const server = fileURLToPath(
  new URL('../test-plugins/good/tools/example-tools/server.mjs', import.meta.url),
);

async function agent(name: string, gatewayIds: string[]) {
  const agents = await runtime.plugins.use('agents');
  const made = await agents.create(person(), {
    name,
    role: '',
    instructions: 'Help.',
    gatewayIds,
    skillIds: [],
  });
  return runtime.scopes.make({ workspaceId: 'home', agentId: made.id });
}

test('a server the owner adds offers its tools under short names, until removed', async () => {
  const added = { name: 'My server', command: process.execPath, args: [server] };
  const id = await runtime.connections.add(person(), added);
  expect(id).toBe('my-server');
  const listed = (await runtime.connections.list(person())).find((item) => item.id === id)!;
  expect(listed).toMatchObject({ added: true, name: 'My server' });
  expect(listed.tools.map(({ name }) => name)).toContain('echo');

  const gateways = await runtime.plugins.use('gateways');
  const gateway = await gateways.save(person(), { name: 'Mine', tools: [{ pluginId: id }] });
  const linked = await agent('Linked', [gateway.id]);
  expect((await gateways.toolsFor(linked)).map(({ name }) => name)).toContain('echo');
  const other = await agent('Other', []);
  expect(await gateways.toolsFor(other)).toEqual([]);
  await expect(
    gateways.call(other, { id: 'call-1', tool: 'echo', input: { text: 'hi' } }),
  ).rejects.toMatchObject({ code: 'not_allowed' });

  await runtime.connections.remove(person(), id);
  expect(await gateways.toolsFor(linked)).toEqual([]);
});

test('each gateway reaches only the account it was given', async () => {
  const gateways = await runtime.plugins.use('gateways');
  const scopes = [];
  for (const name of ['home@example.com', 'work@example.com']) {
    const signInId = await runtime.connections.signIn(person(), 'example-tools', {
      ACCOUNT: name,
    });
    const gateway = await gateways.save(person(), {
      name,
      tools: [{ pluginId: 'example-tools', signInId }],
    });
    scopes.push([name, await agent(name, [gateway.id])] as const);
  }
  for (const [name, scope] of scopes) {
    const call = { id: `who-${name}`, tool: 'account', input: {} };
    // It does not say it only reads, so a person is asked first.
    const asked = await gateways.call(scope, call).then(
      () => undefined,
      (error: { approvalId: string }) => error.approvalId,
    );
    await runtime.gate.answer(person(), asked!, 'allow');
    await expect(gateways.call(scope, call)).resolves.toContain(name);
  }
});

test('only a person can change what is connected', async () => {
  const own = runtime.scopes.make({ workspaceId: 'home', agentId: 'a' });
  await expect(
    runtime.connections.add(own, { name: 'x', url: 'https://example.com/mcp' }),
  ).rejects.toMatchObject({ code: 'not_allowed' });
});

test('a name never moves to another account when the first one stops working', async () => {
  const gateways = await runtime.plugins.use('gateways');
  const accounts: string[] = [];
  const linked: string[] = [];
  for (const name of ['Home', 'Work']) {
    const signInId = await runtime.connections.signIn(person(), 'example-tools', { ACCOUNT: name });
    accounts.push(signInId);
    const tools = [{ pluginId: 'example-tools', signInId }];
    linked.push((await gateways.save(person(), { name, tools })).id);
  }
  const both = await agent('Both', linked);
  const names = async () => (await gateways.toolsFor(both)).map(({ name }) => name);
  expect(await names()).toEqual(expect.arrayContaining(['home_echo', 'work_echo']));
  expect(await names()).not.toContain('echo');

  // Home is no longer signed in, so its tools cannot be listed.
  await runtime.secrets.delete({
    workspaceId: 'home',
    pluginId: 'example-tools',
    name: `signin:${accounts[0]}`,
  });
  await stopRuntime(runtime);
  runtime = await start();
  const after = await (
    await runtime.plugins.use('gateways')
  ).toolsFor(runtime.scopes.make({ workspaceId: 'home', agentId: both.agentId! }));
  expect(after.map(({ name }) => name)).toContain('work_echo');
  expect(after.map(({ name }) => name)).not.toContain('echo');
  expect(after.map(({ name }) => name)).not.toContain('home_echo');
});

test('a service that needs a key shows its tools before it has one', async () => {
  const found = async () =>
    (await runtime.connections.list(person())).find(({ id }) => id === 'guarded')!;
  const before = await found();
  expect(before.tools.map(({ name }) => name)).toEqual(['look']);
  expect(before.problem).toBeUndefined();
  expect(before.signIn).toMatchObject({ kind: 'key', connected: false });

  await runtime.connections.setKey(person(), 'guarded', ' my-key ');
  expect((await found()).signIn).toMatchObject({ connected: true });
  const [gateway] = await (await runtime.plugins.use('gateways')).list(person());
  const { signInId } = gateway!.tools[0]!;
  await expect(runtime.connections.keys('guarded', signInId!)).resolves.toEqual({
    Authorization: 'Bearer my-key',
  });
});
