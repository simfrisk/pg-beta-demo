// Notes app on the OSC PostgreSQL beta. Express + pg, no build step.
const path = require('path');
const express = require('express');
const { Pool } = require('pg');

const PORT = process.env.PORT || 8080;
const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('DATABASE_URL is not set. Bind a parameter store that holds it.');
}

const pool = new Pool({
  connectionString: DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 5000,
  // Bounded so a dead socket during a DB restart fails fast instead of hanging.
  query_timeout: 15000,
});

// An idle client losing its connection (for example during a DB restart)
// emits here. Without this handler the process would crash.
pool.on('error', (err) => {
  console.error(`[pool] idle client error: ${err.code || ''} ${err.message}`);
});

const MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS notes (
        id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        title text NOT NULL,
        body text NOT NULL DEFAULT '',
        meta jsonb NOT NULL DEFAULT '{}'::jsonb,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      );
      CREATE INDEX IF NOT EXISTS notes_created_at_idx ON notes (created_at DESC);
      CREATE INDEX IF NOT EXISTS notes_meta_gin_idx ON notes USING gin (meta);
    `,
  },
];

let migrated = false;
async function migrate() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version int PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const { rows } = await client.query('SELECT version FROM schema_migrations');
    const done = new Set(rows.map((r) => r.version));
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await client.query(m.sql);
      await client.query('INSERT INTO schema_migrations (version) VALUES ($1)', [m.version]);
      console.log(`[migrate] applied version ${m.version}`);
    }
    await client.query('COMMIT');
    migrated = true;
    console.log('[migrate] schema up to date');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

async function migrateWithRetry() {
  for (let attempt = 1; ; attempt++) {
    try {
      await migrate();
      return;
    } catch (err) {
      const wait = Math.min(30000, 1000 * attempt);
      console.error(`[migrate] attempt ${attempt} failed: ${err.message}. Retrying in ${wait} ms`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

const app = express();
app.use(express.json({ limit: '2mb' }));

function dbError(res, err) {
  console.error(`[db] ${err.code || ''} ${err.message}`);
  res.status(503).json({ error: 'database unavailable', detail: err.message });
}

app.get('/health', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT 1 AS ok, version() AS version');
    res.json({ status: 'ok', db: rows[0].ok === 1, migrated, version: rows[0].version });
  } catch (err) {
    res.status(503).json({ status: 'error', migrated, error: err.message });
  }
});

// List and search. q does ILIKE on title and body, tag and run filter on JSONB.
app.get('/api/notes', async (req, res) => {
  const { q, tag, run } = req.query;
  const limit = Math.min(parseInt(req.query.limit, 10) || 50, 500);
  const where = [];
  const params = [];
  if (q) {
    params.push(`%${q}%`);
    where.push(`(title ILIKE $${params.length} OR body ILIKE $${params.length})`);
  }
  if (tag) {
    params.push(JSON.stringify({ tag }));
    where.push(`meta @> $${params.length}::jsonb`);
  }
  if (run) {
    params.push(JSON.stringify({ run }));
    where.push(`meta @> $${params.length}::jsonb`);
  }
  params.push(limit);
  const sql = `SELECT id, title, left(body, 500) AS body, length(body) AS body_length, meta, created_at, updated_at
    FROM notes ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
    ORDER BY created_at DESC LIMIT $${params.length}`;
  try {
    const { rows } = await pool.query(sql, params);
    res.json(rows);
  } catch (err) {
    dbError(res, err);
  }
});

// Counts, optionally filtered by meta run or tag (JSONB containment).
app.get('/api/count', async (req, res) => {
  const filter = {};
  if (req.query.run) filter.run = req.query.run;
  if (req.query.tag) filter.tag = req.query.tag;
  try {
    const { rows } = await pool.query(
      'SELECT count(*)::int AS count FROM notes WHERE meta @> $1::jsonb',
      [JSON.stringify(filter)]
    );
    res.json(rows[0]);
  } catch (err) {
    dbError(res, err);
  }
});

// Return the ids for a run, so a client can check that every acknowledged write exists.
app.get('/api/ids', async (req, res) => {
  if (!req.query.run) return res.status(400).json({ error: 'run is required' });
  try {
    const { rows } = await pool.query('SELECT id FROM notes WHERE meta @> $1::jsonb', [
      JSON.stringify({ run: req.query.run }),
    ]);
    res.json(rows.map((r) => r.id));
  } catch (err) {
    dbError(res, err);
  }
});

app.get('/api/notes/:id', async (req, res) => {
  try {
    const { rows } = await pool.query('SELECT * FROM notes WHERE id = $1', [req.params.id]);
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '22P02') return res.status(404).json({ error: 'not found' });
    dbError(res, err);
  }
});

app.post('/api/notes', async (req, res) => {
  const { title, body = '', meta = {} } = req.body || {};
  if (!title || typeof title !== 'string') return res.status(400).json({ error: 'title is required' });
  try {
    const { rows } = await pool.query(
      'INSERT INTO notes (title, body, meta) VALUES ($1, $2, $3::jsonb) RETURNING *',
      [title, String(body), JSON.stringify(meta)]
    );
    res.status(201).json(rows[0]);
  } catch (err) {
    dbError(res, err);
  }
});

// Bulk insert in one statement using unnest.
app.post('/api/notes/bulk', async (req, res) => {
  const notes = (req.body && req.body.notes) || [];
  if (!Array.isArray(notes) || !notes.length || notes.length > 5000) {
    return res.status(400).json({ error: 'notes must be an array of 1 to 5000 items' });
  }
  try {
    const { rowCount } = await pool.query(
      `INSERT INTO notes (title, body, meta)
       SELECT * FROM unnest($1::text[], $2::text[], $3::jsonb[])`,
      [
        notes.map((n) => String(n.title || 'untitled')),
        notes.map((n) => String(n.body || '')),
        notes.map((n) => JSON.stringify(n.meta || {})),
      ]
    );
    res.status(201).json({ inserted: rowCount });
  } catch (err) {
    dbError(res, err);
  }
});

app.put('/api/notes/:id', async (req, res) => {
  const { title, body, meta } = req.body || {};
  try {
    const { rows } = await pool.query(
      `UPDATE notes SET
         title = COALESCE($2, title),
         body = COALESCE($3, body),
         meta = COALESCE($4::jsonb, meta),
         updated_at = now()
       WHERE id = $1 RETURNING *`,
      [req.params.id, title ?? null, body ?? null, meta === undefined ? null : JSON.stringify(meta)]
    );
    if (!rows.length) return res.status(404).json({ error: 'not found' });
    res.json(rows[0]);
  } catch (err) {
    if (err.code === '22P02') return res.status(404).json({ error: 'not found' });
    dbError(res, err);
  }
});

app.delete('/api/notes/:id', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM notes WHERE id = $1', [req.params.id]);
    if (!rowCount) return res.status(404).json({ error: 'not found' });
    res.status(204).end();
  } catch (err) {
    if (err.code === '22P02') return res.status(404).json({ error: 'not found' });
    dbError(res, err);
  }
});

// Delete every note belonging to a test run (used by the smoke tests to clean up).
app.delete('/api/runs/:run', async (req, res) => {
  try {
    const { rowCount } = await pool.query('DELETE FROM notes WHERE meta @> $1::jsonb', [
      JSON.stringify({ run: req.params.run }),
    ]);
    res.json({ deleted: rowCount });
  } catch (err) {
    dbError(res, err);
  }
});

// Diagnostics: which extensions are available and whether they can be created.
app.get('/api/diag/extensions', async (req, res) => {
  const result = { available: [], tried: {} };
  try {
    const { rows } = await pool.query(
      'SELECT name, default_version, installed_version FROM pg_available_extensions ORDER BY name'
    );
    result.available = rows;
  } catch (err) {
    return dbError(res, err);
  }
  for (const ext of ['pgcrypto', 'uuid-ossp']) {
    try {
      await pool.query(`CREATE EXTENSION IF NOT EXISTS "${ext}"`);
      result.tried[ext] = 'ok';
    } catch (err) {
      result.tried[ext] = `error: ${err.message}`;
    }
  }
  const probes = {
    gen_random_uuid: 'SELECT gen_random_uuid()::text AS v',
    uuid_generate_v4: 'SELECT uuid_generate_v4()::text AS v',
    pgcrypto_digest: "SELECT encode(digest('hello', 'sha256'), 'hex') AS v",
    pgcrypto_crypt: "SELECT crypt('pw', gen_salt('bf')) IS NOT NULL AS v",
  };
  result.probes = {};
  for (const [k, sql] of Object.entries(probes)) {
    try {
      const { rows } = await pool.query(sql);
      result.probes[k] = rows[0].v;
    } catch (err) {
      result.probes[k] = `error: ${err.message}`;
    }
  }
  res.json(result);
});

app.use(express.static(path.join(__dirname, 'public')));

app.listen(PORT, () => {
  console.log(`[app] listening on ${PORT}`);
  migrateWithRetry();
});

process.on('SIGTERM', () => {
  console.log('[app] SIGTERM, closing pool');
  pool.end().finally(() => process.exit(0));
});
