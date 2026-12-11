import { readdir, readFile } from "node:fs/promises";
import pg from "pg";

const MIGRATIONS = new URL("../../../services/migrate/migrations/", import.meta.url);
const SEEDS = new URL("../../../services/migrate/seeds/", import.meta.url);

async function runDir(client: pg.Client, dir: URL) {
  for (const f of (await readdir(dir)).filter((n) => n.endsWith(".sql")).sort()) {
    await client.query(await readFile(new URL(f, dir), "utf8"));
  }
}

export interface TestDatabase {
  pool: pg.Pool;
  url: string;
  drop(): Promise<void>;
}

/**
 * Creates a throwaway database with the real schema and seed data, for integration tests.
 * `adminUrl` must point at a database where the user may CREATE DATABASE.
 */
export async function createTestDatabase(adminUrl: string): Promise<TestDatabase> {
  const name = `concerts_test_${Date.now()}_${Math.floor(Math.random() * 1e5)}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);

  const u = new URL(adminUrl);
  u.pathname = `/${name}`;
  const url = u.toString();

  const setup = new pg.Client({ connectionString: url });
  await setup.connect();
  await runDir(setup, MIGRATIONS);
  await runDir(setup, SEEDS);
  await setup.end();

  const pool = new pg.Pool({ connectionString: url });
  pool.on("error", () => {}); // dropping the database kills idle connections; that is expected here
  return {
    pool,
    url,
    drop: async () => {
      await pool.end();
      await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
      await admin.end();
    },
  };
}
