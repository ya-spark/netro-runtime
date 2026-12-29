import {
  alwaysAsk,
  type Approval,
  type Effect,
  type Id,
  type Json,
  type Permission,
  PluginFailure,
  type RuleView,
  type Safety,
  type Scope,
  type Waiting,
} from '@netro-runtime/contracts';
import type { PluginPackage } from '../packages.js';
import type { Plugins } from '../plugins.js';
import type { Gate } from './gate.js';
import type { Scopes } from './scopes.js';

export interface RulesOptions {
  scopes: Scopes;
  packages: PluginPackage[];
  plugins: () => Plugins;
  gate: () => Gate;
  /** The names of libraries. */
  libraries: (scope: Scope, ids: Id[]) => Promise<string[]>;
  /** What a tool that is not from a plugin does, in plain words. */
  ownTool: (id: string, tool: string) => string | undefined;
  /** The name of something that a tool is about, such as a workflow, or nothing if not found. */
  nameOf: (scope: Scope, about: About) => Promise<string | undefined>;
}

/** Something that a rule or an action has only the id of. */
export interface About {
  /** Such as "n8n.execute_workflow". */
  action: string;
  /** Such as "workflow". */
  kind: string;
  id: string;
  /** The account it is seen with. */
  signInId?: Id | undefined;
}

type Choice = Pick<Permission, 'agentId' | 'action' | 'only' | 'until'>;

const doing: Record<Effect, string> = {
  read: 'read anything',
  draft: 'write drafts',
  change: 'make small changes',
  send: 'send anything',
  post: 'post anything',
  spend: 'pay for anything',
  delete: 'move anything to a bin',
  erase: 'delete anything for good',
  run: 'run commands and tools',
};

/** The Permissions and Approvals screens. Only a signed-in person changes anything here. */
export class Rules {
  constructor(private readonly options: RulesOptions) {}

  /** A rule as a person would say it, with no ids or internal names. */
  async describe(scope: Scope, rule: Choice & { answer?: Permission['answer'] }): Promise<string> {
    const { agentId, action, only, answer = 'allow', until } = rule;
    const who = agentId === 'every' ? 'Every agent' : await this.agent(scope, agentId);
    const may = { allow: 'may', ask: 'must ask before it can', deny: 'may not' }[answer];
    let words = `${who} ${may} ${this.what(action)}`;
    for (const [name, values] of Object.entries(only)) {
      if (name === 'account') words += ` with ${await this.accounts(scope, values)}`;
      else if (name === 'recipient') words += ` to ${values.join(', ')}`;
      else if (name === 'library') {
        const libraries = await this.options.libraries(scope, values);
        words += ` in ${libraries.map((library) => `"${library}"`).join(', ')}`;
      } else if (name === 'folder') words += ` in ${values.join(' and ')}`;
      else if (name === 'command') words += `, only ${values.map((it) => `"${it}"`).join(', ')}`;
      else if (name === 'secret') words += `, only the file ${values.join(', ')}`;
      else {
        const named = values.map(async (id) => {
          const known =
            typeof action === 'string'
              ? await this.options.nameOf(scope, {
                  action,
                  kind: name,
                  id,
                  signInId: only.account?.[0],
                })
              : undefined;
          return known === undefined ? id : `"${known}"`;
        });
        words += `, only for ${name} ${(await Promise.all(named)).join(', ')}`;
      }
    }
    return until === undefined ? words : `${words}, until ${until.slice(0, 10)}`;
  }

  async list(scope: Scope): Promise<RuleView[]> {
    this.person(scope);
    const rules = await (await this.safety()).rules(scope);
    return Promise.all(
      rules.map(async (rule) => ({ ...rule, text: await this.describe(scope, rule) })),
    );
  }

  async save(
    scope: Scope,
    rule: Choice & { id?: Id; answer: Permission['answer'] },
  ): Promise<void> {
    this.person(scope);
    if (rule.answer === 'allow' && this.asksAlways(rule.action)) {
      throw new PluginFailure(
        'not_allowed',
        'Payments and permanent deletion ask every time, so no rule can allow them.',
      );
    }
    await (await this.safety()).saveRule(scope, rule);
    await this.recheck(scope);
  }

  async delete(scope: Scope, id: Id): Promise<void> {
    this.person(scope);
    await (await this.safety()).deleteRule(scope, id);
    await this.recheck(scope);
  }

  /** What waits for the person, with the rules they can choose to keep. */
  async waiting(scope: Scope): Promise<Waiting[]> {
    this.person(scope);
    const waiting = await this.options.gate().waiting(scope);
    if (waiting.length === 0) return [];
    const asked: Approval[] = await (await this.safety()).waiting(scope);
    return Promise.all(
      waiting.map(async (item) => {
        const suggested = asked.find(({ id }) => id === item.approvalId)?.suggested ?? [];
        const { name: action, targets } = item.action;
        const names = await Promise.all(
          Object.entries(targets).flatMap(([kind, ids]) =>
            ids.map(async (id) => {
              const about = { action, kind, id, signInId: targets.account?.[0] };
              return { kind, name: await this.options.nameOf(scope, about) };
            }),
          ),
        );
        const known = names.flatMap(({ kind, name }) =>
          name === undefined ? [] : [{ kind, name }],
        );
        return {
          ...item,
          ...(known.length > 0 && { names: known }),
          suggested: await Promise.all(
            suggested.map(async (choice) => ({
              ...choice,
              text: await this.describe(scope, choice),
            })),
          ),
        };
      }),
    );
  }

  async answer(
    scope: Scope,
    approvalId: Id,
    answer: 'allow' | 'deny',
    keep?: Choice,
    edited?: Json,
  ): Promise<void> {
    this.person(scope);
    await this.options.gate().answer(scope, approvalId, answer, keep, edited);
    if (keep) await this.recheck(scope);
  }

  /** A changed rule also settles what was still waiting. */
  private async recheck(scope: Scope): Promise<void> {
    const safety = await this.safety();
    const { workspaceId } = this.options.scopes.check(scope);
    const gate = this.options.gate();
    for (const { approvalId, agentId, action } of await gate.waiting(scope)) {
      const asker = this.options.scopes.make({ workspaceId, ...(agentId && { agentId }) });
      const now = await safety.preview(asker, action);
      if (now === 'ask' || (now === 'allow' && alwaysAsk.includes(action.effect))) continue;
      // One that was answered in the meantime is no longer waiting.
      await gate.answer(scope, approvalId, now, undefined, undefined, true).catch(() => undefined);
    }
  }

  private safety(): Promise<Safety> {
    return this.options.plugins().use('safety');
  }

  private asksAlways(action: Permission['action']): boolean {
    return typeof action !== 'string' && alwaysAsk.includes(action.effect);
  }

  private what(action: Permission['action']): string {
    if (typeof action !== 'string') return doing[action.effect];
    const [pluginId, ...rest] = action.split('.');
    const found = this.options.packages.find(({ manifest }) => manifest.id === pluginId);
    const name = found?.manifest.name;
    const tool = rest.join('.');
    const own = this.options.ownTool(pluginId!, tool);
    if (own !== undefined) return own;
    if (name === undefined || tool === '') return `do "${action}"`;
    if (found!.manifest.type === 'channels' && tool === 'send') return `send messages with ${name}`;
    return `use "${tool.replace(/[_-]+/g, ' ')}" from ${name}`;
  }

  private async agent(scope: Scope, id: Id): Promise<string> {
    const agents = await this.options.plugins().use('agents');
    return (await agents.get(scope, id))?.name ?? 'A deleted agent';
  }

  private async accounts(scope: Scope, signIns: string[]): Promise<string> {
    const gateways = await this.options
      .plugins()
      .use('gateways')
      .then((plugin) => plugin.list(scope))
      .catch(() => []);
    const names = gateways
      .filter(({ tools }) => tools.some(({ signInId }) => signIns.includes(signInId ?? '')))
      .map(({ name }) => `"${name}"`);
    return names.length > 0 ? `the account in ${names.join(' or ')}` : 'one account';
  }

  private person(scope: Scope): void {
    if (this.options.scopes.check(scope).userId === undefined) {
      throw new PluginFailure('not_allowed', 'A person must do this.');
    }
  }
}
