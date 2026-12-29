import { randomUUID } from 'node:crypto';
import {
  type Chat,
  type Id,
  PluginFailure,
  type Project,
  type Scope,
} from '@netro-runtime/contracts';
import type { Database } from '../data/database.js';
import type { Scopes } from './scopes.js';

export interface ProjectsOptions {
  db: Database;
  scopes: Scopes;
  /** Deletes what is remembered about a project. */
  forget: (scope: Scope, projectId: Id) => Promise<void>;
}

/**
 * Keeps the chats of one piece of work together, with a memory of their own. A job is in the
 * project of its chat, so nothing that an agent says or reads can move it to another.
 */
export class Projects {
  constructor(private readonly options: ProjectsOptions) {}

  async list(scope: Scope): Promise<Project[]> {
    const { workspaceId } = this.options.scopes.check(scope);
    return this.options.db
      .selectFrom('projects')
      .select(['id', 'name'])
      .where('workspaceId', '=', workspaceId)
      .orderBy('at')
      .execute();
  }

  async get(scope: Scope, id: Id): Promise<Project> {
    const found = (await this.list(scope)).find((one) => one.id === id);
    if (!found) throw noProject();
    return found;
  }

  /** Two projects may have the same name, such as two folders called "app". */
  async add(scope: Scope, name: string): Promise<Id> {
    const workspaceId = this.person(scope);
    const id = randomUUID();
    await this.options.db
      .insertInto('projects')
      .values({ workspaceId, id, name: named(name), at: new Date().toISOString() })
      .execute();
    return id;
  }

  async rename(scope: Scope, id: Id, name: string): Promise<void> {
    const workspaceId = this.person(scope);
    const { numUpdatedRows } = await this.options.db
      .updateTable('projects')
      .set({ name: named(name) })
      .where((is) => is.and({ workspaceId, id }))
      .executeTakeFirst();
    if (numUpdatedRows === 0n) throw noProject();
  }

  /** With all that is remembered about it. Its chats stay, and belong to no project then. */
  async delete(scope: Scope, id: Id): Promise<void> {
    const workspaceId = this.person(scope);
    await this.get(scope, id);
    // Taken off first, so that nothing is added to its memory meanwhile.
    await this.options.db
      .deleteFrom('projectChats')
      .where((is) => is.and({ workspaceId, projectId: id }))
      .execute();
    await this.options.forget(scope, id);
    await this.options.db
      .deleteFrom('projects')
      .where((is) => is.and({ workspaceId, id }))
      .execute();
  }

  /** The chats of a project, the one used last first. */
  async chats(scope: Scope, id: Id): Promise<Chat[]> {
    const { workspaceId } = this.options.scopes.check(scope);
    return this.options.db
      .selectFrom('chats')
      .innerJoin('projectChats', (join) =>
        join
          .onRef('projectChats.chatId', '=', 'chats.id')
          .onRef('projectChats.workspaceId', '=', 'chats.workspaceId'),
      )
      .select(['chats.id', 'chats.agentId', 'chats.title', 'chats.updatedAt'])
      .where('chats.workspaceId', '=', workspaceId)
      .where('projectChats.projectId', '=', id)
      .orderBy('chats.updatedAt', 'desc')
      .execute();
  }

  /** Puts a new chat in a project. */
  async take(scope: Scope, projectId: Id, chatId: Id): Promise<void> {
    const workspaceId = this.person(scope);
    await this.options.db
      .insertInto('projectChats')
      .values({ workspaceId, chatId, projectId })
      .execute();
  }

  /** For a chat that is deleted. */
  async release(scope: Scope, chatId: Id): Promise<void> {
    const { workspaceId } = this.options.scopes.check(scope);
    await this.options.db
      .deleteFrom('projectChats')
      .where((is) => is.and({ workspaceId, chatId }))
      .execute();
  }

  /** The chat of the job that a scope is for, and the project it is in. */
  async around(scope: Scope): Promise<{ chatId?: Id; projectId?: Id }> {
    const { workspaceId, jobId } = this.options.scopes.check(scope);
    if (jobId === undefined) return {};
    const row = await this.options.db
      .selectFrom('jobs')
      .leftJoin('projectChats', (join) =>
        join
          .onRef('projectChats.chatId', '=', 'jobs.chatId')
          .onRef('projectChats.workspaceId', '=', 'jobs.workspaceId'),
      )
      .select(['jobs.chatId', 'projectChats.projectId'])
      .where('jobs.workspaceId', '=', workspaceId)
      .where('jobs.id', '=', jobId)
      .executeTakeFirst();
    if (!row) return {};
    return { chatId: row.chatId, ...(row.projectId !== null && { projectId: row.projectId }) };
  }

  private person(scope: Scope): Id {
    const { workspaceId, userId } = this.options.scopes.check(scope);
    if (userId === undefined) {
      throw new PluginFailure('not_allowed', 'Only you can change your projects.');
    }
    return workspaceId;
  }
}

function named(given: string): string {
  const name = given.trim().replace(/\s+/g, ' ').slice(0, 100);
  if (name === '') throw new PluginFailure('invalid', 'A project needs a name.');
  return name;
}

const noProject = () => new PluginFailure('not_found', 'That project does not exist.');
