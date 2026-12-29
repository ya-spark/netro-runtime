import type { Kysely } from 'kysely';

export async function up(db: Kysely<never>) {
  await db.schema
    .createTable('tasks')
    .ifNotExists()
    .addColumn('workspaceId', 'text', (column) => column.notNull())
    .addColumn('jobId', 'text', (column) => column.notNull())
    .addColumn('place', 'integer', (column) => column.notNull())
    .addColumn('outcome', 'text')
    .addPrimaryKeyConstraint('tasks_key', ['workspaceId', 'jobId'])
    .execute();
}

export async function down() {
  // Only added a table, which stays. An older version starts what is still on a list at once.
}
