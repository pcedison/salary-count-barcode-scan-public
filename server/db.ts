import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "@shared/schema";
import { shouldDisablePreparedStatements } from "./config/databaseUrl";
import { createLogger } from "./utils/logger";

const log = createLogger('db');

if (!process.env.DATABASE_URL) {
  throw new Error(
    "DATABASE_URL must be set. Did you forget to provision a database?",
  );
}

const databaseUrl = process.env.DATABASE_URL;

// Determine SSL config based on the host:
//   - Local (localhost/127.0.0.1/::1): no SSL needed.
//   - External (Supabase, hosted PG): enforce SSL encryption with certificate
//     validation enabled by default (rejectUnauthorized: true).
//   - Set PGSSLREJECT_UNAUTHORIZED=false to opt out of cert validation when
//     the hosted pooler presents an untrusted certificate chain (e.g. Supabase /
//     Zeabur). A warning is emitted so the operator is aware of the trade-off.
function buildSslConfig(url: string): boolean | { rejectUnauthorized: boolean } {
  try {
    const hostname = new URL(url).hostname.replace(/^\[|\]$/g, '');
    const isLocal =
      hostname === 'localhost' ||
      hostname === '127.0.0.1' ||
      hostname === '::1';
    if (isLocal) return false;

    const rejectUnauthorized =
      process.env.PGSSLREJECT_UNAUTHORIZED !== 'false';

    if (!rejectUnauthorized) {
      log.warn(
        'PGSSLREJECT_UNAUTHORIZED=false: SSL certificate validation is disabled. ' +
        'This is insecure — only use this setting when your hosted pooler presents ' +
        'an untrusted certificate chain that cannot be resolved another way.'
      );
    }

    return { rejectUnauthorized };
  } catch {
    return false;
  }
}

/**
 * DATABASE_POOL_MAX caps the connections one server instance keeps (postgres-js
 * default 10). A clock-in is one statement; with fewer connections each one is
 * reused more often, so it is more likely to be open already and to hold the
 * prepared statement, instead of paying a new TLS connection (several round
 * trips to Tokyo) or a first-time prepare. Unset keeps the default.
 */
export function resolvePoolMax(value = process.env.DATABASE_POOL_MAX): number | undefined {
  if (!value) return undefined;
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 50 ? parsed : undefined;
}

const poolMax = resolvePoolMax();

const postgresOptions = {
  ssl: buildSslConfig(databaseUrl),
  ...(poolMax ? { max: poolMax } : {}),
  ...(shouldDisablePreparedStatements(databaseUrl) ? { prepare: false as const } : {}),
};

export const sql = postgres(databaseUrl, postgresOptions);

/**
 * Drizzle sends every query through sql.unsafe(), which postgres-js leaves
 * unprepared. An unprepared query with parameters costs two round trips to the
 * database (describe, then execute), about 40 ms each from Cloud Run in Taiwan
 * to Supabase in Tokyo. Where the connection allows prepared statements (not the
 * Supabase transaction pooler on port 6543), prepare them: postgres-js keeps
 * them per connection, so a repeated query costs one round trip.
 */
export function withPreparedStatements(client: postgres.Sql): postgres.Sql {
  return new Proxy(client, {
    get(target, prop, receiver) {
      if (prop !== 'unsafe') return Reflect.get(target, prop, receiver);
      return (query: string, args?: unknown, options?: Record<string, unknown>) =>
        Array.isArray(args)
          ? target.unsafe(query, args as never[], { prepare: true, ...(options ?? {}) })
          : target.unsafe(query, [], { prepare: true, ...((args as Record<string, unknown>) ?? {}) });
    }
  });
}

const preparedStatementsAllowed = !('prepare' in postgresOptions);
export const db = drizzle(preparedStatementsAllowed ? withPreparedStatements(sql) : sql, { schema });
