import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createDb, type Db } from './index.js';

const DEFAULT_BASE = 'postgresql://yelio:yelio_local_only@localhost:55432';

/** Creates (if needed) a dedicated test database and applies the real migrations to it. */
export function migrateTestDatabase(name: string): string {
  const url = `${process.env.TEST_DATABASE_URL ?? DEFAULT_BASE}/${name}`;
  const prisma = createRequire(import.meta.url).resolve('prisma/build/index.js');
  execFileSync(process.execPath, [prisma, 'migrate', 'deploy'], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    env: { ...process.env, DATABASE_URL: url },
    stdio: 'pipe',
  });
  return url;
}

export async function resetDatabase(db: Db): Promise<void> {
  const tables = await db.$queryRaw<{ tablename: string }[]>`
    SELECT tablename FROM pg_tables
    WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`;
  const list = tables.map((t) => `"${t.tablename}"`).join(', ');
  await db.$executeRawUnsafe(`TRUNCATE ${list} CASCADE`);
}

export function createTestDb(url: string): Db {
  return createDb(`${url}?connection_limit=20&pool_timeout=30`);
}
