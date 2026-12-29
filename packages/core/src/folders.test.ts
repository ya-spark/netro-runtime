import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentFolder, Json, Scope } from '@netro-runtime/contracts';
import { type NetroRuntime, type PluginPackage, readPackages } from '@netro-runtime/core';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { isSecret } from './services/folder-paths.js';
import { startRuntime, stopRuntime, testFolder } from './testing/start.js';

const windows = process.platform === 'win32';
let root: string;
let work: string;
let runtime: NetroRuntime;
let agentId: string;
let count = 0;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'netro-folders-')));
  work = join(root, 'work');
  await mkdir(work);
  const packages = async (path: string) => {
    const found = await readPackages(fileURLToPath(new URL(path, import.meta.url)), {
      bundled: true,
    });
    return found.filter((item): item is PluginPackage => 'manifest' in item);
  };
  const real = ['gateways', 'safety'];
  runtime = await startRuntime({
    folder: testFolder(join(root, 'data')),
    packages: [
      ...(await packages('../test-plugins/good/')).filter((i) => !real.includes(i.manifest.type)),
      ...(await packages('../../../plugins/')).filter((i) => real.includes(i.manifest.type)),
    ],
  });
  const agents = await runtime.plugins.use('agents');
  const details = { name: 'Ana', role: '', instructions: 'Help.', gatewayIds: [], skillIds: [] };
  agentId = (await agents.create(person(), details)).id;
});
afterEach(async () => {
  await stopRuntime(runtime);
  await rm(root, { recursive: true, maxRetries: 10 });
});

const person = () => runtime.scopes.make({ workspaceId: 'home', userId: 'owner' });
const file = (name: string) => join(work, name);

async function give(more: Partial<AgentFolder> = {}) {
  const folder = { agentId, path: work, access: 'change', commands: true, trusted: true } as const;
  return runtime.folders.save(person(), { ...folder, ...more });
}

async function job(fromType: 'person' | 'channel' = 'person'): Promise<Scope> {
  const id = `job-${++count}`;
  const row = { workspaceId: 'home', id, agentId, chatId: 'chat', messageId: 'm', fromId: 'owner' };
  await runtime.db
    .insertInto('jobs')
    .values({ ...row, fromType, state: 'ended', at: new Date().toISOString() })
    .execute();
  return runtime.scopes.make({ workspaceId: 'home', agentId, jobId: id });
}

/** As an agent framework gets them. */
const gateways = async () => runtime.folders.beside(await runtime.plugins.use('gateways'));

async function use(scope: Scope, tool: string, input: object, id = `call-${++count}`) {
  return (await (await gateways()).call(scope, { id, tool, input: input as Json })) as Record<
    string,
    Json
  >;
}
const tools = async (scope: Scope) =>
  (await (await gateways()).toolsFor(scope)).map(({ name }) => name);

/** Does what has to be asked first, with a yes. */
async function allowed(scope: Scope, tool: string, input: object, edited?: Json) {
  const id = `call-${++count}`;
  await expect(use(scope, tool, input, id)).rejects.toMatchObject({ code: 'needs_approval' });
  const [waiting] = await runtime.rules.waiting(person());
  await runtime.rules.answer(person(), waiting!.approvalId, 'allow', undefined, edited);
  return use(scope, tool, input, id);
}

test('an agent has these tools only with a folder, and only for what it may do there', async () => {
  const scope = await job();
  expect(await tools(scope)).not.toContain('folder_read');
  await expect(use(scope, 'folder_read', { path: file('a') })).rejects.toMatchObject({
    code: 'not_allowed',
  });
  await give({ access: 'read', commands: false });
  expect(await tools(scope)).toContain('folder_read');
  expect(await tools(scope)).not.toContain('folder_write');
  expect(await tools(scope)).not.toContain('run_command');
  await expect(use(scope, 'folder_write', { path: 'a', text: 'x' })).rejects.toThrow('only read');
  await expect(use(scope, 'run_command', { command: 'echo hi' })).rejects.toThrow('not run');
  await give();
  expect(await tools(scope)).toEqual(expect.arrayContaining(['folder_write', 'run_command']));
  // Nobody would see what it does for someone on a channel.
  expect(await tools(await job('channel'))).not.toContain('folder_read');
});

test('an agent reads, writes, changes, moves and finds files', async () => {
  const folder = await give();
  const scope = await job();
  await expect(
    use(scope, 'folder_write', { path: 'src/a.ts', text: 'one\ntwo\n' }),
  ).resolves.toEqual({ written: 'src/a.ts', new: true });
  await use(scope, 'folder_edit', { path: 'src/a.ts', old: 'two', new: '$& three' });
  expect(await readFile(file('src/a.ts'), 'utf8')).toBe('one\n$& three\n');
  expect(await use(scope, 'folder_read', { path: 'src/a.ts', from: 2 })).toEqual({
    text: '$& three\n',
  });
  expect(await use(scope, 'folder_search', { text: 'THREE', files: '*.ts' })).toEqual({
    found: [{ file: 'src/a.ts', line: 2, text: '$& three' }],
  });
  await use(scope, 'folder_move', { path: 'src/a.ts', to: 'b.ts' });
  expect(await use(scope, 'folder_list', {})).toEqual({
    folder: folder.path,
    files: ['b.ts', 'src/'],
  });
  await expect(use(scope, 'folder_read', { path: 'src/a.ts' })).rejects.toMatchObject({
    code: 'not_found',
  });
  await allowed(scope, 'folder_delete', { path: 'b.ts' });
  await expect(stat(file('b.ts'))).rejects.toThrow();
});

test('an agent never replaces what it has not read, or a passage that is not clear', async () => {
  await give();
  await writeFile(file('a.txt'), 'same same');
  const scope = await job();
  const write = () => use(scope, 'folder_write', { path: 'a.txt', text: 'mine' });
  await expect(write()).rejects.toThrow('Read it first');
  await use(scope, 'folder_read', { path: 'a.txt' });
  await writeFile(file('a.txt'), 'someone else wrote same same');
  await expect(write()).rejects.toThrow('Read it first');
  const edit = (more: object) =>
    use(scope, 'folder_edit', { path: 'a.txt', old: 'same', new: 'x', ...more });
  await expect(edit({})).rejects.toThrow('2 times');
  await expect(edit({ old: 'Same' })).rejects.toThrow('not in the file');
  await edit({ all: true });
  expect(await readFile(file('a.txt'), 'utf8')).toBe('someone else wrote x x');
  await expect(use(scope, 'folder_move', { path: 'a.txt', to: 'a.txt' })).rejects.toThrow('there');
  // The same call again does nothing more, even if the file has changed since.
  await use(scope, 'folder_write', { path: 'new', text: '1' }, 'same-call');
  await writeFile(file('new'), '2');
  await use(scope, 'folder_write', { path: 'new', text: '1' }, 'same-call');
  expect(await readFile(file('new'), 'utf8')).toBe('2');
});

test('line ends, a mark at the start and the mode of a file stay as they were', async () => {
  await give();
  await writeFile(file('a.txt'), '\uFEFFone\r\ntwo\r\n', { mode: 0o755 });
  const scope = await job();
  expect(await use(scope, 'folder_read', { path: 'a.txt' })).toEqual({ text: 'one\ntwo\n' });
  await use(scope, 'folder_edit', { path: 'a.txt', old: 'one\ntwo', new: 'one\nand\ntwo' });
  expect(await readFile(file('a.txt'), 'utf8')).toBe('\uFEFFone\r\nand\r\ntwo\r\n');
  if (!windows) expect((await stat(file('a.txt'))).mode & 0o777).toBe(0o755);
  await writeFile(file('b.bin'), Buffer.from([1, 0, 2]));
  await expect(use(scope, 'folder_read', { path: 'b.bin' })).rejects.toThrow('not a text file');
});

test('a long file comes in parts', async () => {
  await give();
  const all = Array.from({ length: 9000 }, (_, index) => `line ${index + 1}`).join('\n');
  await writeFile(file('long.txt'), all);
  const scope = await job();
  let read = '';
  let from: Json | undefined = 1;
  while (from !== undefined) {
    const page: Record<string, Json> = await use(scope, 'folder_read', { path: 'long.txt', from });
    read += (read && '\n') + (page['text'] as string);
    from = page['next'];
  }
  expect(read).toBe(all);
});

test('nothing outside the folders can be reached', async () => {
  await give();
  await writeFile(join(root, 'other.txt'), 'private');
  await mkdir(join(root, 'work-2'));
  await symlink(root, file('way-out'), 'junction');
  await symlink(join(root, 'not-there-yet'), file('dangling'), 'junction');
  const scope = await job();
  const outside = [
    '../other.txt',
    join(root, 'other.txt'),
    'way-out/other.txt',
    'way-out/new.txt',
    'dangling',
    'dangling/new.txt',
    join(root, 'work-2/a.txt'),
    join(root, 'data/key'),
    homedir(),
  ];
  for (const path of outside) {
    for (const [tool, more] of [
      ['folder_read', {}],
      ['folder_list', {}],
      ['folder_write', { text: 'x' }],
      ['folder_edit', { old: 'private', new: 'x' }],
      ['folder_delete', {}],
    ] as const) {
      await expect(use(scope, tool, { path, ...more }), `${tool} ${path}`).rejects.toMatchObject({
        code: 'not_allowed',
      });
    }
  }
  await writeFile(file('a.txt'), 'x');
  await expect(use(scope, 'folder_move', { path: 'a.txt', to: '../b.txt' })).rejects.toThrow();
  await expect(use(scope, 'run_command', { command: 'echo', path: '..' })).rejects.toThrow();
  expect(await use(scope, 'folder_search', { text: 'private' })).toEqual({ found: [] });
  expect(await readFile(join(root, 'other.txt'), 'utf8')).toBe('private');
  expect(await runtime.rules.waiting(person())).toEqual([]);
});

test('a link put there after the person said yes is refused', async () => {
  await give({ access: 'ask' });
  await mkdir(file('in'));
  const scope = await job();
  const call = () => use(scope, 'folder_write', { path: 'in/a.txt', text: 'x' }, 'one');
  await expect(call()).rejects.toMatchObject({ code: 'needs_approval' });
  const [waiting] = await runtime.rules.waiting(person());
  await runtime.rules.answer(person(), waiting!.approvalId, 'allow');
  await rm(file('in'), { recursive: true });
  await symlink(root, file('in'), 'junction');
  await expect(call()).rejects.toMatchObject({ code: 'not_allowed' });
  await expect(stat(join(root, 'a.txt'))).rejects.toThrow();
});

test('only a person gives a folder, and never one with keys or everything', async () => {
  const scope = await job();
  const folder = { agentId, path: work, access: 'read', commands: false, trusted: false } as const;
  await expect(runtime.folders.save(scope, folder)).rejects.toMatchObject({ code: 'not_allowed' });
  const home = await realpath(homedir());
  for (const path of [home, dirname(home), root, join(root, 'data'), join(root, 'data/files')]) {
    await expect(give({ path }), path).rejects.toMatchObject({ code: 'invalid' });
  }
  await expect(give({ path: 'work' })).rejects.toThrow('whole path');
  await expect(give({ path: file('none') })).rejects.toMatchObject({ code: 'not_found' });
  const { id } = await give();
  await expect(runtime.folders.delete(scope, id)).rejects.toMatchObject({ code: 'not_allowed' });
  // Giving it again changes what is allowed.
  expect((await give({ access: 'read' })).id).toBe(id);
  expect(await runtime.folders.list(person())).toMatchObject([{ id, access: 'read' }]);
  await runtime.folders.delete(person(), id);
  expect(await tools(scope)).not.toContain('folder_read');
});

test('a folder inside another has its own limits', async () => {
  await mkdir(file('fixed'));
  await give();
  await give({ path: file('fixed'), access: 'read' });
  const scope = await job();
  await expect(use(scope, 'folder_write', { path: 'a', text: 'x' })).rejects.toThrow('whole path');
  await use(scope, 'folder_write', { path: file('a'), text: 'x' });
  await expect(use(scope, 'folder_write', { path: file('fixed/a'), text: 'x' })).rejects.toThrow(
    'only read',
  );
});

test('git looks after its own files, and files with passwords ask first', async () => {
  await give();
  await mkdir(file('.git'));
  await writeFile(file('.git/config'), 'x');
  await writeFile(file('.env'), 'TOKEN=1');
  const scope = await job();
  await expect(use(scope, 'folder_write', { path: '.git/hooks/a', text: '' })).rejects.toThrow(
    'Git',
  );
  expect(await use(scope, 'folder_search', { text: 'TOKEN' })).toEqual({ found: [] });
  // A rule for reading, or for everything, does not cover it.
  for (const effect of ['read', 'run'] as const) {
    await runtime.rules.save(person(), { agentId, action: { effect }, only: {}, answer: 'allow' });
  }
  expect(await allowed(scope, 'folder_read', { path: '.env' })).toEqual({ text: 'TOKEN=1' });
  expect(['a/.env.local', 'x.PEM', '.ssh/config', 'id_ed25519'].every(isSecret)).toBe(true);
  expect(['.env.example', 'environment.ts', 'keys.md'].some(isSecret)).toBe(false);
});

test('with "ask", each change waits for a yes, and what the person edits is done', async () => {
  await give({ access: 'ask' });
  const scope = await job();
  const path = file('a.txt');
  await allowed(scope, 'folder_write', { path: 'a.txt', text: 'x' }, { path, text: 'edited' });
  expect(await readFile(path, 'utf8')).toBe('edited');
  // An edited path is still held to the folders.
  await expect(
    allowed(scope, 'folder_write', { path: 'b', text: 'x' }, { path: join(root, 'b'), text: 'x' }),
  ).rejects.toMatchObject({ code: 'not_allowed' });
});

test('a rule allows only the exact command, in the same place', async () => {
  await give();
  await mkdir(file('sub'));
  const scope = await job();
  await runtime.rules.save(person(), {
    agentId: 'every',
    action: { effect: 'run' },
    only: {},
    answer: 'allow',
  });
  await expect(use(scope, 'run_command', { command: 'echo hi' })).rejects.toMatchObject({
    code: 'needs_approval',
  });
  const [waiting] = await runtime.rules.waiting(person());
  expect(waiting!.suggested).toHaveLength(1);
  const [{ text, ...keep }] = waiting!.suggested as [{ text: string; agentId: string }];
  expect(text).toBe(`Ana may run commands in ${work}, only "echo hi"`);
  await runtime.rules.answer(person(), waiting!.approvalId, 'allow', keep as never);
  expect(await use(scope, 'run_command', { command: 'echo hi' })).toMatchObject({ exit: 0 });
  for (const input of [
    { command: 'echo  hi' },
    { command: 'echo hi && echo there' },
    { command: 'echo hi', path: 'sub' },
  ]) {
    await expect(use(scope, 'run_command', input)).rejects.toMatchObject({
      code: 'needs_approval',
    });
  }
  await expect(use(scope, 'run_command', { command: 'echo a\u202Eb' })).rejects.toThrow('seen');
});

test('a refused command does not run', async () => {
  await give();
  const scope = await job();
  const command = 'echo x > made.txt';
  const call = () => use(scope, 'run_command', { command }, 'refused');
  await expect(call()).rejects.toMatchObject({ code: 'needs_approval' });
  const [waiting] = await runtime.rules.waiting(person());
  await runtime.rules.answer(person(), waiting!.approvalId, 'deny');
  await expect(call()).rejects.toMatchObject({ code: 'not_allowed' });
  await expect(use(scope, 'run_command', { command })).rejects.toMatchObject({
    code: 'needs_approval',
  });
  await expect(stat(file('made.txt'))).rejects.toThrow();
});

/** A command for Node.js, which is on every computer this runs on. */
const node = (code: string) => `"${process.execPath}" -e "${code}"`;

test('a command gives its exit and output, sees no keys, and long output is cut', async () => {
  process.env['NETRO_TEST_SECRET'] = 'very-secret';
  await give();
  const scope = await job();
  const command = node(
    "console.log(process.cwd(), process.env.NETRO_TEST_SECRET);console.log('x'.repeat(200000));console.log('last');process.exitCode=3",
  );
  const result = await allowed(scope, 'run_command', { command });
  const problem = await allowed(scope, 'run_command', { command: node("console.error('oh')") });
  expect(problem['output']).toBe('oh\n');
  delete process.env['NETRO_TEST_SECRET'];
  expect(result['exit']).toBe(3);
  const output = result['output'] as string;
  expect(output).toContain(`${work} undefined`);
  expect(output).toMatch(/characters left out here/);
  expect(output.endsWith('last\n')).toBe(true);
  expect(output.length).toBeLessThan(60_000);
});

test('a command ends with everything it started: when it is late, stopped or paused', async () => {
  await give();
  const scope = await job();
  const command = node("setInterval(()=>require('fs').appendFileSync('alive','x'),50)");
  const late = await allowed(scope, 'run_command', { command, seconds: 1 });
  expect(late['stopped']).toContain('longer than 1 seconds');
  const stopped = async (stop: () => unknown) => {
    await rm(file('alive'), { force: true });
    const running = allowed(scope, 'run_command', { command });
    await expect.poll(() => stat(file('alive')).catch(() => undefined)).toBeDefined();
    stop();
    expect((await running)['stopped']).toContain('stopped');
    const { size } = await stat(file('alive'));
    await new Promise((done) => setTimeout(done, 300));
    expect((await stat(file('alive'))).size).toBe(size);
  };
  await stopped(() => runtime.folders.stop(scope.jobId!));
  await stopped(() => runtime.folders.stopAll());
});

test.skipIf(windows)('what a command leaves running is ended with it', async () => {
  await give();
  const scope = await job();
  const code = "setInterval(()=>require('fs').appendFileSync('alive','x'),50)";
  await allowed(scope, 'run_command', { command: `${node(code)} & sleep 0.5; echo done` });
  const { size } = await stat(file('alive'));
  await new Promise((done) => setTimeout(done, 300));
  expect((await stat(file('alive'))).size).toBe(size);
});

test('what an untrusted folder holds goes to the reader first', async () => {
  const scope = await job();
  const untrusted = async () => {
    const all = await (await gateways()).toolsFor(scope);
    return all.filter((tool) => tool.untrusted).map(({ name }) => name);
  };
  await give();
  expect(await untrusted()).toEqual([]);
  await give({ trusted: false });
  expect(await untrusted()).toEqual(['folder_list', 'folder_search', 'folder_read', 'run_command']);
});

test('commands run in the sandbox of the product, and outside of it only with a yes for that', async () => {
  const { packages } = (runtime as unknown as { options: { packages: PluginPackage[] } }).options;
  await stopRuntime(runtime);
  let works = true;
  const wrapped: string[] = [];
  runtime = await startRuntime({
    folder: testFolder(join(root, 'data')),
    packages,
    product: {
      sandbox: {
        about: async () => (works ? 'It reaches no sites.' : undefined),
        async wrap({ command, folder }) {
          if (command === 'echo broken') throw new Error('No sandbox.');
          wrapped.push(`${command} in ${folder}`);
          return {
            command: 'echo inside',
            end: async (output) => (output.includes('inside') ? 'Kept from a site.' : undefined),
          };
        },
      },
    },
  });
  await give();
  const scope = await job();
  const infos = await (await gateways()).toolsFor(scope);
  const shown = infos.find(({ name }) => name === 'run_command')!;
  expect(shown.description).toContain('It reaches no sites.');
  expect(JSON.stringify(shown.input)).toContain('outside');

  // The person sees the command itself, and "always" is for it in the sandbox.
  const id = 'inside';
  const waits = { code: 'needs_approval' };
  await expect(use(scope, 'run_command', { command: 'echo hi' }, id)).rejects.toMatchObject(waits);
  const [first] = await runtime.rules.waiting(person());
  expect(first!.action.details).toMatchObject({ command: 'echo hi', outside: false });
  const [{ text: _, ...keep }] = first!.suggested as [{ text: string }];
  await runtime.rules.answer(person(), first!.approvalId, 'allow', keep as never);
  const result = await use(scope, 'run_command', { command: 'echo hi' }, id);
  expect(result).toMatchObject({ command: 'echo hi', exit: 0, sandbox: 'Kept from a site.' });
  expect(result['output']).toContain('inside');
  expect(wrapped).toEqual([`echo hi in ${work}`]);

  // Outside of it, that rule does not count, and neither does it once the sandbox stops working.
  const outside = { command: 'echo hi', outside: true };
  await expect(use(scope, 'run_command', outside)).rejects.toMatchObject(waits);
  const [second] = await runtime.rules.waiting(person());
  expect(second!.action.summary).toContain('outside the sandbox');
  expect(second!.action.details).toMatchObject({ outside: true });
  await runtime.rules.answer(person(), second!.approvalId, 'deny');
  const out = await allowed(scope, 'run_command', { command: 'echo out', outside: true });
  expect(out['output']).toContain('out');
  works = false;
  await expect(use(scope, 'run_command', { command: 'echo hi' })).rejects.toMatchObject(waits);
  const [third] = await runtime.rules.waiting(person());
  await runtime.rules.answer(person(), third!.approvalId, 'deny');
  expect(wrapped).toHaveLength(1);

  // A command that cannot be put into the sandbox is not run.
  works = true;
  await expect(allowed(scope, 'run_command', { command: 'echo broken' })).rejects.toBeDefined();
});
