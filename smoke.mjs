#!/usr/bin/env node
// Smoke tests for the PG Beta Notes app.
//
//   node smoke.mjs <app-url>                 basic suite (frontend, health, CRUD, bulk, types, extensions)
//   node smoke.mjs <app-url> --resilience 150
//       polls /health every 2 s and keeps writes in flight for 150 s.
//       Restart the Postgres instance (OSC console or MCP restart-service-instance)
//       while it runs. It reports downtime and whether any acknowledged write was lost.
//
// Needs Node 18 or newer (built-in fetch). Test rows are tagged with a run id and removed at the end.

const BASE = (process.argv[2] || '').replace(/\/$/, '');
if (!BASE.startsWith('http')) {
  console.error('usage: node smoke.mjs <app-url> [--resilience <seconds>]');
  process.exit(2);
}
const RUN = 'smoke-' + new Date().toISOString().replace(/[:.]/g, '-');
let failures = 0;

function report(name, ok, detail = '') {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`);
}

async function req(method, path, body, timeoutMs = 20000) {
  const r = await fetch(BASE + path, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { status: r.status, text, json };
}

async function step(name, fn) {
  try {
    await fn();
  } catch (err) {
    report(name, false, 'threw: ' + err.message);
  }
}

async function basic() {
  console.log(`Target ${BASE}, run id ${RUN}\n`);

  await step('frontend loads', async () => {
    const r = await req('GET', '/');
    report('frontend loads', r.status === 200 && r.text.includes('PG Beta Notes'), `HTTP ${r.status}`);
  });

  await step('health', async () => {
    const r = await req('GET', '/health');
    const v = r.json && r.json.version;
    report('health returns 200 and version', r.status === 200 && /PostgreSQL \d+/.test(v || ''), v || r.text);
  });

  await step('CRUD round trip', async () => {
    const marker = 'zebra' + Date.now();
    const c = await req('POST', '/api/notes', { title: 'Smoke ' + marker, body: 'created by smoke', meta: { run: RUN, tag: 'crud' } });
    report('create', c.status === 201 && c.json && c.json.id, `HTTP ${c.status}`);
    const id = c.json.id;
    const g = await req('GET', '/api/notes/' + id);
    report('read', g.status === 200 && g.json.title === 'Smoke ' + marker, `HTTP ${g.status}`);
    const u = await req('PUT', '/api/notes/' + id, { body: 'edited by smoke' });
    report('update', u.status === 200 && u.json.body === 'edited by smoke' && u.json.updated_at > u.json.created_at, `HTTP ${u.status}`);
    const s = await req('GET', '/api/notes?q=' + marker.toUpperCase());
    report('search (ILIKE, case-insensitive)', s.status === 200 && s.json.some((n) => n.id === id), `${s.json ? s.json.length : '?'} hits`);
    const d = await req('DELETE', '/api/notes/' + id);
    const g2 = await req('GET', '/api/notes/' + id);
    report('delete', d.status === 204 && g2.status === 404, `DELETE ${d.status}, then GET ${g2.status}`);
  });

  await step('bulk', async () => {
    const t0 = Date.now();
    const one = await req('POST', '/api/notes/bulk', {
      notes: Array.from({ length: 500 }, (_, i) => ({ title: `bulk ${i}`, body: 'batch', meta: { run: RUN, tag: 'bulk' } })),
    });
    const tBatch = Date.now() - t0;
    const t1 = Date.now();
    const results = [];
    let next = 0;
    async function worker() {
      while (next < 500) {
        const i = next++;
        const r = await req('POST', '/api/notes', { title: `parallel ${i}`, meta: { run: RUN, tag: 'bulk' } });
        results.push(r.status);
      }
    }
    await Promise.all(Array.from({ length: 20 }, worker));
    const tPar = Date.now() - t1;
    const ok = results.filter((s) => s === 201).length;
    const c = await req('GET', `/api/count?run=${RUN}&tag=bulk`);
    report('bulk 500 in one batch + 500 with 20 parallel requests, count matches',
      one.json && one.json.inserted === 500 && ok === 500 && c.json.count === 1000,
      `batch ${tBatch} ms, parallel ${tPar} ms (${ok}/500 ok), count ${c.json && c.json.count}`);
  });

  await step('data types', async () => {
    const meta = { run: RUN, tag: 'types', nested: { level: 2, list: [1, 2, 3] }, flag: true };
    const a = await req('POST', '/api/notes', { title: 'JSONB note', meta });
    const j = await req('GET', `/api/notes?run=${RUN}&tag=types`);
    const got = j.json && j.json.find((n) => n.id === a.json.id);
    // JSONB stores keys in its own order, so compare values, not the serialized string.
    const sameNested = got && got.meta.nested.level === 2 && got.meta.nested.list.join() === '1,2,3' && got.meta.flag === true;
    report('JSONB round trip and @> query', sameNested, `found ${j.json ? j.json.length : 0}, stored ${got && JSON.stringify(got.meta)}`);

    const uni = 'Smörgåsbord på Åland, öl och 🎉🚀 中文 עברית';
    const b = await req('POST', '/api/notes', { title: uni, body: uni, meta: { run: RUN, tag: 'types' } });
    const b2 = await req('GET', '/api/notes/' + b.json.id);
    const s = await req('GET', '/api/notes?q=' + encodeURIComponent('smörgåsBORD'));
    report('unicode and emoji', b2.json.title === uni && b2.json.body === uni, b2.json.title);
    report('ILIKE on non-ASCII (å, ö case fold)', s.json && s.json.some((n) => n.id === b.json.id), `${s.json ? s.json.length : '?'} hits`);

    const big = 'x'.repeat(50000) + 'ÅÄÖ🎉'.repeat(12500);
    const c = await req('POST', '/api/notes', { title: 'long text', body: big, meta: { run: RUN, tag: 'types' } });
    const c2 = await req('GET', '/api/notes/' + c.json.id);
    report('long text (~150 KB UTF-8)', c2.json.body === big, `${Buffer.byteLength(big)} bytes sent, ${Buffer.byteLength(c2.json.body)} bytes back`);
  });

  await step('extensions', async () => {
    const r = await req('GET', '/api/diag/extensions');
    const e = r.json;
    console.log(`      available extensions: ${e.available.length} (${e.available.map((x) => x.name).join(', ')})`);
    console.log(`      CREATE EXTENSION: ${JSON.stringify(e.tried)}`);
    console.log(`      probes: ${JSON.stringify(e.probes)}`);
    report('pgcrypto', e.tried.pgcrypto === 'ok' && /^[0-9a-f]{64}$/.test(e.probes.pgcrypto_digest), e.tried.pgcrypto);
    report('uuid-ossp', e.tried['uuid-ossp'] === 'ok' && /^[0-9a-f-]{36}$/.test(e.probes.uuid_generate_v4), e.tried['uuid-ossp']);
    report('gen_random_uuid (native)', /^[0-9a-f-]{36}$/.test(e.probes.gen_random_uuid), e.probes.gen_random_uuid);
  });

  await step('cleanup', async () => {
    const r = await req('DELETE', '/api/runs/' + RUN);
    console.log(`\ncleanup: deleted ${r.json && r.json.deleted} test rows`);
  });

  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
}

async function resilience(seconds) {
  console.log(`Resilience run ${RUN} for ${seconds} s against ${BASE}`);
  console.log('Restart the Postgres instance now. Polling /health every 2 s, 5 writers in flight.\n');
  const end = Date.now() + seconds * 1000;
  const acked = new Set();
  let unknown = 0, rejected = 0, seq = 0;
  const healthLog = [];

  async function writer() {
    while (Date.now() < end) {
      const n = seq++;
      try {
        const r = await req('POST', '/api/notes', { title: `resilience ${n}`, meta: { run: RUN, seq: n } }, 20000);
        if (r.status === 201) acked.add(r.json.id);
        else { rejected++; await new Promise((x) => setTimeout(x, 500)); }
      } catch {
        unknown++;
        await new Promise((x) => setTimeout(x, 500));
      }
    }
  }

  async function poller() {
    const start = Date.now();
    while (Date.now() < end) {
      const t = Date.now();
      let ok = false, detail = '';
      try {
        const r = await req('GET', '/health', null, 4000);
        ok = r.status === 200;
        detail = ok ? '' : (r.json && r.json.error) || `HTTP ${r.status}`;
      } catch (err) {
        detail = err.name === 'TimeoutError' ? 'timeout' : err.message;
      }
      healthLog.push({ t, ok, detail });
      const prev = healthLog[healthLog.length - 2];
      if (!prev || prev.ok !== ok) {
        console.log(`${new Date(t).toISOString()}  +${((t - start) / 1000).toFixed(0)}s  health ${ok ? 'OK' : 'DOWN: ' + detail}`);
      }
      await new Promise((x) => setTimeout(x, Math.max(0, 2000 - (Date.now() - t))));
    }
  }

  await Promise.all([poller(), ...Array.from({ length: 5 }, writer)]);

  // Downtime: from the last OK before the first failure to the first OK after the last failure.
  const firstBad = healthLog.findIndex((h) => !h.ok);
  let downtime = 0;
  if (firstBad >= 0) {
    let lastBad = healthLog.length - 1;
    while (lastBad >= 0 && healthLog[lastBad].ok) lastBad--;
    const from = firstBad > 0 ? healthLog[firstBad - 1].t : healthLog[firstBad].t;
    const to = lastBad + 1 < healthLog.length ? healthLog[lastBad + 1].t : Date.now();
    downtime = (to - from) / 1000;
  }
  const failedPolls = healthLog.filter((h) => !h.ok).length;

  // Give the DB a moment if it is still coming back, then verify every acknowledged write.
  let ids = null;
  for (let i = 0; i < 30 && !ids; i++) {
    try {
      const r = await req('GET', '/api/ids?run=' + RUN);
      if (r.status === 200) ids = new Set(r.json);
    } catch {}
    if (!ids) await new Promise((x) => setTimeout(x, 2000));
  }
  if (!ids) { report('verify acknowledged writes', false, 'app never recovered'); return; }
  const lost = [...acked].filter((id) => !ids.has(id));
  console.log(`\nhealth polls: ${healthLog.length}, failed: ${failedPolls}, downtime window: ~${downtime.toFixed(0)} s`);
  console.log(`writes: attempted ${seq}, acknowledged ${acked.size}, rejected with 503 ${rejected}, unknown outcome (timeout/network) ${unknown}`);
  console.log(`rows in DB for this run: ${ids.size} (rows beyond acknowledged ones are writes that committed but whose reply was lost)`);
  report('restart observed', failedPolls > 0, failedPolls ? '' : 'no failed health poll, was the DB restarted?');
  report('app recovered without restart', healthLog.length > 0 && healthLog[healthLog.length - 1].ok);
  report('zero acknowledged writes lost', lost.length === 0, `${lost.length} lost`);
  console.log('\nTest rows kept for inspection. Remove with: curl -X DELETE ' + BASE + '/api/runs/' + RUN);
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
}

const i = process.argv.indexOf('--resilience');
if (i > 0) await resilience(parseInt(process.argv[i + 1], 10) || 150);
else await basic();
process.exit(failures ? 1 : 0);
