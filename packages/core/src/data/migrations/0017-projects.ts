import type { Kysely } from 'kysely';

export async function up(db: Kysely<never>) {
  await db.schema
    .createTable('projects')
    .ifNotExists()
    .addColumn('workspaceId', 'text', (column) => column.notNull())
    .addColumn('id', 'text', (column) => column.primaryKey())
    .addColumn('name', 'text', (column) => column.notNull())
    .addColumn('at', 'text', (column) => column.notNull())
    .execute();
  await db.schema
    .createTable('projectChats')
    .ifNotExists()
    .addColumn('workspaceId', 'text', (column) => column.notNull())
    .addColumn('chatId', 'text', (column) => column.notNull())
    .addColumn('projectId', 'text', (column) => column.notNull())
    .addPrimaryKeyConstraint('projectChatsKey', ['workspaceId', 'chatId'])
    .execute();
}

export async function down() {
  // Only added tables, which stay.
}
