import { toolNames } from '@netro-gateway/core';
import {
  type Core,
  definePlugin,
  type Gateway,
  type Gateways,
  healthy,
  type Id,
  type Json,
  PluginFailure,
  type Scope,
  type ToolInfo,
  toFailure,
} from '@netro-runtime/plugin-sdk';

const collection = 'gateways';

interface Linked {
  info: ToolInfo;
  pluginId: string;
  tool: string;
  signInId?: Id;
}

/** Without `info`, its service does not work now. */
type Found = Omit<Linked, 'info'> & { gateway: string; info: ToolInfo | undefined };

function gateways(core: Core): Gateways {
  /** The tools each service had when it last worked, to keep their names while it does not. */
  const last = new Map<string, string[]>();

  async function* each(scope: Scope): AsyncGenerator<Gateway> {
    let after: string | undefined;
    do {
      const page = await core.store.find(scope, collection, after === undefined ? {} : { after });
      for (const { value } of page.items) yield value as unknown as Gateway;
      after = page.next;
    } while (after !== undefined);
  }
  const put = async (scope: Scope, gateway: Gateway) => {
    await core.store.put(scope, collection, gateway.id, gateway as unknown as Json);
    return gateway;
  };
  const all = async (scope: Scope) =>
    (await Array.fromAsync(each(scope))).sort((a, b) => a.name.localeCompare(b.name));

  /**
   * The tools behind this agent's own gateways, each under a short name that is its alone. If two
   * would get the same name, both get the gateway's name in front. So a name never moves to
   * another account, not even when the first one stops working.
   */
  async function linked(scope: Scope): Promise<Linked[]> {
    if (scope.agentId === undefined) return [];
    const agent = await (await core.use('agents')).get(scope, scope.agentId);
    const places = new Map<string, { gateway: string; pluginId: string; signInId?: Id }>();
    for (const { id, name, tools } of await all(scope)) {
      if (!agent?.gatewayIds.includes(id)) continue;
      for (const { pluginId, signInId } of tools) {
        const place = JSON.stringify([pluginId, signInId]);
        if (places.has(place)) continue;
        places.set(place, { gateway: name, pluginId, ...(signInId !== undefined && { signInId }) });
      }
    }
    const listed = await Promise.all(
      [...places.values()].map(async (place) => {
        const { pluginId, signInId } = place;
        try {
          const tools = await (await core.use('tools', pluginId, signInId)).list();
          last.set(
            pluginId,
            tools.map(({ name }) => name),
          );
          return { place, tools };
        } catch (error) {
          // One server that does not work must not take the others with it.
          core.log('warn', `Could not list the tools of ${pluginId}`, {
            problem: toFailure(error).message,
          });
          return { place, tools: undefined };
        }
      }),
    );
    const found = listed.flatMap(({ place, tools }): Found[] =>
      tools
        ? tools.map((info) => ({ ...place, tool: info.name, info }))
        : (last.get(place.pluginId) ?? []).map((tool) => ({ ...place, tool, info: undefined })),
    );
    const names = toolNames(found.map((item) => ({ ...item, serviceId: item.pluginId })));
    return found.flatMap(({ info, pluginId, tool, signInId }, at) =>
      info
        ? [
            {
              info: { ...info, name: names[at]! },
              pluginId,
              tool,
              ...(signInId !== undefined && { signInId }),
            },
          ]
        : [],
    );
  }

  return {
    ...healthy,
    list: all,
    save: (scope, gateway) => put(scope, { ...gateway, id: gateway.id ?? crypto.randomUUID() }),
    delete: (scope, id) => core.store.delete(scope, collection, id),
    async toolsFor(scope) {
      const tools = await linked(scope);
      const safety = await core.use('safety').catch(() => undefined);
      const shown: ToolInfo[] = [];
      for (const { info, pluginId, tool, signInId } of tools) {
        const answer = await safety?.preview(scope, {
          name: `${pluginId}.${tool}`,
          effect: info.effect ?? 'run',
          targets: signInId === undefined ? {} : { account: [signInId] },
        });
        if (answer !== 'deny') shown.push(info);
      }
      return shown;
    },
    async call(scope, call) {
      const found = (await linked(scope)).find(({ info }) => info.name === call.tool);
      if (!found) throw new PluginFailure('not_allowed', 'This agent cannot use that tool.');
      const tools = await core.use('tools', found.pluginId, found.signInId);
      return tools.call(scope, { ...call, tool: found.tool });
    },
    export: each,
    async import(scope, items) {
      let moved = 0;
      for await (const item of items) {
        await put(scope, item);
        moved++;
      }
      return { moved, left: [] };
    },
  };
}

export default definePlugin('gateways', {
  start: async (core) => gateways(core),
  async stop() {},
});
