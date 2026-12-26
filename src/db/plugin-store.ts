import { createHash } from 'node:crypto';
import type pg from 'pg';
import { config } from '../config.js';
import { inTransaction } from './transaction.js';

const MIGRATION_LOCK_ID = 7340122;
const TIMEOUT_MS = 30_000;

export interface PluginStore {
  /** Runs one statement in the plugin's own schema and returns its rows. */
  query(sql: string, params?: unknown[]): Promise<Record<string, unknown>[]>;
}

/** The PostgreSQL schema that holds the tables of one plugin, next to the index schema. */
export function pluginSchema(plugin: string, base: string = config.database.schema): string {
  const name = `${base}_plugin_${plugin.replaceAll('-', '_')}`;
  if (!/^[A-Za-z0-9_]+$/.test(name) || name.length > 63) throw new Error(`plugin "${plugin}" cannot have tables: its schema name "${name}" must be letters, digits and _, at most 63 characters`);
  return name;
}

const checksum = (sql: string): string => createHash('md5').update(sql.trim()).digest('hex');

/** Applies the migrations that this schema has not seen yet, in order, all or none. */
async function migrate(pool: pg.Pool, schema: string, migrations: readonly string[]): Promise<void> {
  await inTransaction(pool, async (client) => {
    await client.query('SELECT pg_advisory_xact_lock($1)', [MIGRATION_LOCK_ID]);
    await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
    await client.query(`SELECT set_config('search_path', $1, true)`, [`"${schema}"`]);
    await client.query('CREATE TABLE IF NOT EXISTS plugin_migrations (version INT PRIMARY KEY, checksum TEXT NOT NULL, applied_at TIMESTAMPTZ NOT NULL DEFAULT now())');
    const { rows } = await client.query<{ version: number; checksum: string }>('SELECT version, checksum FROM plugin_migrations ORDER BY version');
    for (const { version, checksum: applied } of rows) {
      const sql = migrations[version - 1];
      if (sql === undefined) throw new Error(`${schema} has migration ${version}, this plugin only knows ${migrations.length}: it is an older version of the plugin`);
      if (checksum(sql) !== applied) throw new Error(`migration ${version} changed after it was applied to ${schema}: restore it and add a new one`);
    }
    for (let version = rows.length + 1; version <= migrations.length; version++) {
      const sql = migrations[version - 1]!;
      try {
        await client.query(sql);
      } catch (err) {
        throw new Error(`migration ${version} of ${schema} failed`, { cause: err });
      }
      await client.query('INSERT INTO plugin_migrations (version, checksum) VALUES ($1, $2)', [version, checksum(sql)]);
    }
  });
}

/**
 * Read-write access to a plugin's own schema. The migrations run before the first query, so loading a
 * plugin needs no database. `search_path` holds only that schema: unqualified names never reach the index tables.
 */
export function openPluginStore(pool: pg.Pool, plugin: string, migrations: readonly string[], schema: string = pluginSchema(plugin)): PluginStore {
  let ready: Promise<void> | undefined;
  return {
    async query(sql, params = []) {
      ready ??= migrate(pool, schema, migrations);
      try {
        await ready;
      } catch (err) {
        ready = undefined; // the database may be back for the next call
        throw err;
      }
      return inTransaction(pool, async (client) => {
        await client.query(`SELECT set_config('search_path', $1, true), set_config('statement_timeout', $2, true)`, [`"${schema}"`, String(TIMEOUT_MS)]);
        return (await client.query<Record<string, unknown>>(sql, params)).rows;
      });
    },
  };
}

/** A store to hand out before the plugin is loaded. It works once `attach` has named the plugin and its migrations. */
export function deferredPluginStore(pool: pg.Pool): { store: PluginStore; attach(plugin: string, migrations?: readonly string[]): void } {
  let target: PluginStore | undefined;
  return {
    store: {
      async query(sql, params) {
        if (!target) throw new Error('`store` needs `migrations` in the returned plugin, and works only after the plugin is loaded');
        return target.query(sql, params);
      },
    },
    attach(plugin, migrations) {
      if (migrations?.length) target = openPluginStore(pool, plugin, migrations);
    },
  };
}
