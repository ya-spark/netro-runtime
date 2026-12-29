import { randomUUID } from 'node:crypto';
import {
  type Id,
  isPluginError,
  type Job,
  type JobEvent,
  type JobStatus,
  PluginFailure,
  type Framework,
  type Scope,
  type Task,
  toFailure,
} from '@netro-runtime/contracts';
import { sql } from 'kysely';
import type { Database } from '../data/database.js';
import type { Log } from '../data/log.js';
import type { Tables } from '../data/tables.js';
import type { CoreChats } from './chats.js';
import type { EventHub } from './events.js';
import type { Pause } from './pause.js';
import type { Projects } from './projects.js';
import type { Scopes } from './scopes.js';
import type { Trails } from './trails.js';

export interface JobsOptions {
  db: Database;
  scopes: Scopes;
  chats: CoreChats;
  events: EventHub;
  pause: Pause;
  log: Log;
  trails: Trails;
  /** Told that a person let a job go on, so that it may spend as much again. */
  goOn: (workspaceId: Id, jobId: Id) => Promise<void>;
  framework: () => Promise<Framework>;
  /** Whether each agent takes one job at a time. */
  oneAtATime: boolean;
  /** Ends what a job is doing on the computer, such as a command. */
  halt: (jobId: Id) => void;
  projects: Projects;
}

/** How many tasks that ended are shown. */
const mostEnded = 50;

export interface Request {
  agentId: Id;
  /** Without one, a new chat is started. */
  chatId?: Id;
  /** The project that a new chat belongs to. It stays in it. */
  projectId?: Id;
  text: string;
  files?: Id[];
  /** Who asked, if not the person themselves. */
  from?: Job['from'];
}

type Row = Tables['jobs'];
type Outcome = NonNullable<Task['outcome']>;

/**
 * Hands work to the framework, and sees that it is carried on: after a restart, after a person
 * answers, and after "Pause everything". The framework does the work.
 */
export class Jobs {
  /** So that two jobs for one agent are not both seen as the only one. */
  private readonly turns = new Map<string, Promise<void>>();
  /** Those who watch a job that has not begun. */
  private readonly watching = new Map<Id, Set<() => void>>();

  constructor(private readonly options: JobsOptions) {
    options.events.on('core', 'approval.answered', (scope, data) => this.answered(scope, [data]));
    options.events.on('core', 'job.finished', async (scope, { jobId, status }) => {
      await this.options.db
        .updateTable('tasks')
        .set({ outcome: status as Outcome })
        .where((is) => is.and({ workspaceId: scope.workspaceId, jobId }))
        .execute();
      // A failed job can still be tried again.
      if (status !== 'failed') await this.mark(scope.workspaceId, jobId, 'ended');
      if (status === 'done') await this.replaceAnswers(scope, jobId);
    });
  }

  /** Adds the message to the chat, and has the agent answer it. */
  async send(scope: Scope, request: Request): Promise<Job> {
    const { workspaceId, userId } = this.person(scope);
    this.refuseIfPaused(workspaceId);
    const { agentId, text, files } = request;
    const chatId = request.chatId ?? (await this.newChat(scope, request));
    const id = randomUUID();
    const { id: messageId } = await this.options.chats.add(
      scope,
      { chatId, from: 'user', text, ...(files && { files }) },
      `job:${id}`,
    );
    const from = request.from ?? { type: 'person', id: userId };
    return this.begin(workspaceId, { id, agentId, chatId, messageId, from });
  }

  private async newChat(scope: Scope, { agentId, text, projectId }: Request): Promise<Id> {
    const { chats, projects } = this.options;
    if (projectId !== undefined) await projects.get(scope, projectId);
    const { id } = await chats.create(scope, { agentId, title: text.slice(0, 60) });
    if (projectId !== undefined) await projects.take(scope, projectId, id);
    return id;
  }

  /**
   * Answers the last message of a chat again. The answer there was stays until the new one is
   * complete, so that nothing is lost if it fails.
   */
  async again(scope: Scope, jobId: Id): Promise<Job> {
    const { userId } = this.person(scope);
    const { workspaceId, job: before } = await this.find(scope, jobId);
    this.refuseIfPaused(workspaceId);
    const last = await this.options.db
      .selectFrom('messages')
      .select('jobId')
      .where((is) => is.and({ workspaceId, chatId: before.chatId }))
      .orderBy('seq', 'desc')
      .limit(1)
      .executeTakeFirst();
    const busy = await this.inChat(scope, before.chatId);
    if (last?.jobId !== jobId || busy.length > 0) {
      throw new PluginFailure('invalid', 'Only the last answer can be given again.');
    }
    return this.begin(workspaceId, {
      ...before,
      id: randomUUID(),
      from: { type: 'person', id: userId },
    });
  }

  private async begin(workspaceId: Id, job: Job): Promise<Job> {
    const { id, agentId, chatId, messageId, from } = job;
    await this.options.db
      .insertInto('jobs')
      .values({
        workspaceId,
        id,
        agentId,
        chatId,
        messageId,
        fromType: from.type,
        fromId: from.id,
        state: this.options.oneAtATime ? 'listed' : 'open',
        at: new Date().toISOString(),
      })
      .execute();
    await this.options.db
      .insertInto('tasks')
      .values((is) => ({
        workspaceId,
        jobId: id,
        place: is
          .selectFrom('tasks')
          .select(sql<number>`coalesce(max(place), 0) + 1`.as('next'))
          .where('workspaceId', '=', workspaceId),
        outcome: null,
      }))
      .execute();
    if (this.options.oneAtATime) await this.next(workspaceId, agentId, id);
    else await this.work(workspaceId, job);
    return job;
  }

  /** Called when an agent may be free, to have it take the next job on its list. */
  rested(workspaceId: Id, { agentId }: Job): void {
    this.next(workspaceId, agentId).catch((error: unknown) => {
      this.options.log('error', 'core', 'Could not start the next job', {
        problem: toFailure(error).message,
      });
    });
  }

  /** Only a job that is worked on keeps its agent busy, and not one that waits for a person. */
  private next(workspaceId: Id, agentId: Id, asked?: Id): Promise<void> {
    const key = `${workspaceId}/${agentId}`;
    const turn = (this.turns.get(key) ?? Promise.resolve())
      .catch(() => undefined)
      .then(() => this.take(workspaceId, agentId, asked));
    this.turns.set(key, turn);
    const done = () => {
      if (this.turns.get(key) === turn) this.turns.delete(key);
    };
    turn.then(done, done);
    return turn;
  }

  private async take(workspaceId: Id, agentId: Id, asked?: Id): Promise<void> {
    if (this.options.pause.isOn(workspaceId)) return;
    const mine = (await this.rows(workspaceId)).filter((row) => row.agentId === agentId);
    const listed = await this.inOrder(mine.filter(({ state }) => state === 'listed'));
    if (listed.length === 0) return;
    const framework = await this.options.framework();
    for (const row of mine.filter(({ state }) => state === 'open')) {
      const own = this.scopeOf(workspaceId, job(row));
      const status = await framework.status(own, row.id).catch(() => undefined);
      if (status === 'running' || status === 'queued') return;
    }
    for (const row of listed) {
      if (!(await this.options.chats.get(this.scopeOf(workspaceId, job(row)), row.chatId))) {
        // Its chat was deleted.
        await this.end(workspaceId, row);
        continue;
      }
      await this.mark(workspaceId, row.id, 'open');
      try {
        await this.work(workspaceId, job(row));
        this.wake(row.id);
        return;
      } catch (error) {
        this.wake(row.id);
        if (row.id === asked) throw error;
        this.options.log('error', 'core', 'Could not start a job', {
          jobId: row.id,
          problem: toFailure(error).message,
        });
      }
    }
  }

  private wake(jobId: Id) {
    const watching = this.watching.get(jobId);
    this.watching.delete(jobId);
    for (const wake of watching ?? []) wake();
  }

  /** Takes a job that has not begun off the list. The framework never heard of it. */
  private async end(workspaceId: Id, row: Row) {
    await this.mark(workspaceId, row.id, 'ended');
    this.wake(row.id);
    const own = this.scopeOf(workspaceId, job(row));
    this.options.events.emit(own, 'job.finished', { jobId: row.id, status: 'stopped' });
  }

  private async inOrder(rows: Row[]): Promise<Row[]> {
    if (rows.length === 0) return rows;
    const places = await this.options.db
      .selectFrom('tasks')
      .select(['jobId', 'place'])
      .where(
        'jobId',
        'in',
        rows.map(({ id }) => id),
      )
      .execute();
    const at = new Map(places.map(({ jobId, place }) => [jobId, place]));
    return rows.sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0));
  }

  /**
   * What an agent works on, then what is on its list, in order, and then what ended, newest
   * first. Without an agent, those of every agent.
   */
  async list(scope: Scope, agentId?: Id): Promise<Task[]> {
    const { workspaceId } = this.person(scope);
    const { db } = this.options;
    const ofAgent = (rows: Row[]) =>
      rows.filter((row) => agentId === undefined || row.agentId === agentId);
    const rows = ofAgent(await this.rows(workspaceId));
    const begun: Task[] = [];
    for (const row of rows.filter(({ state }) => state !== 'listed')) {
      const status = await this.status(scope, row.id).catch(() => undefined);
      if (!status || ['done', 'stopped', 'failed'].includes(status)) continue;
      const trail = this.options.trails.now(row.id);
      begun.push({ ...(await this.task(row, status)), ...(trail && { trail }) });
    }
    const listed = await Promise.all(
      (await this.inOrder(rows.filter(({ state }) => state === 'listed'))).map((row) =>
        this.task(row, 'queued'),
      ),
    );
    let query = db
      .selectFrom('jobs')
      .innerJoin('tasks', (join) =>
        join
          .onRef('tasks.jobId', '=', 'jobs.id')
          .onRef('tasks.workspaceId', '=', 'jobs.workspaceId'),
      )
      .selectAll('jobs')
      .select('tasks.outcome')
      .where('jobs.workspaceId', '=', workspaceId)
      .where('tasks.outcome', 'is not', null)
      .orderBy('jobs.at', 'desc')
      .limit(mostEnded);
    if (agentId !== undefined) query = query.where('jobs.agentId', '=', agentId);
    const over: Task[] = [];
    for (const row of await query.execute()) {
      const outcome = row.outcome!;
      if (begun.some((one) => one.job.id === row.id)) continue;
      if (listed.some((one) => one.job.id === row.id)) continue;
      const said = await db
        .selectFrom('messages')
        .select('text')
        .where((is) => is.and({ workspaceId, chatId: row.chatId, jobId: row.id, from: 'agent' }))
        .orderBy('seq', 'desc')
        .limit(1)
        .executeTakeFirst();
      over.push({
        ...(await this.task(row, outcome)),
        outcome,
        ...(said && { result: said.text }),
      });
    }
    return [...begun, ...listed, ...over];
  }

  private async task(row: Row, status: JobStatus): Promise<Task> {
    const message = await this.options.db
      .selectFrom('messages')
      .select('text')
      .where((is) => is.and({ workspaceId: row.workspaceId, id: row.messageId }))
      .executeTakeFirst();
    return { job: job(row), status, text: message?.text ?? '', at: row.at };
  }

  /** Puts a job that has not begun before another one, or last. */
  async move(scope: Scope, jobId: Id, before?: Id): Promise<void> {
    const { workspaceId, row } = await this.find(scope, jobId);
    const all = (await this.rows(workspaceId, 'listed')).filter(
      ({ agentId }) => agentId === row.agentId,
    );
    const others = (await this.inOrder(all)).filter(({ id }) => id !== jobId);
    const at = before === undefined ? others.length : others.findIndex(({ id }) => id === before);
    if (row.state !== 'listed' || at < 0) {
      throw new PluginFailure('invalid', 'Only tasks that have not begun can be moved.');
    }
    const places = others.map(({ id }) => id).toSpliced(at, 0, jobId);
    await this.options.db.transaction().execute(async (db) => {
      const { place } = await db
        .selectFrom('tasks')
        .select((is) => is.fn.min('place').as('place'))
        .where('workspaceId', '=', workspaceId)
        .where('jobId', 'in', places)
        .executeTakeFirstOrThrow();
      for (const [index, id] of places.entries()) {
        await db
          .updateTable('tasks')
          .set({ place: Number(place) + index })
          .where((is) => is.and({ workspaceId, jobId: id }))
          .execute();
      }
    });
  }

  /** Has the framework work on a job, and keeps what it does. */
  private async work(workspaceId: Id, job: Job): Promise<void> {
    const own = this.scopeOf(workspaceId, job);
    await (await this.options.framework()).start(own, job);
    this.options.trails.follow(own, job);
  }

  /** Once a message has a new answer, the ones before it go. */
  private async replaceAnswers(scope: Scope, jobId: Id): Promise<void> {
    const { workspaceId } = scope;
    const jobs = this.options.db.selectFrom('jobs').where('workspaceId', '=', workspaceId);
    const job = await jobs
      .select(['chatId', 'messageId'])
      .where('id', '=', jobId)
      .executeTakeFirst();
    if (!job) return;
    const others = await jobs
      .select('id')
      .where((is) => is.and({ chatId: job.chatId, messageId: job.messageId }))
      .where('id', '!=', jobId)
      .execute();
    await this.options.chats.dropAnswers(
      scope,
      job.chatId,
      others.map(({ id }) => id),
    );
  }

  /** Changes what a running job is to do. */
  async redirect(scope: Scope, jobId: Id, text: string): Promise<void> {
    const { workspaceId, job, own, row } = await this.find(scope, jobId);
    this.refuseIfPaused(workspaceId);
    const message = await this.options.chats.add(
      own,
      { chatId: job.chatId, from: 'user', text },
      `redirect:${randomUUID()}`,
    );
    await this.options.db
      .updateTable('jobs')
      .set({ messageId: message.id })
      .where((is) => is.and({ workspaceId, id: jobId }))
      .execute();
    // One that has not begun starts with the new message.
    if (row.state === 'listed') return;
    await this.interrupt(jobId, (framework) => framework.redirect(own, jobId, message.id));
    this.options.trails.turned(jobId);
    this.options.trails.follow(own, job);
  }

  /** What was done so far, and then each step as it is taken. */
  async watch(scope: Scope, jobId: Id): Promise<AsyncIterable<JobEvent>> {
    const { job, own, row } = await this.find(scope, jobId);
    const { trails } = this.options;
    if (row.state !== 'listed') return trails.watch(own, job);
    const begun = new Promise<void>((wake) => {
      const watching = this.watching.get(jobId) ?? new Set();
      this.watching.set(jobId, watching.add(wake));
    });
    // It may have begun since it was looked up.
    if ((await this.find(scope, jobId)).row.state !== 'listed') this.wake(jobId);
    const state = async () => (await this.find(scope, jobId)).row.state;
    return (async function* () {
      yield { type: 'trail', trail: { steps: [], ms: 0 }, text: '' };
      await begun;
      if ((await state()) !== 'ended') yield* trails.watch(own, job);
    })();
  }

  async status(scope: Scope, jobId: Id): Promise<JobStatus> {
    const { own, row } = await this.find(scope, jobId);
    if (row.state === 'listed') return 'queued';
    try {
      return await (await this.options.framework()).status(own, jobId);
    } catch (error) {
      // Taken off the list before it began.
      if (row.state === 'ended' && isPluginError(error) && error.code === 'not_found') {
        return 'stopped';
      }
      throw error;
    }
  }

  /** The jobs of a chat that are not finished, oldest first. */
  async inChat(scope: Scope, chatId: Id): Promise<{ job: Job; status: JobStatus }[]> {
    const { workspaceId } = this.person(scope);
    const rows = await this.rows(workspaceId);
    const framework = await this.options.framework();
    const found: { job: Job; status: JobStatus }[] = [];
    for (const row of rows.filter((item) => item.chatId === chatId)) {
      const own = this.scopeOf(workspaceId, job(row));
      const status =
        row.state === 'listed'
          ? 'queued'
          : await framework.status(own, row.id).catch(() => undefined);
      if (status && status !== 'done' && status !== 'stopped') {
        found.push({ job: job(row), status });
      }
    }
    return found;
  }

  /** "Try again", for a job that failed. It carries on from where it got to. */
  async retry(scope: Scope, jobId: Id, by: 'person' | 'schedule' = 'person'): Promise<void> {
    const { workspaceId, job } = await this.find(scope, jobId);
    this.refuseIfPaused(workspaceId);
    if (by === 'person') await this.options.goOn(workspaceId, jobId);
    if (!this.options.oneAtATime) return this.work(workspaceId, job);
    if ((await this.status(scope, jobId)) !== 'failed') return;
    await this.options.db
      .updateTable('tasks')
      .set({ outcome: null })
      .where((is) => is.and({ workspaceId, jobId }))
      .execute();
    await this.mark(workspaceId, jobId, 'listed');
    await this.next(workspaceId, job.agentId, jobId);
  }

  async pause(scope: Scope, jobId: Id): Promise<void> {
    const { own, row } = await this.find(scope, jobId);
    refuseIfListed(row);
    await this.interrupt(jobId, (framework) => framework.pause(own, jobId));
  }

  async resume(scope: Scope, jobId: Id): Promise<void> {
    const { workspaceId, job, own, row } = await this.find(scope, jobId);
    this.refuseIfPaused(workspaceId);
    refuseIfListed(row);
    await this.options.goOn(workspaceId, jobId);
    await (await this.options.framework()).resume(own, jobId);
    this.options.trails.follow(own, job);
  }

  async stop(scope: Scope, jobId: Id): Promise<void> {
    const { workspaceId, job, own, row } = await this.find(scope, jobId);
    if (row.state === 'listed') {
      // Not while it is being started.
      await this.turns.get(`${workspaceId}/${job.agentId}`)?.catch(() => undefined);
      const now = await this.find(scope, jobId);
      if (now.row.state === 'listed') return this.end(workspaceId, row);
    }
    await this.interrupt(jobId, (framework) => framework.stop(own, jobId));
    await this.mark(workspaceId, jobId, 'ended');
  }

  /** Holds every job, or lets those it held go on. */
  async hold(workspaceId: Id, held: boolean): Promise<void> {
    for (const row of await this.rows(workspaceId, held ? 'open' : 'paused')) {
      await this.each(row, async (framework, own) => {
        const status = await framework.status(own, row.id);
        if (held && (status === 'running' || status === 'queued')) {
          await this.mark(workspaceId, row.id, 'paused');
          await this.interrupt(row.id, () => framework.pause(own, row.id));
        } else if (!held) {
          await this.mark(workspaceId, row.id, 'open');
          await framework.resume(own, row.id);
          this.options.trails.follow(own, job(row));
        }
      });
    }
    if (!held) await this.nextOfEach(workspaceId);
  }

  private async nextOfEach(workspaceId?: Id): Promise<void> {
    const listed = await this.rows(workspaceId, 'listed');
    for (const row of new Map(listed.map((row) => [`${row.workspaceId}/${row.agentId}`, row]))) {
      this.rested(row[1].workspaceId, job(row[1]));
    }
  }

  /**
   * The framework stops at once, but waits for an action that has begun. So the job is told first,
   * and what it runs is ended just after. The other way round, it would go on with the next step.
   */
  private async interrupt(jobId: Id, stop: (framework: Framework) => Promise<void>): Promise<void> {
    const stopped = stop(await this.options.framework());
    const end = setTimeout(() => this.options.halt(jobId), 100);
    try {
      await stopped;
    } finally {
      clearTimeout(end);
    }
  }

  /** Carries on with what the product was doing when it stopped. */
  async carryOn(): Promise<void> {
    for (const row of await this.rows()) {
      if (row.state === 'listed' || this.options.pause.isOn(row.workspaceId)) continue;
      await this.each(row, async (framework, own) => {
        const status = await framework.status(own, row.id).catch((error: unknown) => {
          // The framework had not saved it yet.
          if (isPluginError(error) && error.code === 'not_found') return 'queued' as const;
          throw error;
        });
        if (status === 'queued' || status === 'running') {
          await framework.start(own, job(row));
          this.options.trails.follow(own, job(row));
        } else if (status === 'done' || status === 'stopped') {
          await this.mark(row.workspaceId, row.id, 'ended');
        } else if (status === 'waiting') {
          await this.answered(own, await this.answers(row));
        }
      });
    }
    await this.nextOfEach();
  }

  /** Passes a person's answers on to the job that waits for them. */
  private async answered(
    scope: Scope,
    answers: { approvalId: Id; answer: 'allow' | 'deny' }[],
  ): Promise<void> {
    const { workspaceId } = this.options.scopes.check(scope);
    for (const answer of answers) {
      const row = await this.options.db
        .selectFrom('jobs')
        .innerJoin('calls', (join) =>
          join
            .onRef('calls.jobId', '=', 'jobs.id')
            .onRef('calls.workspaceId', '=', 'jobs.workspaceId'),
        )
        .selectAll('jobs')
        .where('jobs.workspaceId', '=', workspaceId)
        .where('calls.approvalId', '=', answer.approvalId)
        .executeTakeFirst();
      if (!row) continue;
      const framework = await this.options.framework();
      const own = this.scopeOf(workspaceId, job(row));
      await framework.continue(own, row.id, [answer]);
      this.options.trails.follow(own, job(row));
    }
  }

  /** What was answered for a job that may not have heard. */
  private async answers({ workspaceId, id }: Row) {
    const calls = await this.options.db
      .selectFrom('calls')
      .select(['approvalId', 'state'])
      .where((is) => is.and({ workspaceId, jobId: id }))
      .where('state', 'in', ['allowed', 'denied'])
      .where('approvalId', 'is not', null)
      .execute();
    return calls.map(({ approvalId, state }) => ({
      approvalId: approvalId!,
      answer: state === 'allowed' ? ('allow' as const) : ('deny' as const),
    }));
  }

  /** One job that cannot be carried on must not hold up the others. */
  private async each(row: Row, work: (framework: Framework, own: Scope) => Promise<void>) {
    try {
      await work(await this.options.framework(), this.scopeOf(row.workspaceId, job(row)));
    } catch (error) {
      this.options.log('error', 'core', 'Could not carry on with a job', {
        jobId: row.id,
        problem: toFailure(error).message,
      });
    }
  }

  /** The scope a job works in. It is the agent's, and can answer nothing for the person. */
  private scopeOf(workspaceId: Id, { id, agentId }: Job): Scope {
    return this.options.scopes.make({ workspaceId, agentId, jobId: id });
  }

  private person(scope: Scope): { workspaceId: Id; userId: Id } {
    const { workspaceId, userId } = this.options.scopes.check(scope);
    if (userId === undefined) throw new PluginFailure('not_allowed', 'A person must ask for this.');
    return { workspaceId, userId };
  }

  private async find(scope: Scope, jobId: Id) {
    const { workspaceId } = this.person(scope);
    const row = await this.options.db
      .selectFrom('jobs')
      .selectAll()
      .where((is) => is.and({ workspaceId, id: jobId }))
      .executeTakeFirst();
    if (!row) throw new PluginFailure('not_found', 'That job does not exist.');
    const found = job(row);
    return { workspaceId, row, job: found, own: this.scopeOf(workspaceId, found) };
  }

  private refuseIfPaused(workspaceId: Id) {
    if (this.options.pause.isOn(workspaceId)) {
      throw new PluginFailure('unavailable', 'Everything is paused.', { retry: true });
    }
  }

  private async mark(workspaceId: Id, id: Id, state: Row['state']) {
    await this.options.db
      .updateTable('jobs')
      .set({ state })
      .where((is) => is.and({ workspaceId, id }))
      .execute();
  }

  private rows(workspaceId?: Id, state?: Row['state']): Promise<Row[]> {
    let query = this.options.db.selectFrom('jobs').selectAll().orderBy('at');
    if (workspaceId !== undefined) query = query.where('workspaceId', '=', workspaceId);
    query = state ? query.where('state', '=', state) : query.where('state', '!=', 'ended');
    return query.execute();
  }
}

function refuseIfListed({ state }: Row) {
  if (state === 'listed') throw new PluginFailure('invalid', 'That task has not begun yet.');
}

function job({ id, agentId, chatId, messageId, fromType, fromId }: Row): Job {
  return { id, agentId, chatId, messageId, from: { type: fromType, id: fromId } };
}
