import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import {
  link,
  mkdir,
  open,
  readdir,
  realpath,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
} from 'node:fs/promises';
import { dirname, join, matchesGlob, relative, sep } from 'node:path';
import {
  type Action,
  type AgentFolder,
  type Gateways,
  type Id,
  type Json,
  PluginFailure,
  type Scope,
  type ToolCall,
  type ToolInfo,
} from '@netro-runtime/contracts';
import type { ActivityLog } from '../data/activity.js';
import type { Database } from '../data/database.js';
import { jobFor } from './chat-files.js';
import { Commands, type CommandSandbox } from './commands.js';
import { choosable, isGit, isSecret, locate, type Place } from './folder-paths.js';
import type { Gate } from './gate.js';
import type { Scopes } from './scopes.js';

export interface FoldersOptions {
  db: Database;
  scopes: Scopes;
  activity: ActivityLog;
  gate: () => Gate;
  /** The runtime's own data, which no agent ever reaches. */
  own: string;
  /** Where commands run, if the product has one. */
  sandbox?: CommandSandbox;
}

/** What the actions here are called in rules and in the history. */
export const foldersId = 'folders';

const words: Record<string, string> = {
  folder_list: 'list files',
  folder_search: 'search files',
  folder_read: 'read files',
  folder_write: 'write files',
  folder_edit: 'change files',
  folder_move: 'move files',
  folder_delete: 'delete files',
  run_command: 'run commands',
};

const largest = 5_000_000;
const longest = 1_000_000;
const pageLength = 40_000;
const mostListed = 500;
const mostHits = 100;
const mostSearched = 20_000;
const patience = 15_000;
const usualSeconds = 120;
/** Less than a tool call may take. */
const mostSeconds = 540;
const skipped = new Set(['.git', 'node_modules']);

const invalid = (message: string) => new PluginFailure('invalid', message);
const missing = (path: string) => new PluginFailure('not_found', `There is no ${path}.`);
const text = (description: string) => ({ type: 'string', description });
const number = (description: string) => ({ type: 'integer', description });

const changing = ['folder_write', 'folder_edit', 'folder_move', 'folder_delete'];

function toolInfos(folders: AgentFolder[], sandbox?: string): ToolInfo[] {
  const places = folders.map(({ path }) => path).join(', ');
  const untrusted = folders.some(({ trusted }) => !trusted);
  const about =
    folders.length > 1
      ? 'The whole path, in one of the folders.'
      : 'The path, from the folder or the whole one.';
  const asks = folders.some(({ access }) => access === 'ask')
    ? ' The user may be asked first.'
    : '';
  const make = (
    name: string,
    effect: ToolInfo['effect'] & string,
    description: string,
    properties: Record<string, Json>,
    required: string[],
  ): ToolInfo => ({
    name,
    description,
    input: { type: 'object', properties, required },
    effect,
    ...(untrusted && !changing.includes(name) && { untrusted }),
  });
  const tools = [
    make(
      'folder_list',
      'read',
      `Lists what is in a folder on the user's computer. You may use: ${places}. A name that ends in "/" is a folder.`,
      { path: text(`${about} Leave out for the first folder.`) },
      [],
    ),
    make(
      'folder_search',
      'read',
      'Finds text in the files of a folder, and gives the files and lines. Capitals do not matter.',
      {
        text: text('The exact text to find. Leave out to find files by name only.'),
        files: text('Only files like this, such as "*.ts" or "src/**/*.md".'),
        path: text(`Where to look. ${about}`),
      },
      [],
    ),
    make(
      'folder_read',
      'read',
      'Reads a text file from a folder. A long one comes in parts.',
      { path: text(about), from: number('The line to start at, from "next" or a search.') },
      ['path'],
    ),
  ];
  if (folders.some(({ access }) => access !== 'read')) {
    tools.push(
      make(
        'folder_write',
        'change',
        `Makes a text file in a folder, or replaces all of one. Read one that is there first. To change part of a file, use folder_edit.${asks}`,
        { path: text(about), text: text('Everything in the file.') },
        ['path', 'text'],
      ),
      make(
        'folder_edit',
        'change',
        `Changes one passage of a text file in a folder.${asks}`,
        {
          path: text(about),
          old: text(
            'The passage to replace, exactly as it is, with its spaces. It must be there only once, so take enough of what is around it.',
          ),
          new: text('What to put in its place.'),
          all: { type: 'boolean', description: 'Replace it everywhere in the file.' },
        },
        ['path', 'old', 'new'],
      ),
      make(
        'folder_move',
        'change',
        `Moves or renames a file.${asks}`,
        { path: text(about), to: text('Its new path. Nothing may be there yet.') },
        ['path', 'to'],
      ),
      make(
        'folder_delete',
        'erase',
        'Deletes a file or an empty folder for good. The user is asked first.',
        { path: text(about) },
        ['path'],
      ),
    );
  }
  const shells = folders.filter(({ commands }) => commands).map(({ path }) => path);
  if (shells.length > 0) {
    const shell = process.platform === 'win32' ? 'cmd.exe on Windows' : `sh on ${process.platform}`;
    tools.push(
      make(
        'run_command',
        'run',
        `Runs a command with ${shell}, in: ${shells.join(', ')}. The user is asked first, unless they allowed exactly this command before, so keep to one plain command. Nobody can type an answer to it, and it is ended when it is done or takes too long.${sandbox === undefined ? '' : ` It runs in a sandbox. ${sandbox}`}`,
        {
          command: text('The command.'),
          path: text(`The folder to run it in. Leave out for the first one.`),
          seconds: number(
            `How long it may take. ${usualSeconds} if left out, and at most ${mostSeconds}.`,
          ),
          ...(sandbox !== undefined && {
            outside: {
              type: 'boolean',
              description:
                'Run it without the sandbox. Only if it cannot work inside. The user is asked about this on its own.',
            },
          }),
        },
        ['command'],
      ),
    );
  }
  return tools;
}

type Given = Record<string, unknown>;

/** One thing to do: what a person is asked, and how it is done. */
interface Plan {
  effect: Action['effect'];
  summary: string;
  places: Place[];
  details: Record<string, Json>;
  command?: string;
  run(details: Given): Promise<Json>;
}

/**
 * Folders on the computer that a person lets an agent use, and the tools for them. The core offers
 * the tools itself, so they work with every framework, and no plugin can reach further than this.
 */
export class Folders {
  private readonly commands = new Commands();

  constructor(private readonly options: FoldersOptions) {}

  /** What a rule about folders says. */
  words = (id: string, tool: string) =>
    id === foldersId ? (words[tool] ?? 'use folders') : undefined;

  async list(scope: Scope, agentId?: Id): Promise<AgentFolder[]> {
    const { workspaceId } = this.options.scopes.check(scope);
    let query = this.options.db
      .selectFrom('folders')
      .select(['id', 'agentId', 'path', 'access', 'commands', 'trusted'])
      .where('workspaceId', '=', workspaceId)
      .orderBy('at');
    if (agentId !== undefined) query = query.where('agentId', '=', agentId);
    const rows = await query.execute();
    return rows.map((row) => ({
      ...row,
      commands: row.commands === 1,
      trusted: row.trusted === 1,
    }));
  }

  /** Lets an agent use a folder, or changes what it may do there. Only for a person. */
  async save(scope: Scope, given: Omit<AgentFolder, 'id'>): Promise<AgentFolder> {
    const workspaceId = this.person(scope);
    const { agentId, access, commands, trusted } = given;
    if (!['read', 'ask', 'change'].includes(access)) throw invalid('Choose what the agent may do.');
    const path = await choosable(given.path, await this.own());
    if (!(await stat(path)).isDirectory()) throw invalid('That is not a folder.');
    const change = { access, commands: commands ? 1 : 0, trusted: trusted ? 1 : 0 };
    const { id } = await this.options.db
      .insertInto('folders')
      .values({
        workspaceId,
        id: randomUUID(),
        agentId,
        path,
        ...change,
        at: new Date().toISOString(),
      })
      .onConflict((conflict) =>
        conflict.columns(['workspaceId', 'agentId', 'path']).doUpdateSet(change),
      )
      .returning('id')
      .executeTakeFirstOrThrow();
    await this.note(scope, 'folder.given', `Let an agent use ${path}`);
    return { id, agentId, path, access, commands, trusted };
  }

  /** Takes a folder away from an agent. Only for a person. */
  async delete(scope: Scope, id: Id): Promise<void> {
    const workspaceId = this.person(scope);
    const gone = await this.options.db
      .deleteFrom('folders')
      .where((is) => is.and({ workspaceId, id }))
      .returning('path')
      .executeTakeFirst();
    if (gone) await this.note(scope, 'folder.taken', `Took ${gone.path} away from an agent`);
  }

  /** An agent's own gateways, with these tools beside them. */
  beside(gateways: Gateways): Gateways {
    return {
      ...gateways,
      toolsFor: async (scope) => {
        const others = await gateways.toolsFor(scope);
        const { folders } = await this.usable(scope);
        if (folders.length === 0) return others;
        const sandbox = await this.options.sandbox?.about();
        return [...toolInfos(folders, sandbox), ...others.filter(({ name }) => !(name in words))];
      },
      call: async (scope, call) => {
        if (!(call.tool in words)) return gateways.call(scope, call);
        const { folders, jobId } = await this.usable(scope);
        if (jobId === undefined || folders.length === 0) return gateways.call(scope, call);
        return this.call(scope, folders, jobId, call);
      },
    };
  }

  /** Ends the commands that a job runs. */
  stop(jobId: Id): void {
    this.commands.stop(jobId);
  }

  stopAll(): void {
    this.commands.stopAll();
  }

  async forgetReads(before: string): Promise<void> {
    await this.options.db.deleteFrom('folderReads').where('at', '<', before).execute();
  }

  private async usable(scope: Scope): Promise<{ folders: AgentFolder[]; jobId?: Id }> {
    const job = await jobFor(this.options, scope);
    if (!job || scope.agentId !== job.agentId) return { folders: [] };
    return { folders: await this.list(scope, job.agentId), jobId: job.id };
  }

  private async call(
    scope: Scope,
    folders: AgentFolder[],
    jobId: Id,
    { id: callId, tool, input }: ToolCall,
  ): Promise<Json> {
    const given = (typeof input === 'object' && input !== null ? input : {}) as Given;
    const plan = await this.plan(scope, folders, jobId, tool, given);
    const { details, places, command } = plan;
    const secret = places.filter(({ path }) => isSecret(path)).map(({ path }) => path);
    // The place it runs in is named too, as the same command can do something else elsewhere.
    const targets = new Set(places.map(({ folder }) => folder.path));
    if (command !== undefined) targets.add(places[0]!.path);
    const action: Action = {
      name: `${foldersId}.${tool}`,
      effect: secret.length > 0 && plan.effect !== 'erase' ? 'run' : plan.effect,
      summary: plan.summary,
      details,
      targets: {
        folder: [...targets],
        ...(secret.length > 0 && { secret }),
        ...(command !== undefined && { command: [command] }),
      },
    };
    return this.options.gate().act(foldersId, scope, callId, action, async (now) => {
      try {
        return await plan.run(now as Given);
      } catch (error) {
        throw readableError(error);
      }
    });
  }

  private async plan(
    scope: Scope,
    folders: AgentFolder[],
    jobId: Id,
    tool: string,
    given: Given,
  ): Promise<Plan> {
    const { workspaceId } = scope;
    const own = await this.own();
    const at = (path: string) => locate(folders, own, path);
    const first = await at(optional(given, 'path') ?? folders[0]!.path);
    /** Where it is now. A link may have been put there since, and the person did not see that. */
    const again = async (details: Given, name = 'path', planned = first) => {
      const asked = required(details, name);
      const now = await locate(await this.list(scope, scope.agentId), own, asked);
      if (asked === planned.path && now.path !== planned.path) {
        throw new PluginFailure('not_allowed', 'That path leads somewhere else now.');
      }
      if (asked !== planned.path && isSecret(now.path) && !isSecret(planned.path)) {
        throw new PluginFailure('not_allowed', 'That file usually holds passwords or keys.');
      }
      return now;
    };
    const change = async (details: Given, name = 'path', planned = first) => {
      const place = await again(details, name, planned);
      mayChange(place);
      return place;
    };
    const name = (place: Place) => shown(folders, place);
    const effect = (place: Place) => (place.folder.access === 'ask' ? 'run' : 'change');

    switch (tool) {
      case 'folder_list':
        return {
          effect: 'read',
          summary: `List ${name(first)}`,
          places: [first],
          details: { path: first.path },
          run: async (details) => listed(await again(details)),
        };
      case 'folder_search': {
        const wanted = optional(given, 'text') ?? '';
        const files = optional(given, 'files') ?? '';
        if (wanted === '' && files === '') throw invalid('Give "text" or "files".');
        const about = wanted === '' ? files : `"${wanted.slice(0, 100)}"`;
        return {
          effect: 'read',
          summary: `Search ${name(first)} for ${about}`,
          places: [first],
          details: { path: first.path, text: wanted, files },
          run: async (details) =>
            search(folders, await again(details), {
              text: optional(details, 'text') ?? '',
              files: optional(details, 'files') ?? '',
            }),
        };
      }
      case 'folder_read': {
        required(given, 'path');
        return {
          effect: 'read',
          summary: `Read ${name(first)}`,
          places: [first],
          details: { path: first.path, from: whole(given['from'], 1) },
          run: async (details) => {
            const place = await again(details);
            const bytes = await content(place.path);
            const page = pageOf(textOf(bytes).text, whole(details['from'], 1));
            await this.remember(workspaceId, jobId, place.path, bytes);
            return page;
          },
        };
      }
      case 'folder_write': {
        required(given, 'path');
        mayChange(first);
        return {
          effect: effect(first),
          summary: `Write ${name(first)}`,
          places: [first],
          details: { path: first.path, text: required(given, 'text', true) },
          run: async (details) => {
            const { path } = await change(details);
            const before = await content(path).catch((error: NodeJS.ErrnoException) => {
              if (error.code === 'ENOENT') return undefined;
              throw error;
            });
            if (before && (await this.lastRead(workspaceId, jobId, path)) !== hash(before)) {
              throw invalid(
                'That file is there already, and is not as you last read it. Read it first.',
              );
            }
            const { crlf, bom } = before ? textOf(before) : { crlf: false, bom: false };
            const after = bytesOf(required(details, 'text', true), crlf, bom);
            await put(path, after, before);
            await this.remember(workspaceId, jobId, path, after);
            return { written: name({ ...first, path }), new: before === undefined };
          },
        };
      }
      case 'folder_edit': {
        required(given, 'path');
        mayChange(first);
        return {
          effect: effect(first),
          summary: `Change ${name(first)}`,
          places: [first],
          details: {
            path: first.path,
            old: required(given, 'old'),
            new: required(given, 'new', true),
            all: given['all'] === true,
          },
          run: async (details) => {
            const { path } = await change(details);
            const before = await content(path);
            const { text, crlf, bom } = textOf(before);
            const old = lines(required(details, 'old'), crlf);
            const parts = text.split(old);
            const times = parts.length - 1;
            if (times === 0) {
              throw invalid('The old passage is not in the file exactly like that. Read it again.');
            }
            if (times > 1 && details['all'] !== true) {
              throw invalid(
                `The old passage is there ${times} times. Take more of what is around it.`,
              );
            }
            const now = parts.join(lines(required(details, 'new', true), crlf));
            const after = bytesOf(now, crlf, bom);
            await put(path, after, before);
            // It has still not seen what someone else changed elsewhere in the file.
            if ((await this.lastRead(workspaceId, jobId, path)) === hash(before)) {
              await this.remember(workspaceId, jobId, path, after);
            }
            return { changed: name({ ...first, path }), times };
          },
        };
      }
      case 'folder_move': {
        required(given, 'path');
        const to = await at(required(given, 'to'));
        for (const place of [first, to]) mayChange(place);
        const asks = [first, to].some((place) => effect(place) === 'run');
        return {
          effect: asks ? 'run' : 'change',
          summary: `Move ${name(first)} to ${name(to)}`,
          places: [first, to],
          details: { path: first.path, to: to.path },
          run: async (details) => {
            const from = await change(details);
            const target = await change(details, 'to', to);
            if (!(await stat(from.path)).isFile()) throw invalid('Only files can be moved.');
            await mkdir(dirname(target.path), { recursive: true });
            await moveNew(from.path, target.path);
            return { moved: name(from), to: name(target) };
          },
        };
      }
      case 'folder_delete':
        required(given, 'path');
        mayChange(first);
        return {
          effect: 'erase',
          summary: `Delete ${name(first)} for good`,
          places: [first],
          details: { path: first.path },
          run: async (details) => {
            const place = await change(details);
            if ((await stat(place.path)).isDirectory()) await rmdir(place.path);
            else await unlink(place.path);
            return { deleted: name(place) };
          },
        };
      default: {
        const command = required(given, 'command').trim();
        plainCommand(command);
        const shell =
          given['path'] === undefined
            ? folders.find(({ commands }) => commands)
            : first.folder.commands && first.folder;
        if (!shell) throw noCommands();
        const place = given['path'] === undefined ? { folder: shell, path: shell.path } : first;
        const seconds = Math.min(whole(given['seconds'], usualSeconds), mostSeconds);
        const { sandbox } = this.options;
        // With a sandbox, a person always sees whether a command runs in it.
        const outside =
          sandbox && (given['outside'] === true || (await sandbox.about()) === undefined);
        return {
          effect: 'run',
          summary: `Run "${command}" in ${place.path}${outside ? ', outside the sandbox' : ''}`,
          places: [place],
          details: { command, path: place.path, seconds, ...(sandbox && { outside: outside! }) },
          // So a rule for a command in the sandbox is not one for the same command outside of it.
          command: outside ? `${command} (outside the sandbox)` : command,
          run: async (details) => {
            const now = await again(details, 'path', place);
            if (!now.folder.commands) throw noCommands();
            if (!(await stat(now.path)).isDirectory()) throw invalid('That is not a folder.');
            const wanted = required(details, 'command');
            plainCommand(wanted);
            return this.commands.run(jobId, {
              command: wanted,
              folder: now.path,
              seconds: Math.min(whole(details['seconds'], usualSeconds), mostSeconds),
              ...(sandbox && !outside && { sandbox }),
            });
          },
        };
      }
    }
  }

  private async lastRead(workspaceId: Id, jobId: Id, path: string): Promise<string | undefined> {
    const row = await this.options.db
      .selectFrom('folderReads')
      .select('hash')
      .where((is) => is.and({ workspaceId, jobId, path }))
      .executeTakeFirst();
    return row?.hash;
  }

  private async remember(workspaceId: Id, jobId: Id, path: string, bytes: Buffer): Promise<void> {
    const now = { hash: hash(bytes), at: new Date().toISOString() };
    await this.options.db
      .insertInto('folderReads')
      .values({ workspaceId, jobId, path, ...now })
      .onConflict((conflict) => conflict.columns(['workspaceId', 'jobId', 'path']).doUpdateSet(now))
      .execute();
  }

  private own = (): Promise<string> => realpath(this.options.own);

  private person(scope: Scope): Id {
    const { workspaceId, userId } = this.options.scopes.check(scope);
    if (userId === undefined) {
      throw new PluginFailure('not_allowed', 'Only you can say which folders an agent uses.');
    }
    return workspaceId;
  }

  private async note(scope: Scope, action: string, summary: string): Promise<void> {
    const userId = scope.userId!;
    await this.options.activity.add(scope, {
      by: { type: 'user', id: userId },
      action,
      summary,
      result: 'done',
      decidedBy: { userId },
    });
  }
}

const noCommands = () =>
  new PluginFailure('not_allowed', 'This agent may not run commands in that folder.');

function mayChange({ folder, path }: Place): void {
  if (folder.access === 'read') {
    throw new PluginFailure('not_allowed', 'This agent may only read in that folder.');
  }
  if (path === folder.path) throw invalid('That is the folder itself.');
  if (isGit(folder.path, path)) {
    throw new PluginFailure('not_allowed', 'Git looks after the files in ".git" itself.');
  }
}

/** A person has to see all of what they allow. */
function plainCommand(command: string): void {
  if (/[^\P{Cc}\n\t]|\p{Cf}/u.test(command)) {
    throw invalid('Leave out characters that cannot be seen.');
  }
}

function optional(given: Given, name: string): string | undefined {
  const value = given[name];
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw invalid(`"${name}" has to be text.`);
  return value;
}

function required(given: Given, name: string, mayBeEmpty = false): string {
  const value = given[name];
  if (typeof value !== 'string' || (value === '' && !mayBeEmpty)) throw invalid(`Give "${name}".`);
  if (value.length > longest) throw invalid(`"${name}" is too long.`);
  return value;
}

const whole = (value: unknown, otherwise: number) =>
  Math.max(1, Math.trunc(Number(value ?? otherwise)) || otherwise);

/** From the folder, if there is only one. Always with "/", as models write it. */
function shown(folders: AgentFolder[], { folder, path }: Place): string {
  if (folders.length > 1 || path === folder.path) return path;
  return relative(folder.path, path).split(sep).join('/');
}

const hash = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

async function content(path: string): Promise<Buffer> {
  // Not through a link that was put there just now.
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const found = await file.stat();
    if (!found.isFile()) throw invalid('That is not a file.');
    if (found.size > largest) throw invalid('That file is too large to read.');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

/** Models write "\n", so a file with only Windows line ends is shown and matched that way. */
function textOf(bytes: Buffer): { text: string; crlf: boolean; bom: boolean } {
  let text: string;
  try {
    if (bytes.includes(0)) throw new Error('Not text');
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw invalid('That is not a text file.');
  }
  const bom = text.startsWith('\uFEFF');
  if (bom) text = text.slice(1);
  const crlf = text.includes('\r\n') && !/(?<!\r)\n/.test(text);
  return { text: lines(text, crlf), crlf, bom };
}

const lines = (text: string, crlf: boolean) => (crlf ? text.replaceAll('\r\n', '\n') : text);

function bytesOf(text: string, crlf: boolean, bom: boolean): Buffer {
  const own = crlf ? lines(text, true).replaceAll('\n', '\r\n') : text;
  return Buffer.from((bom ? '\uFEFF' : '') + own);
}

function pageOf(text: string, from: number): Json {
  const all = text.split('\n');
  if (from > all.length) throw invalid(`The file has ${all.length} lines.`);
  let to = from - 1;
  let length = 0;
  while (to < all.length && length + all[to]!.length < pageLength) length += all[to++]!.length + 1;
  if (to === from - 1) {
    // One line that is longer than a page, as in files made by a program.
    const part = all[to]!.slice(0, pageLength);
    return {
      text: part,
      cut: 'This line is longer.',
      ...(from < all.length && { next: from + 1 }),
    };
  }
  return { text: all.slice(from - 1, to).join('\n'), ...(to < all.length && { next: to + 1 }) };
}

/** Puts a file in place in one step, so that a power cut never leaves half of it. */
async function put(path: string, bytes: Buffer, before: Buffer | undefined): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const unfinished = join(dirname(path), `.${randomUUID()}.part`);
  try {
    const mode = before && (await stat(path)).mode & 0o777;
    const file = await open(unfinished, 'wx', mode ?? 0o666);
    try {
      if (mode !== undefined) await file.chmod(mode);
      await file.writeFile(bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    if (before) {
      if (hash(await content(path)) !== hash(before)) {
        throw invalid('Someone changed that file just now. Read it again.');
      }
      await rename(unfinished, path);
    } else await moveNew(unfinished, path);
  } finally {
    await rm(unfinished, { force: true });
  }
}

/** Moves a file to where nothing is yet. A plain rename would replace what someone just made. */
async function moveNew(from: string, to: string): Promise<void> {
  try {
    await link(from, to);
    await unlink(from);
    return;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'EEXIST') throw invalid('Something is there already.');
    // Some disks, such as USB sticks, have no links.
    if (code === 'ENOENT') throw error;
  }
  if (await stat(to).catch(() => undefined)) throw invalid('Something is there already.');
  await rename(from, to);
}

async function listed({ path }: Place): Promise<Json> {
  const items = await readdir(path, { withFileTypes: true });
  const names = items
    .map((item) => (item.isDirectory() ? `${item.name}/` : item.name))
    .sort((a, b) => a.localeCompare(b));
  return {
    folder: path,
    files: names.slice(0, mostListed),
    ...(names.length > mostListed && { more: names.length - mostListed }),
  };
}

/** Looks through files one by one. Links are not followed, and files with passwords are left out. */
async function search(
  folders: AgentFolder[],
  { folder, path: start }: Place,
  wanted: { text: string; files: string },
): Promise<Json> {
  const text = wanted.text.toLowerCase();
  const until = Date.now() + patience;
  const hits: Json[] = [];
  let looked = 0;
  let more = false;
  const waiting = [start];
  if ((await stat(start)).isFile()) {
    waiting.pop();
    await look(start);
  }

  async function look(path: string): Promise<void> {
    if (isSecret(path)) return;
    const file = shown(folders, { folder, path });
    if (text === '') {
      hits.push({ file });
      return;
    }
    let found: string;
    try {
      found = textOf(await content(path)).text;
    } catch {
      // Not text, too large, or not ours to read.
      return;
    }
    if (!found.toLowerCase().includes(text)) return;
    for (const [index, line] of found.split('\n').entries()) {
      if (hits.length >= mostHits) return;
      const place = line.toLowerCase().indexOf(text);
      if (place === -1) continue;
      const from = Math.max(0, place - 100);
      hits.push({ file, line: index + 1, text: line.slice(from, from + 300).trim() });
    }
  }

  while (waiting.length > 0 && !more) {
    const at = waiting.shift()!;
    // One folder that cannot be opened does not hide the others.
    const items = await readdir(at, { withFileTypes: true }).catch(() => []);
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
      const path = join(at, item.name);
      if (item.isDirectory()) {
        if (!skipped.has(item.name)) waiting.push(path);
        continue;
      }
      if (!item.isFile() || !fits(relative(start, path), wanted.files)) continue;
      if (hits.length >= mostHits || ++looked > mostSearched || Date.now() > until) {
        more = true;
        break;
      }
      await look(path);
    }
  }
  return { found: hits, ...(more && { more: 'There is more. Look in one folder, or for less.' }) };
}

/** A pattern without a folder is for the name alone, wherever the file is. */
function fits(path: string, pattern: string): boolean {
  if (pattern === '') return true;
  const own = path.split(sep).join('/');
  return matchesGlob(pattern.includes('/') ? own : own.split('/').at(-1)!, pattern);
}

/** What the computer says about a file, in words that help the agent go on. */
function readableError(error: unknown): unknown {
  const { code, path } = error as NodeJS.ErrnoException;
  if (error instanceof PluginFailure || code === undefined) return error;
  const known: Record<string, string> = {
    EACCES: 'The computer does not allow that.',
    EPERM: 'The computer does not allow that.',
    EISDIR: 'That is a folder.',
    ENOTDIR: 'That is not a folder.',
    ENOTEMPTY: 'That folder is not empty.',
    ELOOP: 'That is a link.',
    ENOSPC: 'The disk is full.',
  };
  if (code === 'ENOENT') return missing(path ?? 'such file');
  return known[code] === undefined ? error : new PluginFailure('failed', known[code]);
}
