import {
  type Chat,
  type Id,
  type MemoryItem,
  PluginFailure,
  type Scope,
} from '@netro-runtime/contracts';
import type { ActivityLog } from '../data/activity.js';
import type { Database } from '../data/database.js';
import type { Plugins } from '../plugins.js';
import type { CoreChats } from './chats.js';
import type { Jobs } from './jobs.js';
import type { Learner } from './learner.js';
import { everything } from './memories.js';
import type { Scopes } from './scopes.js';

export interface OriginsOptions {
  db: Database;
  scopes: Scopes;
  activity: ActivityLog;
  chats: CoreChats;
  jobs: () => Jobs;
  learner: () => Learner;
  plugins: () => Plugins;
}

/** What is kept here that may have come from a set of tools. */
export interface Saved {
  chats: Chat[];
  memories: MemoryItem[];
}

/**
 * Which tools were used in each chat, so that all that came from an account can be deleted with it.
 * A mark outlives its chat, because what was remembered from the chat can too.
 */
export class Origins {
  constructor(private readonly options: OriginsOptions) {}

  /** Before a tool is used, so that nothing it gives is ever without its mark. */
  async mark(scope: Scope, pluginId: string): Promise<void> {
    const { workspaceId, jobId } = scope;
    const chatId = jobId && (await this.chatOf(workspaceId, jobId));
    if (chatId) await this.put(workspaceId, chatId, [pluginId]);
  }

  /** When what was said in one chat goes to a job in another. */
  async carry({ workspaceId, jobId }: Scope, fromChatId: Id): Promise<void> {
    const chatId = jobId && (await this.chatOf(workspaceId, jobId));
    if (!chatId) return;
    const rows = await this.options.db
      .selectFrom('origins')
      .select('pluginId')
      .where((is) => is.and({ workspaceId, chatId: fromChatId }))
      .execute();
    await this.put(
      workspaceId,
      chatId,
      rows.map(({ pluginId }) => pluginId),
    );
  }

  async saved(scope: Scope, pluginId: string): Promise<Saved> {
    const { chatIds, memories } = await this.find(scope, pluginId);
    const chats = await Promise.all(chatIds.map((id) => this.options.chats.get(scope, id)));
    return { chats: chats.filter((chat) => chat !== undefined), memories };
  }

  /** Deletes the chats where these tools were used, with their files, and what was remembered. */
  async forget(scope: Scope, pluginId: string): Promise<void> {
    const { db, chats, activity } = this.options;
    const { workspaceId, chatIds, memories } = await this.find(scope, pluginId);
    const there = (await Promise.all(chatIds.map((id) => chats.get(scope, id)))).filter(Boolean);
    const memory = await this.options.plugins().use('memory');
    for (const { id } of memories) await memory.delete(scope, id);
    await this.options.learner().drop(scope, (item) => isFrom(item, chatIds));
    for (const chatId of chatIds) {
      for (const { job } of await this.options.jobs().inChat(scope, chatId)) {
        await this.options.jobs().stop(scope, job.id);
      }
      const jobIds = db
        .selectFrom('jobs')
        .select('id')
        .where((is) => is.and({ workspaceId, chatId }));
      // What the tools gave is kept for a while with each call.
      await db
        .deleteFrom('calls')
        .where('workspaceId', '=', workspaceId)
        .where('jobId', 'in', jobIds)
        .execute();
      await chats.delete(scope, chatId);
    }
    await db
      .deleteFrom('origins')
      .where((is) => is.and({ workspaceId, pluginId }))
      .execute();
    await activity.add(scope, {
      by: { type: 'user', id: scope.userId! },
      action: 'data.deleted',
      summary: `Deleted ${there.length} chats and ${memories.length} memories that came from ${pluginId}`,
      result: 'done',
      decidedBy: { userId: scope.userId! },
    });
  }

  private async find(scope: Scope, pluginId: string) {
    const { workspaceId, userId } = this.options.scopes.check(scope);
    if (userId === undefined) {
      throw new PluginFailure('not_allowed', 'Only you can look up or delete what was saved.');
    }
    const rows = await this.options.db
      .selectFrom('origins')
      .select('chatId')
      .where((is) => is.and({ workspaceId, pluginId }))
      .execute();
    const chatIds = rows.map(({ chatId }) => chatId);
    const memory = await this.options.plugins().use('memory');
    const memories = (await everything(memory, scope)).filter((item) => isFrom(item, chatIds));
    return { workspaceId, chatIds, memories };
  }

  private async chatOf(workspaceId: Id, jobId: Id): Promise<Id | undefined> {
    const row = await this.options.db
      .selectFrom('jobs')
      .select('chatId')
      .where((is) => is.and({ workspaceId, id: jobId }))
      .executeTakeFirst();
    return row?.chatId;
  }

  private async put(workspaceId: Id, chatId: Id, pluginIds: string[]): Promise<void> {
    if (pluginIds.length === 0) return;
    await this.options.db
      .insertInto('origins')
      .values(pluginIds.map((pluginId) => ({ workspaceId, chatId, pluginId })))
      .onConflict((conflict) => conflict.doNothing())
      .execute();
  }
}

/** A memory from a chat has the ids of its agent and chat as its source. */
const isFrom = ({ source }: Pick<MemoryItem, 'source'>, chatIds: Id[]) =>
  source.type === 'chat' && chatIds.includes(source.id.split('/').at(-1)!);
