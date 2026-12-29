import { randomUUID } from 'node:crypto';
import {
  type Asked,
  type AskedValues,
  type Id,
  type Json,
  PluginFailure,
  type Scope,
} from '@netro-runtime/contracts';
import { Ajv2020, type ValidateFunction } from 'ajv/dist/2020.js';
import type { Database } from '../data/database.js';
import type { Scopes } from './scopes.js';

export interface QuestionsOptions {
  db: Database;
  scopes: Scopes;
  /** Whether the product shows them. If not, every answer is no. */
  shown: boolean;
  /** Milliseconds a person has to answer. The call waits, so it has to be shorter than a call. */
  limit?: number;
}

interface Open {
  workspaceId: Id;
  asked: Asked;
  settle(values: AskedValues | undefined): void;
}

/**
 * What a service asks the person in the middle of a call. The call waits for the answer, so none
 * of this is kept after a restart.
 */
export class Questions {
  private readonly open = new Map<Id, Open>();

  constructor(private readonly options: QuestionsOptions) {}

  get shown(): boolean {
    return this.options.shown;
  }

  /** Undefined means no, and so does no answer in time. */
  async ask(
    scope: Scope,
    question: Pick<Asked, 'service' | 'tool' | 'input' | 'message' | 'fields'>,
    signal: AbortSignal,
  ): Promise<AskedValues | undefined> {
    const { db, scopes, shown, limit = 5 * 60_000 } = this.options;
    const { workspaceId, agentId, jobId } = scopes.check(scope);
    if (!shown) return undefined;
    const job =
      jobId === undefined
        ? undefined
        : await db
            .selectFrom('jobs')
            .select('chatId')
            .where((is) => is.and({ workspaceId, id: jobId }))
            .executeTakeFirst();
    if (signal.aborted) return undefined;
    const id = randomUUID();
    const asked: Asked = {
      ...question,
      id,
      ...(agentId !== undefined && { agentId }),
      ...(job?.chatId && { chatId: job.chatId }),
      until: new Date(Date.now() + limit).toISOString(),
    };
    return new Promise((resolve) => {
      const settle = (values: AskedValues | undefined) => {
        clearTimeout(timer);
        signal.removeEventListener('abort', no);
        this.open.delete(id);
        resolve(values);
      };
      const no = () => settle(undefined);
      const timer = setTimeout(no, limit);
      signal.addEventListener('abort', no);
      this.open.set(id, { workspaceId, asked, settle });
    });
  }

  waiting(scope: Scope): Asked[] {
    const workspaceId = this.person(scope);
    return [...this.open.values()]
      .filter((one) => one.workspaceId === workspaceId)
      .map(({ asked }) => asked);
  }

  /** With no values, the answer is no. A plain yes gives an empty object. */
  answer(scope: Scope, id: Id, values: AskedValues | undefined): void {
    const workspaceId = this.person(scope);
    const found = this.open.get(id);
    if (!found || found.workspaceId !== workspaceId) {
      throw new PluginFailure('not_found', 'That question is no longer waiting.');
    }
    if (values !== undefined) check(found.asked.fields, values);
    found.settle(values);
  }

  /** So that nothing holds up stopping. */
  stop(): void {
    for (const { settle } of [...this.open.values()]) settle(undefined);
  }

  private person(scope: Scope): Id {
    const { workspaceId, userId } = this.options.scopes.check(scope);
    if (userId === undefined) throw new PluginFailure('not_allowed', 'A person must answer this.');
    return workspaceId;
  }
}

/** Only what was asked for goes to the service, and only in the form it asked for. */
function check(fields: Json, values: AskedValues) {
  // Any draft of JSON Schema is fine for the few things that MCP allows here.
  const schema = { ...(fields as object), $schema: undefined, additionalProperties: false };
  const ajv = new Ajv2020({ strict: false, logger: false });
  let isRight: ValidateFunction;
  try {
    isRight = ajv.compile(schema);
  } catch {
    throw new PluginFailure('failed', 'The service asks in a way that cannot be answered here.');
  }
  if (isRight(values)) return;
  const [problem] = isRight.errors ?? [];
  const missing = (problem?.params as { missingProperty?: string } | undefined)?.missingProperty;
  const name = missing ?? problem?.instancePath.split('/')[1] ?? '';
  const { properties = {} } = fields as { properties?: Record<string, { title?: string }> };
  const label = properties[name]?.title ?? name;
  throw new PluginFailure('invalid', `"${label}" ${problem?.message ?? 'is not right'}.`);
}
