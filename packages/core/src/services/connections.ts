import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  effectOf,
  type Keep,
  type OtherGateway,
  type Service,
  serviceAt,
  SignIns,
  targets,
  type ToolFacts,
} from '@netro-gateway/core';
import {
  type Effect,
  type Id,
  type Json,
  type Manifest,
  manifestFile,
  type OtherGatewayView,
  PluginFailure,
  type Scope,
  type ToolServer,
  toFailure,
  type ToolEffect,
  type Tools,
} from '@netro-runtime/contracts';
import { asPluginFailure } from '../mcp-tools.js';
import type { Database } from '../data/database.js';
import type { Secrets } from '../data/secrets.js';
import { type PluginPackage, readPackage } from '../packages.js';
import type { Plugins } from '../plugins.js';
import { limited } from '../supervisor.js';
import type { About } from './rules.js';
import type { Scopes } from './scopes.js';

/**
 * What the owner gives to add an MCP server: a command to run here, or an address. With
 * `otherGateway`, it is the address of that kind of gateway, as a person would type it.
 */
export type NewServer = { name: string } & (
  { command: string; args: string[] } | { url: string; otherGateway?: string }
);

export interface ConnectionsOptions {
  db: Database;
  scopes: Scopes;
  secrets: Secrets;
  /** Where added servers are kept. */
  folder: string;
  packages: PluginPackage[];
  plugins: () => Plugins;
  /** The kinds of other gateways that can be added. */
  others: OtherGateway[];
}

const effectsFile = 'effects.json';
export const addedBy = 'Added by you';
/** Where a provider sends the person back to. */
const callback = '/api/oauth/callback';
/** How long the name of something is used before it is looked up again. */
const nameTime = 60 * 1000;
/** How long a person has to finish signing in. */
const signInTime = 10 * 60 * 1000;

interface Pending {
  scope: Scope;
  gatewayId?: Id;
  until: number;
}

/** The MCP servers the owner adds, and the accounts they are signed in to. */
export class Connections {
  private readonly pending = new Map<string, Pending>();
  private readonly signIns = new Map<Id, SignIns>();
  private readonly names = new Map<string, { until: number; name: Promise<string | undefined> }>();

  constructor(private readonly options: ConnectionsOptions) {}

  async add(scope: Scope, server: NewServer): Promise<string> {
    this.person(scope);
    const { folder, packages, plugins } = this.options;
    const name = server.name.trim();
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '')
        .slice(0, 30) || 'server';
    let id = base;
    for (let n = 2; packages.some(({ manifest }) => manifest.id === id); n++) id = `${base}-${n}`;
    const web = 'url' in server;
    const kind = web ? server.otherGateway : undefined;
    const url = web ? this.address(server.url, kind) : '';
    const manifest: Manifest = {
      id,
      type: 'tools',
      name,
      description: web ? url : [server.command, ...server.args].join(' '),
      author: { name: addedBy },
      version: '1.0.0',
      runtime: '>=0.0.0',
      interface: 1,
      entry: {
        mcp: web ? { url } : { command: server.command, args: server.args },
      },
      permissions: web ? { network: [new URL(url).host] } : { commands: [server.command] },
      ...(kind !== undefined && { otherGateway: kind }),
      dataVersion: 1,
    };
    const home = join(folder, 'tools', id);
    await mkdir(home, { recursive: true });
    await writeFile(join(home, manifestFile), JSON.stringify(manifest, null, 2));
    const item = await readPackage(home, { bundled: false });
    if (!('manifest' in item)) {
      await rm(home, { recursive: true, force: true });
      throw new PluginFailure('invalid', item.problems.join(' '));
    }
    packages.push(item);
    await plugins().add(item);
    return id;
  }

  /** The kinds of other gateways that can be added. */
  others(): OtherGatewayView[] {
    return this.options.others.map(({ id, name, description, example }) => ({
      id,
      name,
      description,
      example,
    }));
  }

  /** The only tools to offer of another gateway, which can have far too many. */
  only(item: PluginPackage): Record<string, ToolFacts> | undefined {
    return this.asOther(item)?.tools;
  }

  private address(url: string, kind: string | undefined): string {
    if (kind === undefined) return url;
    const other = this.options.others.find(({ id }) => id === kind);
    if (!other) throw new PluginFailure('not_found', 'That kind of gateway is not known here.');
    try {
      return serviceAt(other, url, kind).server.url;
    } catch (error) {
      throw asPluginFailure(error);
    }
  }

  /** What we know of a server the owner added as another gateway. */
  private asOther(item: PluginPackage): Service | undefined {
    const { id, otherGateway, entry } = item.manifest;
    if (!byOwner(item) || typeof entry === 'string' || !('url' in entry.mcp)) return undefined;
    const other = this.options.others.find((one) => one.id === otherGateway);
    return other && { ...serviceAt(other, entry.mcp.url, id), name: item.manifest.name };
  }

  /** Only what the owner added can be removed. */
  async remove(scope: Scope, id: string): Promise<void> {
    const workspaceId = this.person(scope);
    const { db, folder, packages, plugins, secrets } = this.options;
    const at = packages.findIndex((item) => byOwner(item) && item.manifest.id === id);
    if (at === -1) throw new PluginFailure('not_found', 'That server was not added by you.');
    // So that another server of the same name is not given to agents by itself.
    const gateways = await plugins().use('gateways');
    for (const gateway of await gateways.list(scope)) {
      const tools = gateway.tools.filter(({ pluginId }) => pluginId !== id);
      if (tools.length < gateway.tools.length) await gateways.save(scope, { ...gateway, tools });
    }
    await plugins().remove(id);
    // While it is still known, so that its accounts are also cancelled with the service.
    const accounts = this.accounts(workspaceId);
    for (const account of await accounts.accounts(id)) await plainly(accounts.forget(id, account));
    packages.splice(at, 1);
    await rm(join(folder, 'tools', id), { recursive: true, force: true });
    await db.deleteFrom('activations').where('pluginId', '=', id).execute();
    for (const name of await secrets.names({ workspaceId, pluginId: id })) {
      await secrets.delete({ workspaceId, pluginId: id, name });
    }
  }

  /** Every MCP server and tool pack, with what it offers. Listing starts it. */
  async list(scope: Scope): Promise<ToolServer[]> {
    this.person(scope);
    const found: ToolServer[] = [];
    const on = new Set(
      this.options
        .plugins()
        .status()
        .map((status) => status.id),
    );
    for (const item of this.options.packages) {
      const { manifest, bundled } = item;
      if (manifest.type !== 'tools' || !on.has(manifest.id)) continue;
      const { id, name, description, otherGateway } = manifest;
      const server: ToolServer = {
        id,
        name,
        description,
        added: byOwner(item),
        ...(otherGateway && { otherGateway }),
        tools: [],
      };
      const spec = bundled ? manifest.signIn : undefined;
      if (spec) {
        const accounts = this.accounts(scope.workspaceId);
        const { setupUrl } = 'oauth' in spec ? spec.oauth : spec.key;
        server.signIn = {
          kind: 'oauth' in spec ? 'oauth' : 'key',
          hasKey: 'oauth' in spec && (await accounts.hasClient(id)),
          connected: (await accounts.accounts(id)).length > 0,
          ...(setupUrl && { setupUrl }),
        };
      }
      const isWeb = typeof manifest.entry !== 'string' && 'url' in manifest.entry.mcp;
      if (spec && ('oauth' in spec || isWeb)) {
        // It lets nobody in before someone has signed in.
        server.tools = Object.keys(manifest.tools ?? {}).map((name) => ({
          name,
          description: '',
        }));
        found.push(server);
        continue;
      }
      let account: Id | undefined;
      if (server.added && isWeb) {
        [account] = await this.accounts(scope.workspaceId).accounts(id);
        server.signIn = { kind: 'ask', hasKey: true, connected: account !== undefined };
      }
      try {
        const tools: Tools = await this.options.plugins().use('tools', id, account);
        const said = !server.added ? {} : await this.said(id);
        server.tools = (await tools.list()).map(({ name, description }) => ({
          name,
          description,
          ...effectShown(said[name] ?? this.facts(id, name)?.effect),
        }));
      } catch (error) {
        server.problem = toFailure(error).message;
      }
      found.push(server);
    }
    return found;
  }

  /** Whether an account is connected. Unlike the list, this starts nothing. */
  async signedIn(scope: Scope, pluginId: string): Promise<boolean> {
    const workspaceId = this.person(scope);
    return (await this.accounts(workspaceId).accounts(pluginId)).length > 0;
  }

  /**
   * What the core takes a tool to do. A tool's own word is only a claim. One that came with
   * The product asks a person unless a rule covers it. For one the owner added, the owner says.
   */
  async effect(pluginId: string, tool: string, input?: Json): Promise<Effect> {
    const found = this.options.packages.find(({ manifest }) => manifest.id === pluginId);
    const isAdded = found?.manifest.author.name === addedBy;
    const said = isAdded ? (await this.said(pluginId))[tool] : undefined;
    if (said) return said;
    const facts = this.facts(pluginId, tool);
    if (facts) return input === undefined ? facts.effect : effectOf(facts, input);
    return isAdded ? 'erase' : 'run';
  }

  untrusted(pluginId: string, tool: string): boolean {
    return this.facts(pluginId, tool)?.untrusted === true;
  }

  /** Who a call goes to, as far as its arguments say. A rule can be kept to these. */
  targets(pluginId: string, tool: string, input: unknown): Record<string, string[]> {
    return targets(this.facts(pluginId, tool), input);
  }

  /**
   * The name of what a call is about, which the service is asked for. It is only for showing, as it
   * can change at any time. What is decided goes by the id.
   */
  async nameOf(scope: Scope, { action, kind, id, signInId }: About): Promise<string | undefined> {
    const { workspaceId } = this.options.scopes.check(scope);
    const at = action.indexOf('.');
    const [pluginId, tool] = [action.slice(0, at), action.slice(at + 1)];
    const about = this.facts(pluginId, tool)?.about;
    if (about?.kind !== kind || this.facts(pluginId, about.look.tool)?.effect !== 'read') {
      return undefined;
    }
    const key = JSON.stringify([workspaceId, pluginId, signInId, kind, id]);
    const known = this.names.get(key);
    if (known && known.until > Date.now()) return known.name;
    for (const [old, { until }] of this.names) if (until <= Date.now()) this.names.delete(old);
    const { look, from } = about;
    const find = async () => {
      const tools: Tools = await this.options.plugins().use('tools', pluginId, signInId);
      const input = { ...look.input, [from]: id } as Json;
      let found = await tools.call(scope, { id: randomUUID(), tool: look.tool, input });
      if (typeof found === 'string') found = JSON.parse(found) as Json;
      for (const part of look.at) found = (found as Record<string, Json> | null)?.[part] ?? null;
      return typeof found === 'string' && found !== '' ? found.slice(0, 100) : undefined;
    };
    // Without a name, the id is shown.
    const name = limited(3000, 'The name', find()).catch(() => undefined);
    this.names.set(key, { until: Date.now() + nameTime, name });
    return name;
  }

  /** Only a package that came with the product is believed, and what we know of other gateways. */
  private facts(pluginId: string, tool: string): ToolFacts | undefined {
    const found = this.options.packages.find(({ manifest }) => manifest.id === pluginId);
    const tools = found?.bundled ? found.manifest.tools : found && this.asOther(found)?.tools;
    return tools && Object.hasOwn(tools, tool) ? tools[tool] : undefined;
  }

  async setEffect(scope: Scope, id: string, tool: string, effect: ToolEffect): Promise<void> {
    this.person(scope);
    const { packages, folder } = this.options;
    if (!packages.some((item) => byOwner(item) && item.manifest.id === id)) {
      throw new PluginFailure('not_found', 'That server was not added by you.');
    }
    const said = { ...(await this.said(id)), [tool]: effect };
    await writeFile(join(folder, 'tools', id, effectsFile), JSON.stringify(said, null, 2));
  }

  private async said(id: string): Promise<Record<string, ToolEffect>> {
    const file = join(this.options.folder, 'tools', id, effectsFile);
    const text = await readFile(file, 'utf8').catch(() => '{}');
    return JSON.parse(text) as Record<string, ToolEffect>;
  }

  /** Keeps an account's keys, encrypted. A gateway refers to them by the id given back. */
  async signIn(scope: Scope, pluginId: string, values: Record<string, string>): Promise<Id> {
    return plainly(this.accounts(this.person(scope)).add(pluginId, values));
  }

  /** Takes the key file the owner made with the provider. */
  async setClient(scope: Scope, pluginId: string, file: string): Promise<void> {
    await plainly(this.accounts(this.person(scope)).setClient(pluginId, file, callback));
  }

  /**
   * Takes an app that the owner made with the sign-in service of a server they added, for a
   * service that does not make one by itself.
   */
  async setApp(scope: Scope, pluginId: string, id: string, secret?: string): Promise<void> {
    await plainly(this.accounts(this.person(scope)).setApp(pluginId, id, secret));
  }

  /**
   * The address of the provider's sign-in page, which sends the person back to `redirectUri`. The
   * account goes to one gateway, or to every one with these tools if none is named.
   */
  async authorize(
    scope: Scope,
    pluginId: string,
    redirectUri: string,
    gatewayId?: Id,
  ): Promise<string> {
    const accounts = this.accounts(this.person(scope));
    const { url, state } = await plainly(accounts.start(pluginId, redirectUri));
    for (const [key, { until }] of this.pending) {
      if (until < Date.now()) this.pending.delete(key);
    }
    this.pending.set(state, {
      scope,
      ...(gatewayId !== undefined && { gatewayId }),
      until: Date.now() + signInTime,
    });
    return url;
  }

  /**
   * The provider's answer. Only a sign-in that a person started here is accepted, and only once.
   * The account goes into its gateway, which is made if there is none.
   */
  async finish(state: string, code: string, iss?: string): Promise<void> {
    const pending = this.pending.get(state);
    this.pending.delete(state);
    if (!pending) {
      throw new PluginFailure('not_allowed', 'This sign-in ran out. Start it again.');
    }
    const { scope, gatewayId } = pending;
    const accounts = this.accounts(scope.workspaceId);
    const { serviceId, accountId } = await plainly(accounts.finish(state, code, iss));
    await this.link(scope, serviceId, accountId, gatewayId);
    await this.tidy(scope);
  }

  /** For a server that takes a key the person pastes. Every gateway with its tools gets it. */
  async setKey(scope: Scope, pluginId: string, value: string): Promise<void> {
    const signInId = await plainly(this.accounts(this.person(scope)).addKey(pluginId, value));
    await this.link(scope, pluginId, signInId);
    await this.tidy(scope);
  }

  /** Puts an account into the gateways with these tools, or makes one if there is none. */
  private async link(scope: Scope, pluginId: string, signInId: Id, gatewayId?: Id) {
    const gateways = await this.options.plugins().use('gateways');
    const having = (await gateways.list(scope)).filter(
      ({ id, tools }) =>
        (gatewayId === undefined || id === gatewayId) &&
        tools.some((tool) => tool.pluginId === pluginId),
    );
    for (const gateway of having) {
      const tools = gateway.tools.map((tool) =>
        tool.pluginId === pluginId ? { pluginId, signInId } : tool,
      );
      await gateways.save(scope, { ...gateway, tools });
    }
    if (having.length > 0) return;
    const found = this.options.packages.find(({ manifest }) => manifest.id === pluginId)!;
    await gateways.save(scope, { name: found.manifest.name, tools: [{ pluginId, signInId }] });
  }

  /** Signs out of an account, in one gateway or in all. The tools stay, to connect again. */
  async disconnect(scope: Scope, pluginId: string, gatewayId?: Id): Promise<void> {
    this.person(scope);
    const gateways = await this.options.plugins().use('gateways');
    for (const gateway of await gateways.list(scope)) {
      if (gatewayId !== undefined && gateway.id !== gatewayId) continue;
      if (!gateway.tools.some((tool) => tool.pluginId === pluginId && tool.signInId)) continue;
      const tools = gateway.tools.map((tool) => (tool.pluginId === pluginId ? { pluginId } : tool));
      await gateways.save(scope, { ...gateway, tools });
    }
    await this.tidy(scope);
  }

  /** Forgets the accounts that no gateway uses any more. */
  async tidy(scope: Scope): Promise<void> {
    const accounts = this.accounts(this.person(scope));
    const listed = await (await this.options.plugins().use('gateways')).list(scope);
    const used = new Set(listed.flatMap(({ tools }) => tools.map(({ signInId }) => signInId)));
    for (const { manifest } of this.options.packages) {
      if (manifest.type !== 'tools') continue;
      for (const accountId of await accounts.accounts(manifest.id)) {
        if (!used.has(accountId)) await plainly(accounts.forget(manifest.id, accountId));
      }
    }
  }

  /**
   * For starting a copy of a server with one account. With `renew`, what it got last was refused.
   */
  async keys(pluginId: string, signInId: Id, renew = false): Promise<Record<string, string>> {
    return plainly(this.accounts('home').credentials(pluginId, signInId, renew));
  }

  /** The accounts of one workspace, kept with its other secrets. */
  private accounts(workspaceId: Id): SignIns {
    const known = this.signIns.get(workspaceId);
    if (known) return known;
    const { secrets, packages } = this.options;
    const keep: Keep = {
      get: (pluginId, name) => secrets.get({ workspaceId, pluginId, name }),
      set: (pluginId, name, value) => secrets.set({ workspaceId, pluginId, name }, value),
      delete: (pluginId, name) => secrets.delete({ workspaceId, pluginId, name }),
      names: (pluginId) => secrets.names({ workspaceId, pluginId }),
    };
    const made = new SignIns({
      keep,
      services: () => packages.flatMap((item) => this.asOther(item) ?? asService(item)),
    });
    this.signIns.set(workspaceId, made);
    return made;
  }

  private person(scope: Scope): Id {
    const { workspaceId, userId } = this.options.scopes.check(scope);
    if (userId === undefined) {
      throw new PluginFailure('not_allowed', 'A person must change what is connected.');
    }
    return workspaceId;
  }
}

/** Only what the owner could have said themselves can be shown and changed. */
const effectShown = (effect: Effect | undefined): { effect?: ToolEffect } =>
  effect === 'read' || effect === 'change' || effect === 'run' || effect === 'erase'
    ? { effect }
    : {};

/** An MCP server that the owner added by its command or address, and not as a plugin. */
const byOwner = ({ manifest, bundled }: PluginPackage) =>
  !bundled && manifest.type === 'tools' && manifest.author.name === addedBy;

/**
 * How to sign in is believed only from a package that came with the product. A server on the web
 * that the owner added is asked itself.
 */
function asService(item: PluginPackage): Service[] {
  const { id, name, description, type, entry, signIn } = item.manifest;
  if (type !== 'tools' || typeof entry === 'string') return [];
  const service = { id, name, description, server: entry.mcp };
  if (item.bundled) return [{ ...service, ...(signIn && { signIn }) }];
  return [{ ...service, ...(byOwner(item) && 'url' in entry.mcp && { signIn: { ask: true } }) }];
}

const plainly = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw asPluginFailure(error);
  });
