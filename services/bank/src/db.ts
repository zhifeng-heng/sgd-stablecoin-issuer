/**
 * Tiny database adapter: real Postgres semantics either way.
 * - Default: embedded Postgres (PGlite) persisted in a local directory.
 * - When DATABASE_URL is set: a `pg` connection pool against that server.
 *
 * Only `query`, `tx` and `exec` are exposed; all SQL is plain Postgres with $1-style parameters.
 */
import fs from "node:fs";
import path from "node:path";

export interface QueryResult<T> {
  rows: T[];
  rowCount: number;
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<QueryResult<T>>;
  /** Runs one or more statements without parameters (used by migrations). */
  exec(sql: string): Promise<void>;
}

export interface Db extends Queryable {
  kind: "pglite" | "pg";
  /** Runs `fn` inside one transaction: commit on return, rollback on throw. */
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface OpenDbOptions {
  /** When set, use `pg` against this server. */
  databaseUrl?: string;
  /** Directory for the embedded database files. */
  dataDir: string;
  /** Postgres schema to keep this service's tables in when using a shared server. */
  schema: string;
}

export async function openDb(options: OpenDbOptions): Promise<Db> {
  return options.databaseUrl ? openPg(options.databaseUrl, options.schema) : openPglite(options.dataDir);
}

async function openPglite(dataDir: string): Promise<Db> {
  const { PGlite } = await import("@electric-sql/pglite");
  fs.mkdirSync(dataDir, { recursive: true });
  const pg = await PGlite.create(dataDir);

  const wrap = (runner: {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }>;
    exec: (sql: string) => Promise<unknown>;
  }): Queryable => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await runner.query(sql, params);
      return { rows: result.rows as T[], rowCount: result.affectedRows ?? result.rows.length };
    },
    async exec(sql: string) {
      await runner.exec(sql);
    },
  });

  return {
    kind: "pglite",
    ...wrap(pg as never),
    tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      return pg.transaction((tx) => fn(wrap(tx as never))) as Promise<T>;
    },
    async close() {
      await pg.close();
    },
  };
}

async function openPg(databaseUrl: string, schema: string): Promise<Db> {
  if (!/^[a-z_][a-z0-9_]*$/.test(schema)) throw new Error(`Invalid schema name: ${schema}`);
  const { default: pg } = await import("pg");
  const pool = new pg.Pool({
    connectionString: databaseUrl,
    max: Number(process.env.PG_POOL_MAX ?? 10),
    options: `-c search_path=${schema}`,
  });
  // Tables live in the service's own schema, so two services can share one server safely.
  await pool.query(`CREATE SCHEMA IF NOT EXISTS ${schema}`);

  const wrap = (runner: {
    query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount: number | null }>;
  }): Queryable => ({
    async query<T>(sql: string, params: unknown[] = []) {
      const result = await runner.query(sql, params);
      return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
    },
    async exec(sql: string) {
      await runner.query(sql);
    },
  });

  return {
    kind: "pg",
    ...wrap(pool as never),
    async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const result = await fn(wrap(client as never));
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // the original error is the one worth reporting
        }
        throw error;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

/** Applies every `*.sql` file in `dir` once, in name order, each in its own transaction. */
export async function migrate(db: Db, dir: string): Promise<string[]> {
  await db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const applied = new Set(
    (await db.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map((r) => r.name),
  );
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();
  const ran: string[] = [];
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    await db.tx(async (q) => {
      await q.exec(sql);
      await q.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
    });
    ran.push(file);
  }
  return ran;
}

/** int8 comes back as number, bigint or string depending on the driver. Always hand out a safe integer. */
export function toInt(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value as string | bigint);
  if (!Number.isSafeInteger(n)) throw new Error(`Value is not a safe integer: ${String(value)}`);
  return n;
}

export function toIso(value: unknown): string {
  return value instanceof Date ? value.toISOString() : new Date(value as string).toISOString();
}
