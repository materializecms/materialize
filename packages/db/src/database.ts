import { chmod, mkdir, open, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { type Client, createClient } from '@libsql/client'
import { drizzle, type LibSQLDatabase } from 'drizzle-orm/libsql'
import * as tables from './tables.ts'
import { MIGRATIONS } from './tables.ts'

export type Db = LibSQLDatabase<typeof tables>

export interface Database {
  db: Db
  client: Client
  /** Where it lives: `file:…`, `:memory:` or a hosted libSQL URL. */
  url: string
  close: () => void
}

/**
 * Opens a database: `file:path.db` for local SQLite (the default), `:memory:` for tests,
 * or a libSQL / Turso URL for hosted setups. Pending migrations run automatically. `existing`
 * refuses a file that is not a database of Materialize, instead of making a new site in it.
 */
export async function openDatabase(options: {
  url: string
  authToken?: string
  existing?: boolean
}): Promise<Database> {
  if (options.url.startsWith('file:')) await keepPrivate(options.url.slice('file:'.length))
  const client = createClient({ url: options.url, authToken: options.authToken })
  if (options.existing) {
    const known = await client
      .execute("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_materialize_schema'")
      .catch(() => null)
    if (!known?.rows.length) {
      client.close()
      throw new Error('Not a Materialize database')
    }
  }
  await client.execute('PRAGMA foreign_keys = ON')
  if (options.url.startsWith('file:')) await client.execute('PRAGMA journal_mode = WAL')
  await migrate(client)
  return { db: drizzle(client, { schema: tables }), client, url: options.url, close: () => client.close() }
}

/**
 * The database holds accounts, messages and the keys of connected services: a new one can be read
 * only by the user who runs the site, and one made before is closed to everyone outside its group.
 * SQLite gives the files beside it the same permissions; its copies are in backups/.
 */
async function keepPrivate(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  await (await open(path, 'a', 0o600)).close()
  for (const each of [path, `${path}-wal`, `${path}-shm`, join(dirname(path), 'backups')]) {
    const mode = (await stat(each).catch(() => null))?.mode
    // Not ours to change (a mounted folder, another owner): the site works all the same.
    if (mode && mode & 0o007) await chmod(each, mode & 0o770).catch(() => {})
  }
}

async function migrate(client: Client): Promise<void> {
  await client.execute('CREATE TABLE IF NOT EXISTS _materialize_schema (version INTEGER NOT NULL)')
  const row = (await client.execute('SELECT version FROM _materialize_schema LIMIT 1')).rows[0]
  const current = row ? Number(row.version) : 0
  for (let v = current; v < MIGRATIONS.length; v++) {
    const steps = MIGRATIONS[v] ?? []
    await client.batch(
      [
        ...steps,
        current === 0 && v === 0
          ? { sql: 'INSERT INTO _materialize_schema (version) VALUES (?)', args: [v + 1] }
          : { sql: 'UPDATE _materialize_schema SET version = ?', args: [v + 1] },
      ],
      'write',
    )
  }
}
