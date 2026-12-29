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
import { strToU8, zipSync } from 'fflate';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { startRuntime, stopRuntime, testFolder } from './testing/start.js';

let folder: DataFolder;
let runtime: NetroRuntime;

beforeEach(async () => {
  folder = testFolder(await mkdtemp(join(tmpdir(), 'netrobot-')));
  const root = fileURLToPath(new URL('../../../plugins/', import.meta.url));
  const found = await readPackages(root, { bundled: true, version: '0.5.0' });
  runtime = await startRuntime({
    folder,
    packages: found.filter(
      (item): item is PluginPackage =>
        'manifest' in item && ['agents', 'models'].includes(item.manifest.type),
    ),
  });
});
afterEach(async () => {
  await stopRuntime(runtime);
  await rm(folder.root, { recursive: true, maxRetries: 5 });
});

const person = () => runtime.scopes.make({ workspaceId: 'home', userId: 'owner' });
const manifest = (extra: object = {}) =>
  JSON.stringify({
    id: 'my-tool',
    type: 'tools',
    name: 'My tool',
    description: 'Does a thing',
    author: { name: 'Someone' },
    version: '1.0.0',
    runtime: '>=0.0.0',
    interface: 1,
    entry: { mcp: { url: 'https://example.com/mcp' } },
    permissions: { network: ['example.com'] },
    dataVersion: 1,
    ...extra,
  });
const zip = (files: Record<string, string>) =>
  zipSync(Object.fromEntries(Object.entries(files).map(([path, t]) => [path, strToU8(t)])));
const ids = () => runtime.status().map(({ id }) => id);

test('a plugin is read, added and deleted without touching a file', async () => {
  const bytes = zip({ 'my-tool/netro.plugin.json': manifest() });
  const read = await runtime.library.fromFile(person(), bytes);
  expect(read).toMatchObject({ name: 'My tool', author: 'Someone', needsPassword: false });
  expect(ids()).not.toContain('my-tool');
  await runtime.library.add(person(), read.token);
  expect(ids()).toContain('my-tool');
  await expect(runtime.library.fromFile(person(), bytes)).rejects.toThrow('not newer');
  await runtime.library.remove(person(), 'my-tool', { data: true });
  expect(ids()).not.toContain('my-tool');
});

test('a plugin cannot pass for something the owner typed', async () => {
  const bytes = zip({ 'netro.plugin.json': manifest({ author: { name: 'Added by you' } }) });
  await expect(runtime.library.fromFile(person(), bytes)).rejects.toThrow('cannot say');
});

/** A plugin in code, that starts or does not. Its only model has the name of its version. */
const coded = (version: string, author = 'Someone', dataVersion = 1, first = '') =>
  zip({
    'netro.plugin.json': manifest({
      type: 'models',
      version,
      author: { name: author },
      entry: './index.js',
      permissions: {},
      dataVersion,
    }),
    'package.json': '{"type":"module"}',
    'index.js': `export default {
      migrations: [
        { to: 2, up: (store, scope) => store.put(scope, 'notes', 'n', 'new form'), down() {} },
      ],
      async start(core) {
        ${first}
        return {
          health: async () => ({ ok: true }),
          features: async () => [],
          list: async (scope) => {
            const kept = await core.store.get(scope, 'notes', 'n');
            if (!kept) await core.store.put(scope, 'notes', 'n', 'old form');
            return [{ id: 'v${version}', name: kept ?? 'none' }];
          },
          run: async function* () {},
        };
      },
      async stop() {},
    };`,
  });

test('an added plugin is updated in place, and stays as it was if the new one fails', async () => {
  const add = async (bytes: Uint8Array) => {
    const read = await runtime.library.fromFile(person(), bytes);
    await runtime.library.add(person(), read.token);
    return read;
  };
  const version = async () => {
    const form = (await runtime.pluginForms(person())).find(({ id }) => id === 'my-tool');
    const [model] = await (await runtime.plugins.use('models', 'my-tool')).list(person());
    return [form?.version, form?.added, model?.id, model?.name];
  };
  expect(await add(coded('1.0.0'))).not.toHaveProperty('updates');
  expect(await version()).toEqual(['1.0.0', true, 'v1.0.0', 'none']);
  expect(await add(coded('1.1.0'))).toMatchObject({ updates: '1.0.0', version: '1.1.0' });
  expect(await version()).toEqual(['1.1.0', true, 'v1.1.0', 'old form']);

  await expect(add(coded('1.2.0', 'Someone', 2, `throw new Error('no');`))).rejects.toThrow(
    'was not updated',
  );
  expect(await version()).toEqual(['1.1.0', true, 'v1.1.0', 'old form']);
  // Its data had been brought up to date by then, and was put back.
  await expect(add(coded('1.0.5'))).rejects.toThrow('not newer');
  // It would get the keys and data of the one before.
  await expect(add(coded('2.0.0', 'Another'))).rejects.toThrow('Delete it first');
});

test('a damaged plugin, or one for another version, is refused', async () => {
  for (const extra of [{ runtime: '>=99' }, { type: 'nonsense' }]) {
    const bytes = zip({ 'netro.plugin.json': manifest(extra) });
    await expect(runtime.library.fromFile(person(), bytes)).rejects.toMatchObject({
      code: 'invalid',
    });
  }
});

test('one that came with the product is switched off, and can be brought back', async () => {
  await runtime.library.remove(person(), 'gemini');
  expect(ids()).not.toContain('gemini');
  expect((await runtime.library.shelf(person())).removed.map(({ id }) => id)).toEqual(['gemini']);
  await runtime.library.bringBack(person(), 'gemini');
  expect(ids()).toContain('gemini');
  await expect(runtime.library.remove(person(), 'standard-agents')).rejects.toThrow('replacement');
});
