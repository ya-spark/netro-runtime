import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type DataFolder,
  type NetroRuntime,
  type OtherGateway,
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

/** Described like n8n, and nothing else in the runtime knows about it. */
const flows: OtherGateway = {
  id: 'flows',
  name: 'Flows',
  description: 'Runs flows.',
  example: 'http://localhost:1234',
  ways: [
    {
      path: '/mcp',
      tools: {
        find: { effect: 'read' },
        run: {
          effect: 'run',
          untrusted: true,
          about: { kind: 'flow', from: 'flowId', look: { tool: 'find', at: ['flow', 'name'] } },
        },
      },
    },
    { path: '/one/' },
  ],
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
      product: { otherGateways: [flows] },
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

test('a server the owner added says itself where to sign in', async () => {
  const tokens: Record<string, string>[] = [];
  let origin = '';
  const web = createServer((request, response) => {
    const send = (status: number, body: object) =>
      response.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    let text = '';
    request.on('data', (part) => (text += part));
    request.on('end', () => {
      const at = request.url!;
      if (at.startsWith('/.well-known/oauth-protected-resource')) {
        return send(200, { resource: `${origin}/mcp`, authorization_servers: [origin] });
      }
      if (at.startsWith('/.well-known/')) {
        return send(200, {
          issuer: origin,
          authorization_endpoint: `${origin}/authorize`,
          token_endpoint: `${origin}/token`,
          revocation_endpoint: `${origin}/revoke`,
          registration_endpoint: `${origin}/register`,
          response_types_supported: ['code'],
          code_challenge_methods_supported: ['S256'],
        });
      }
      if (at === '/register') return send(200, { ...JSON.parse(text), client_id: 'app' });
      if (at === '/token' || at === '/revoke') {
        tokens.push(Object.fromEntries(new URLSearchParams(text)));
        return send(200, { access_token: 'short', token_type: 'Bearer', refresh_token: 'long' });
      }
      if (request.headers.authorization !== 'Bearer short') return send(401, {});
      const { id, method } = JSON.parse(text || '{}') as { id?: number; method?: string };
      if (id === undefined) return response.writeHead(202).end();
      const results: Record<string, object> = {
        initialize: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'notes', version: '1' },
        },
        ping: {},
        'tools/list': { tools: [{ name: 'add_note', inputSchema: { type: 'object' } }] },
      };
      const result = results[method!];
      send(
        200,
        result
          ? { jsonrpc: '2.0', id, result }
          : { jsonrpc: '2.0', id, error: { code: -32601, message: 'No' } },
      );
    });
  });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  try {
    const id = await runtime.connections.add(person(), { name: 'Notes', url: `${origin}/mcp` });
    const found = async () =>
      (await runtime.connections.list(person())).find((item) => item.id === id)!;
    expect(await found()).toMatchObject({
      problem: expect.stringContaining('sign in'),
      signIn: { kind: 'ask', connected: false },
    });

    const back = 'http://127.0.0.1:4310/api/oauth/callback';
    const url = new URL(await runtime.connections.authorize(person(), id, back));
    expect(url.href.startsWith(`${origin}/authorize`)).toBe(true);
    await runtime.connections.finish(url.searchParams.get('state')!, 'code', origin);
    const after = await found();
    expect(after.problem).toBeUndefined();
    expect(after).toMatchObject({ signIn: { connected: true }, tools: [{ name: 'add_note' }] });

    await runtime.connections.remove(person(), id);
    expect(tokens.at(-1)).toMatchObject({ token: 'long' });
  } finally {
    web.closeAllConnections();
    web.close();
  }
});

test('another gateway takes only a description, and works beside our own', async () => {
  const web = createServer((request, response) => {
    let text = '';
    request.on('data', (part) => (text += part));
    request.on('end', () => {
      const { id, method, params } = JSON.parse(text || '{}') as {
        id?: number;
        method?: string;
        params?: { name: string; arguments?: { flowId?: string } };
      };
      if (id === undefined) return response.writeHead(202).end();
      const results: Record<string, object> = {
        initialize: {
          protocolVersion: '2025-06-18',
          capabilities: { tools: {} },
          serverInfo: { name: 'flows', version: '1' },
        },
        ping: {},
        'tools/list': {
          tools: ['find', 'run', 'build'].map((name) => ({
            name,
            inputSchema: { type: 'object' },
          })),
        },
        'tools/call': {
          content: [
            {
              type: 'text',
              text:
                params?.name === 'find'
                  ? JSON.stringify({ flow: { name: `Flow ${params.arguments?.flowId}` } })
                  : `did ${params?.name}`,
            },
          ],
        },
      };
      const result = results[method!];
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(
        JSON.stringify(
          result
            ? { jsonrpc: '2.0', id, result }
            : { jsonrpc: '2.0', id, error: { code: -32601, message: 'No' } },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => web.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(web.address() as AddressInfo).port}`;
  try {
    const { connections } = runtime;
    expect(connections.others()).toMatchObject([{ id: 'flows', example: flows.example }]);
    const add = (more: object) =>
      connections.add(person(), { name: 'My flows', url, otherGateway: 'flows', ...more });
    await expect(add({ otherGateway: 'gone' })).rejects.toMatchObject({ code: 'not_found' });
    await expect(add({ url: 'nowhere' })).rejects.toMatchObject({ code: 'invalid' });
    const id = await add({});
    const listed = (await connections.list(person())).find((item) => item.id === id);
    expect(listed).toMatchObject({
      otherGateway: 'flows',
      description: `${url}/mcp`,
      // "build" was not checked, so it is left out.
      tools: [
        { name: 'find', effect: 'read' },
        { name: 'run', effect: 'run' },
      ],
    });
    expect(listed!.tools).toHaveLength(2);
    expect(connections.untrusted(id, 'run')).toBe(true);
    await connections.setEffect(person(), id, 'find', 'change');
    expect(await connections.effect(id, 'find')).toBe('change');
    // At an address with its maker's own tools, nothing is known about them.
    const one = await add({ url: `${url}/one/find` });
    expect(await connections.effect(one, 'find')).toBe('erase');

    const gateways = await runtime.plugins.use('gateways');
    const ours = await gateways.save(person(), {
      name: 'Ours',
      tools: [{ pluginId: 'example-tools' }],
    });
    const theirs = await gateways.save(person(), { name: 'Flows', tools: [{ pluginId: id }] });
    const both = await agent('Both', [ours.id, theirs.id]);
    const names = (await gateways.toolsFor(both)).map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining(['echo', 'find', 'run']));
    const call = { id: 'run-1', tool: 'run', input: { flowId: 'a' } };
    // Running a flow asks, although finding one does not.
    const asked = await gateways.call(both, call).then(
      () => undefined,
      (error: { approvalId: string }) => error.approvalId,
    );
    const [waiting] = await runtime.rules.waiting(person());
    expect(waiting).toMatchObject({
      names: [{ kind: 'flow', name: 'Flow a' }],
      suggested: [
        { only: { flow: ['a'] }, text: expect.stringContaining('only for flow "Flow a"') },
        { only: {} },
      ],
    });
    // Allowed from now on, but only this one.
    const [keep] = waiting!.suggested;
    await runtime.rules.answer(person(), asked!, 'allow', {
      agentId: keep!.agentId,
      action: keep!.action,
      only: keep!.only,
    });
    await expect(gateways.call(both, call)).resolves.toBe('did run');
    await expect(gateways.call(both, { ...call, id: 'run-2' })).resolves.toBe('did run');
    await expect(
      gateways.call(both, { ...call, id: 'run-3', input: { flowId: 'b' } }),
    ).rejects.toMatchObject({ code: 'needs_approval' });
  } finally {
    web.closeAllConnections();
    web.close();
  }
});

test('what came from a server can be deleted with it, and nothing else', async () => {
  const added = { name: 'Mail', command: process.execPath, args: [server] };
  const id = await runtime.connections.add(person(), added);
  await runtime.connections.setEffect(person(), id, 'echo', 'read');
  const gateways = await runtime.plugins.use('gateways');
  const memory = await runtime.plugins.use('memory');
  const gateway = await gateways.save(person(), { name: 'Mail', tools: [{ pluginId: id }] });
  const { agentId } = await agent('Reader', [gateway.id]);

  const chat = async (text: string) => {
    const job = await runtime.jobs.send(person(), { agentId: agentId!, text });
    await memory.save(person(), {
      text,
      layer: 'user',
      ownerId: 'owner',
      source: { type: 'chat', id: `${agentId!}/${job.chatId}` },
      sensitive: false,
    });
    return { job, scope: runtime.scopes.make({ workspaceId: 'home', agentId, jobId: job.id }) };
  };
  const mail = await chat('mail');
  const told = await chat('told');
  await chat('other');
  await gateways.call(mail.scope, { id: 'read-1', tool: 'echo', input: { text: 'hi' } });
  await runtime.origins.carry(told.scope, mail.job.chatId);

  const agentScope = runtime.scopes.make({ workspaceId: 'home', agentId });
  await expect(runtime.origins.forget(agentScope, id)).rejects.toMatchObject({
    code: 'not_allowed',
  });
  // What was remembered goes too when its chat was deleted before.
  await runtime.chats.delete(person(), told.job.chatId);
  const saved = await runtime.origins.saved(person(), id);
  expect(saved.chats.map((one) => one.id)).toEqual([mail.job.chatId]);
  expect(saved.memories.map(({ text }) => text).sort()).toEqual(['mail', 'told']);

  await runtime.origins.forget(person(), id);
  expect((await runtime.chats.list(person(), agentId!)).items).toHaveLength(1);
  expect((await memory.list(person(), {})).items.map(({ text }) => text)).toEqual(['other']);
  expect(await runtime.origins.saved(person(), id)).toEqual({ chats: [], memories: [] });
});
