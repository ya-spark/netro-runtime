import { type Kysely, sql } from 'kysely';

export async function up(db: Kysely<never>) {
  await db.schema
    .createTable('origins')
    .ifNotExists()
    .addColumn('workspaceId', 'text', (column) => column.notNull())
    .addColumn('chatId', 'text', (column) => column.notNull())
    .addColumn('pluginId', 'text', (column) => column.notNull())
    .addPrimaryKeyConstraint('origins_key', ['workspaceId', 'chatId', 'pluginId'])
    .execute();
  // For the chats from before. A tool is in the history as "gmail.search_threads".
  await sql`
    insert or ignore into origins ("workspaceId", "chatId", "pluginId")
    select jobs."workspaceId", jobs."chatId", substr(activity.action, 1, instr(activity.action, '.') - 1)
    from activity join jobs on jobs.id = activity."jobId" and jobs."workspaceId" = activity."workspaceId"
    where instr(activity.action, '.') > 1`.execute(db);
}

export async function down() {
  // Only added a table, which stays.
}
