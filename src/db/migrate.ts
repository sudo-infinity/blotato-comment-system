import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';

// Files opt out of transactional application with a `-- no-transaction` first line.

const MIGRATIONS_DIR = new URL('../../migrations', import.meta.url).pathname;

// A multi-statement string goes through the simple query protocol, which wraps it in an
// implicit transaction, so a `-- no-transaction` file must be sent one statement at a time.
function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let buf = '';
  let inSingle = false;
  let inLineComment = false;
  let dollarTag: string | null = null;

  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i]!;
    const rest = sql.slice(i);

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      buf += ch;
      continue;
    }
    if (dollarTag) {
      buf += ch;
      if (rest.startsWith(dollarTag)) {
        buf += sql.slice(i + 1, i + dollarTag.length);
        i += dollarTag.length - 1;
        dollarTag = null;
      }
      continue;
    }
    if (inSingle) {
      buf += ch;
      if (ch === "'") inSingle = false;
      continue;
    }

    if (ch === '-' && rest.startsWith('--')) { inLineComment = true; buf += ch; continue; }
    if (ch === "'") { inSingle = true; buf += ch; continue; }

    const dollar = /^\$[A-Za-z_]*\$/.exec(rest);
    if (dollar) { dollarTag = dollar[0]; buf += dollarTag; i += dollarTag.length - 1; continue; }

    if (ch === ';') { out.push(buf); buf = ''; continue; }
    buf += ch;
  }

  out.push(buf);
  return out.filter((s) => s.replace(/--[^\n]*/g, '').trim().length > 0);
}

export async function migrate(connectionString: string): Promise<string[]> {
  const client = new pg.Client({ connectionString });
  await client.connect();
  const applied: string[] = [];

  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migration (
        filename    text PRIMARY KEY,
        applied_at  timestamptz NOT NULL DEFAULT now()
      )
    `);

    const done = new Set(
      (await client.query<{ filename: string }>('SELECT filename FROM schema_migration'))
        .rows.map((r) => r.filename),
    );

    const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith('.sql')).sort();

    for (const file of files) {
      if (done.has(file)) continue;

      const sql = await readFile(join(MIGRATIONS_DIR, file), 'utf8');
      const noTransaction = sql.trimStart().startsWith('-- no-transaction');

      if (noTransaction) {
        for (const stmt of splitStatements(sql)) await client.query(stmt);
      } else {
        await client.query(sql);
      }
      await client.query('INSERT INTO schema_migration (filename) VALUES ($1)', [file]);

      applied.push(file);
    }
  } finally {
    await client.end();
  }

  return applied;
}

if (import.meta.filename === process.argv[1]) {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  const applied = await migrate(url);
  console.log(applied.length ? `applied: ${applied.join(', ')}` : 'nothing to apply');
}
