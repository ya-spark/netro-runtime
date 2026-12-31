import { type OtherGateway, otherGateways } from '@netro-gateway/core';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Action,
  type Agents,
  type Automation,
  type Channel,
  type Core,
  type Gateways,
  type Id,
  type Interfaces,
  type Json,
  type Manage,
  type Manifest,
  type Memory,
  type MemoryPlace,
  type Models,
  type Plugin,
  PluginFailure,
  type PluginForm,
  type PluginType,
  type Safety,
  type Scope,
  type Tools,
} from '@netro-runtime/contracts';
import { ActivityLog } from './data/activity.js';
import { type Database, openDatabase, type Steps } from './data/database.js';
import { type DataFolder, prepareFolder } from './data/folder.js';
import { type Log, openLog } from './data/log.js';
import { Secrets } from './data/secrets.js';
import type { PluginPackage } from './packages.js';
import { Plugins, type PluginStatus, type Services } from './plugins.js';
import { Recovery } from './recovery.js';
import { Replacer } from './replacer.js';
import { BackupService } from './services/backups.js';
import { ChatFiles } from './services/chat-files.js';
import { CoreChats, PluginChats } from './services/chats.js';
import { Connections } from './services/connections.js';
import { Questions } from './services/questions.js';
import { Costs } from './services/costs.js';
import { moveData } from './services/data-steps.js';
import { EventHub } from './services/events.js';
import { PluginFiles } from './services/files.js';
import type { CommandSandbox } from './services/commands.js';
import { Folders } from './services/folders.js';
import { Gate } from './services/gate.js';
import { Jobs } from './services/jobs.js';
import { Learner } from './services/learner.js';
import { Origins } from './services/origins.js';
import { Library } from './services/library.js';
import { Memories } from './services/memories.js';
import { Pause } from './services/pause.js';
import { Projects } from './services/projects.js';
import { Rules } from './services/rules.js';
import { Scopes } from './services/scopes.js';
import { Settings } from './services/settings.js';
import { Skills } from './services/skills.js';
import { PluginStore } from './services/store.js';
import { Trails } from './services/trails.js';
import type { Limits } from './supervisor.js';

const day = 24 * 60 * 60_000;
/** Long enough for any job that is still being tried again. */
const keepCalls = 30 * day;

/**
 * What a product built on the runtime adds to it. All of it is optional, and none of it can make a
 * permission looser.
 */
export interface Product {
  /** Database steps for tables that only the product uses. */
  steps?: Steps;
  /** What the agent of a scope is told about the person, and the rules they gave it. */
  profile?(scope: Scope): Promise<string>;
  /**
   * The only memories that the job of a scope may use, of those its agent has. With nothing given
   * back, all of them. It is for work that others can read, such as in a channel of a team, so
   * nothing sensitive and nothing about the person is used from them either.
   */
  memories?(scope: Scope): Promise<Id[] | undefined>;
  /** Says what goes in each memory of an agent, and which is the usual one for it. */
  describeMemories?(scope: Scope, places: MemoryPlace[]): Promise<MemoryPlace[]>;
  /** Puts the product's own tools beside those of the gateways. They go through the gate too. */
  beside?(gateways: Gateways): Gateways;
  /**
   * Stands around every tool call of an agent, also those of the runtime itself, such as for
   * folders. It can hide a tool, keep a copy before a change, or add a note to a result. The gate
   * is behind it, so it cannot make an action happen that is not allowed. A call that waits for a
   * person comes again with the same id once they answered.
   */
  around?(gateways: Gateways): Gateways;
  /** What one of those tools does, in the words of a permission rule. */
  toolWords?(id: string, tool: string): string | undefined;
  /** The names of document libraries, for the words of a rule. */
  libraries?(scope: Scope, ids: Id[]): Promise<string[]>;
  /**
   * Why an action may not be done now, or nothing if it may, such as in a mode that only reads.
   * It can only make things stricter: no permission rule and no approval gets past it. Asked at
   * each action, so a change counts from the next one.
   */
  forbid?(about: {
    scope: Scope;
    action: Action;
    /** Where the job is, if the action is part of one. */
    chatId?: Id;
    projectId?: Id;
  }): Promise<string | undefined>;
  /**
   * Runs the commands of agents in a sandbox. One that has to run outside of it is asked about on
   * its own, and a rule for a command in the sandbox does not count there.
   */
  sandbox?: CommandSandbox;
  /** What an agent may ask to change. Without it, every change is refused. */
  manage?: Pick<Manage, 'change' | 'pass'>;
  /**
   * Has each agent take one task at a time. New work waits on its list, unless the one before it
   * waits for a person.
   */
  oneAtATime?: boolean;
  /**
   * Whether it shows what `questions.waiting` has, which is what a service asks in the middle of a
   * call. Without it, the answer is no.
   */
  showsQuestions?: boolean;
  /** The gateways of others that can be added. Without it, all that Netro Gateway describes. */
  otherGateways?: OtherGateway[];
  /** Tells the person something that no job is about, such as that a backup failed. */
  tell?(text: string, key: string): Promise<void>;
  /** Checks the owner's password. Without it, what needs one cannot be done. */
  password?(typed: string): Promise<boolean>;
}

export interface NetroRuntimeOptions {
  folder: DataFolder;
  packages: PluginPackage[];
  limits?: Partial<Limits>;
  /** Milliseconds to wait for work under way before a plugin is replaced. */
  drain?: number;
  product?: Product;
}

/**
 * Runs agents: everything that plugins cannot safely do for themselves. It has no screens, no
 * sign-in and no agent of its own. A product adds those.
 */
export class NetroRuntime {
  readonly plugins: Plugins;
  readonly gate: Gate;
  readonly costs: Costs;
  readonly connections: Connections;
  /** What services ask during a call. */
  readonly questions: Questions;
  readonly rules: Rules;
  /** Adds and removes plugins. */
  readonly library: Library;
  readonly backups: BackupService;
  readonly skills: Skills;
  readonly learner: Learner;
  readonly origins: Origins;
  /** Which memories there are, and who uses them. */
  readonly memories: Memories;
  readonly chats: CoreChats;
  /** What belongs together, such as the chats and the memory of one piece of work. */
  readonly projects: Projects;
  readonly jobs: Jobs;
  /** The files the user adds. */
  readonly files: PluginFiles;
  /** The files that agents write in chats. */
  readonly chatFiles: ChatFiles;
  /** The folders on this computer that agents may use. */
  readonly folders: Folders;
  /** What each job did on the way to its answer. */
  readonly trails: Trails;
  readonly events: EventHub;
  readonly settings: Settings;
  readonly scopes: Scopes;
  readonly replacer: Replacer;
  readonly recovery: Recovery;
  private tidying: NodeJS.Timeout | undefined;
  private clock: NodeJS.Timeout | undefined;

  private constructor(
    private readonly options: NetroRuntimeOptions,
    readonly db: Database,
    readonly secrets: Secrets,
    readonly pause: Pause,
    readonly activity: ActivityLog,
    readonly log: Log,
  ) {
    const { product = {} } = options;
    this.scopes = new Scopes();
    const { scopes } = this;
    this.files = new PluginFiles(db, scopes, options.folder.files, 'core');
    this.chatFiles = new ChatFiles({ db, scopes, files: this.files, activity });
    this.folders = new Folders({
      db,
      scopes,
      activity,
      gate: () => this.gate,
      own: options.folder.root,
      ...(product.sandbox && { sandbox: product.sandbox }),
    });
    this.trails = new Trails({
      db,
      log,
      framework: () => this.plugins.use('framework'),
      clean: (text) => secrets.redactor.clean(text),
      fileOf: (workspaceId, callId) => this.chatFiles.byCall(workspaceId, callId),
      rested: (workspaceId, job) => this.jobs.rested(workspaceId, job),
    });
    this.projects = new Projects({
      db,
      scopes,
      forget: (scope, id) => this.memories.empty(scope, id),
    });
    this.chats = new CoreChats(db, scopes, async (scope, chatId) => {
      await this.chatFiles.forget(scope, chatId);
      await this.projects.release(scope, chatId);
    });
    this.events = new EventHub(scopes, log);
    this.settings = new Settings(db, scopes, secrets);
    this.gate = new Gate({
      db,
      scopes,
      activity,
      redactor: secrets.redactor,
      events: this.events,
      pause,
      safety: () => this.plugins.use('safety'),
      describe: (scope, rule) => this.rules.describe(scope, rule),
      ...(product.forbid && {
        forbid: async (scope: Scope, action: Action) =>
          product.forbid!({ scope, action, ...(await this.projects.around(scope)) }),
      }),
    });
    this.costs = new Costs(db, scopes);
    this.jobs = new Jobs({
      db,
      scopes,
      chats: this.chats,
      events: this.events,
      pause,
      log,
      trails: this.trails,
      goOn: (workspaceId, jobId) => this.costs.goOn(workspaceId, jobId),
      framework: () => this.plugins.use('framework'),
      oneAtATime: product.oneAtATime ?? false,
      halt: (jobId) => this.folders.stop(jobId),
      projects: this.projects,
    });
    this.memories = new Memories({
      db,
      scopes,
      plugins: () => this.plugins,
      projects: this.projects,
      ...(product.memories && { only: (scope) => product.memories!(scope) }),
      ...(product.describeMemories && {
        describe: (scope, places) => product.describeMemories!(scope, places),
      }),
    });
    this.backups = new BackupService({
      db,
      folder: options.folder,
      scopes,
      activity,
      tell: async (text, key) => product.tell?.(text, key),
    });
    this.skills = new Skills({ scopes, plugins: () => this.plugins });
    this.origins = new Origins({
      db,
      scopes,
      activity,
      chats: this.chats,
      jobs: () => this.jobs,
      learner: () => this.learner,
      plugins: () => this.plugins,
    });
    this.learner = new Learner({
      memories: this.memories,
      db,
      scopes,
      chats: this.chats,
      events: this.events,
      plugins: () => this.plugins,
      costs: this.costs,
      clean: (text) => secrets.redactor.clean(text),
      log,
    });
    this.rules = new Rules({
      scopes,
      packages: options.packages,
      plugins: () => this.plugins,
      gate: () => this.gate,
      libraries: async (scope, ids) => (await product.libraries?.(scope, ids)) ?? [],
      ownTool: (id, tool) => this.folders.words(id, tool) ?? product.toolWords?.(id, tool),
      nameOf: (scope, about) => this.connections.nameOf(scope, about),
    });
    this.connections = new Connections({
      db,
      scopes,
      secrets,
      folder: options.folder.plugins,
      packages: options.packages,
      plugins: () => this.plugins,
      others: product.otherGateways ?? otherGateways,
    });
    this.questions = new Questions({ db, scopes, shown: product.showsQuestions === true });
    this.plugins = new Plugins({
      ...(this.questions.shown && {
        ask: (scope, question, signal) => this.questions.ask(scope, question, signal),
      }),
      signIn: (pluginId, signInId, renew) => this.connections.keys(pluginId, signInId, renew),
      only: (item) => this.connections.only(item),
      services: (manifest, dataSet) => this.services(manifest, dataSet),
      guard: (user, used, calls, signInId) => this.guard(user, used, calls, signInId),
      prepare: (manifest, plugin, core, dataSet) => this.prepare(manifest, plugin, core, dataSet),
      onState: ({ slot, dataSet }, state) => {
        // A plugin that starts again also signs up for its events again.
        if (state !== 'active') this.events.forget(dataSet);
        if (state === 'failed') void this.replacer.failed(slot, dataSet);
      },
      ...(options.limits && { limits: options.limits }),
    });
    this.replacer = new Replacer({
      db,
      scopes,
      plugins: this.plugins,
      packages: options.packages,
      folder: options.folder,
      activity,
      events: this.events,
      log,
      ...(options.drain !== undefined && { drain: options.drain }),
    });
    this.library = new Library({
      db,
      scopes,
      folder: options.folder,
      secrets,
      packages: options.packages,
      plugins: () => this.plugins,
      replacer: () => this.replacer,
      password: async (typed) => (await product.password?.(typed)) ?? false,
      describe: async (scope, { chatId, messageId }) => {
        let after: string | undefined;
        do {
          const page = await this.chats.messages(scope, chatId, after);
          const found = page.items.find(({ id }) => id === messageId);
          if (found) return found.text.slice(0, 200);
          after = page.next;
        } while (after !== undefined);
        return 'A job';
      },
    });
    this.recovery = new Recovery(db, options.packages);
  }

  /** Opens the user's data. No plugin runs until `start`, so a product can set itself up first. */
  static async open(options: NetroRuntimeOptions): Promise<NetroRuntime> {
    const { folder } = options;
    await prepareFolder(folder);
    const db = await openDatabase(folder.database, options.product?.steps);
    try {
      const secrets = await Secrets.open(db, folder.key);
      const clean = (text: string) => secrets.redactor.clean(text);
      const log = openLog({ folder: folder.logs, name: folder.name, clean });
      const activity = new ActivityLog(db, clean);
      return new NetroRuntime(options, db, secrets, await Pause.open(db), activity, log);
    } catch (error) {
      await db.destroy();
      throw error;
    }
  }

  /** Starts every plugin, and carries on with unfinished jobs. */
  async start(): Promise<void> {
    await this.tidy();
    this.tidying = setInterval(() => void this.tidy(), day);
    await this.plugins.start(await this.replacer.chosen());
    await this.replacer.started();
    await this.jobs.carryOn();
    this.clock = setInterval(() => void this.backups.tick().catch(() => undefined), 20_000);
    this.clock.unref();
  }

  /** Stops the work. The data stays open until `close`. */
  async stop(): Promise<void> {
    clearInterval(this.tidying);
    clearInterval(this.clock);
    this.questions.stop();
    await this.replacer.stop();
    await this.learner.stop();
    this.trails.stop();
    this.folders.stopAll();
    await this.plugins.stop();
  }

  async close(): Promise<void> {
    await this.db.destroy();
  }

  /** Clears old history for those who asked for it, and what is no longer needed. */
  private async tidy(): Promise<void> {
    try {
      await this.activity.clearOld();
      await this.chats.clearOld();
      const before = new Date(Date.now() - keepCalls).toISOString();
      await this.gate.forget(before);
      await this.folders.forgetReads(before);
    } catch (error) {
      this.log('error', 'core', 'Could not clear old entries', {
        reason: (error as Error).message,
      });
    }
  }

  /** The one person all of this belongs to. */
  ownerScope(): Scope {
    return this.scopes.make({ workspaceId: 'home', userId: 'owner' });
  }

  status(): PluginStatus[] {
    return this.plugins.status();
  }

  /** Holds back every action in the workspace, or lets them go on. */
  async pauseEverything(scope: Scope, paused: boolean): Promise<void> {
    const { workspaceId } = this.scopes.check(scope);
    await this.pause.set(workspaceId, paused);
    await this.jobs.hold(workspaceId, paused);
    this.events.emit(scope, 'everything.paused', { paused });
  }

  isPaused(scope: Scope): boolean {
    return this.pause.isOn(this.scopes.check(scope).workspaceId);
  }

  /** Every plugin in use, with what the settings screen needs. Secrets are never given back. */
  async pluginForms(scope: Scope): Promise<PluginForm[]> {
    this.scopes.check(scope);
    const forms: PluginForm[] = [];
    for (const status of this.status()) {
      const { manifest, bundled } = this.package(status.id);
      const { name, description, version, settings } = manifest;
      forms.push({
        ...status,
        name,
        description,
        version,
        added: !bundled,
        ...(settings && {
          settings: { schema: settings, ...(await this.settings.form(scope, manifest)) },
        }),
      });
    }
    return forms;
  }

  /** Only for a person. A plugin has no way to reach this. */
  async saveSettings(scope: Scope, pluginId: string, values: { [name: string]: Json }) {
    if (this.scopes.check(scope).userId === undefined) {
      throw new PluginFailure('not_allowed', 'A person must change settings.');
    }
    await this.settings.save(scope, this.manifest(pluginId), values);
  }

  private manifest(pluginId: string): Manifest {
    return this.package(pluginId).manifest;
  }

  private package(pluginId: string): PluginPackage {
    const found = this.options.packages.find(({ manifest }) => manifest.id === pluginId);
    if (!found) throw new PluginFailure('not_found', 'That plugin does not exist.');
    return found;
  }

  private asked(scope: Scope): Pick<Manage, 'change' | 'pass'> {
    this.scopes.check(scope);
    const manage = this.options.product?.manage;
    if (!manage) throw new PluginFailure('not_allowed', 'Agents cannot change anything here.');
    return manage;
  }

  private services(manifest: Manifest, dataSet: string): Services {
    const { db, scopes } = this;
    const { id, version, dataVersion } = manifest;
    const folder = join(this.options.folder.pluginData, dataSet);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    return {
      folder,
      settings: (scope) => this.settings.get(scope, manifest),
      secret: (scope, name) => this.settings.secret(scope, manifest, name),
      profile: async (scope) =>
        manifest.type === 'framework' ? ((await this.options.product?.profile?.(scope)) ?? '') : '',
      store: new PluginStore(db, scopes, { id: dataSet, dataVersion }),
      files: new PluginFiles(db, scopes, this.options.folder.files, id),
      chats: new PluginChats(db, scopes, id),
      events: {
        emit: async (scope, name, data) => this.events.emitFrom(manifest, scope, name, data),
        on: async (name, handler) => this.events.on(dataSet, name, handler),
      },
      memories: (scope) => this.memories.forAgent(scope),
      act: <T extends Json>(
        scope: Scope,
        callId: Id,
        action: Action,
        run: (details: Json) => Promise<T>,
      ) => this.gate.act(id, scope, callId, action, (details) => run(details)) as Promise<T>,
      manage: {
        plugins: async (scope) => {
          scopes.check(scope);
          return this.status().map((status) => {
            const found = this.options.packages.find((item) => item.manifest.id === status.id);
            return {
              id: status.id,
              type: status.type,
              version: found?.manifest.version ?? '',
              state: status.state,
            };
          });
        },
        activity: async (scope, filter) => this.activity.list(scopes.check(scope), filter),
        change: async (scope, change) => this.asked(scope).change(scope, change),
        pass: async (scope, agentId, task) => this.asked(scope).pass(scope, agentId, task),
      },
      log: (level, message, data) => this.log(level, `${id}@${version}`, message, data),
    };
  }

  /**
   * So that no plugin can use a tool or send a message without asking first, or spend past the
   * limit on AI requests.
   */
  private guard<T extends PluginType>(
    user: Manifest,
    used: Manifest,
    calls: Interfaces[T],
    signInId?: Id,
  ): Interfaces[T] {
    const act = (
      scope: Scope,
      callId: Id,
      action: Action,
      run: (details: Json, approved: boolean) => Promise<Json>,
    ) => this.gate.act(user.id, scope, callId, action, run);
    if (used.type === 'tools') {
      const tools = calls as Tools;
      const effectOf = (tool: string, input?: Json) =>
        this.connections.effect(used.id, tool, input);
      const guarded: Tools = {
        ...tools,
        // Plugins see what the core takes each tool to do, not what the tool claims.
        list: async () =>
          Promise.all(
            (await tools.list()).map(async (info) => ({
              ...info,
              effect: await effectOf(info.name),
              untrusted: this.connections.untrusted(used.id, info.name),
            })),
          ),
        call: async (scope, { id, tool, input }) => {
          const action: Action = {
            name: `${used.id}.${tool}`,
            effect: await effectOf(tool, input ?? null),
            summary: `Use "${tool}" from ${used.name}`,
            details: input ?? null,
            targets: {
              ...(signInId !== undefined && { account: [signInId] }),
              ...this.connections.targets(used.id, tool, input),
            },
          };
          return act(scope, id, action, async (input, approved) => {
            await this.origins.mark(scope, used.id);
            return tools.call(scope, { id, tool, input, approved });
          });
        },
      };
      return guarded as Interfaces[T];
    }
    if (used.type === 'channels') {
      const channel = calls as Channel;
      const guarded: Channel = {
        ...channel,
        send: async (scope, chatId, message, key) => {
          const action: Action = {
            name: `${used.id}.send`,
            effect: 'send',
            summary: `Send a message with ${used.name}`,
            details: { chatId, ...message },
            targets: { chat: [chatId] },
          };
          await act(scope, `${used.id}/${key}`, action, async (details) => {
            // Where it goes stays as it was, whatever else was changed.
            const changed = { ...(details as object), chatId: undefined } as unknown;
            await channel.send(scope, chatId, changed as typeof message, key);
            return null;
          });
        },
      };
      return guarded as Interfaces[T];
    }
    if (used.type === 'gateways') {
      const own = this.options.product?.beside?.(calls as Gateways) ?? (calls as Gateways);
      const all = this.folders.beside(this.chatFiles.beside(own));
      return (this.options.product?.around?.(all) ?? all) as Interfaces[T];
    }
    if (used.type === 'agents') {
      // A plugin may look. Only a person says what an agent is and what it may reach.
      const agents = calls as Agents;
      const no = async (): Promise<never> => {
        throw new PluginFailure('not_allowed', 'Only you can change your agents and skills.');
      };
      const guarded: Agents = {
        ...agents,
        create: no,
        update: no,
        delete: no,
        saveSkill: no,
        deleteSkill: no,
        import: no,
      };
      return guarded as Interfaces[T];
    }
    if (used.type === 'automation') {
      // A schedule starts agents on their own, so only a person makes one.
      const automation = calls as Automation;
      const no = async (): Promise<never> => {
        throw new PluginFailure('not_allowed', 'Only you can change your schedules.');
      };
      const guarded: Automation = { ...automation, save: no, delete: no, import: no };
      return guarded as Interfaces[T];
    }
    if (used.type === 'safety') {
      // A plugin may look, but only a person changes what agents may do.
      const safety = calls as Safety;
      const no = async (): Promise<never> => {
        throw new PluginFailure('not_allowed', 'Only you can change what agents may do.');
      };
      const guarded: Safety = {
        ...safety,
        decide: no,
        answer: no,
        saveRule: no,
        deleteRule: no,
        import: no,
      };
      return guarded as Interfaces[T];
    }
    if (used.type === 'memory') return this.memories.guard(calls as Memory) as Interfaces[T];
    if (used.type === 'models') {
      return this.costs.meter(used.id, calls as Models) as Interfaces[T];
    }
    return calls;
  }

  private async prepare(
    { name, dataVersion }: Manifest,
    plugin: Plugin,
    core: Core,
    dataSet: string,
  ): Promise<void> {
    const about = { id: dataSet, name, steps: plugin.migrations ?? [] };
    await moveData({ db: this.db, scopes: this.scopes }, about, core.store, dataVersion);
  }
}
