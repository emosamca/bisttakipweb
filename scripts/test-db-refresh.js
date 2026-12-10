// Test veritabanini canlinin birebir kopyasiyla yeniler: npm run test:db
// Canli (.env) salt okunur acilir; yazma yalnizca .env.test'teki yerel "_test" veritabanina yapilir.
// pg_dump yerine pg paketi kullanilir: yerel pg_dump (17) canli sunucudan (18) eski.
const fs = require('fs');
const path = require('path');
const dotenv = require('dotenv');
const { Client } = require('pg');
const { ROOT, loadTestEnv } = require('./test-env');

const target = loadTestEnv();
const liveUrl = dotenv.parse(fs.readFileSync(path.join(ROOT, '.env'))).DATABASE_URL;
const local = { connectionString: process.env.DATABASE_URL, ssl: false };
const id = (name) => `"${name.replace(/"/g, '""')}"`;

async function connectLive() {
  const base = {
    connectionString: liveUrl,
    options: '-c default_transaction_read_only=on',
    connectionTimeoutMillis: 10000,
  };
  // db.js gibi: once SSL, sunucu desteklemiyorsa SSL'siz
  const secure = new Client({ ...base, ssl: { rejectUnauthorized: false } });
  try {
    await secure.connect();
    return secure;
  } catch (e) {
    await secure.end().catch(() => {});
    if (!/does not support SSL/i.test(e.message)) throw e;
  }
  const plain = new Client({ ...base, ssl: false });
  await plain.connect();
  return plain;
}

async function createDatabase() {
  const url = new URL(process.env.DATABASE_URL);
  url.pathname = '/postgres';
  const admin = new Client({ connectionString: url.href, ssl: false });
  await admin.connect();
  try {
    const r = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [target.database]);
    if (r.rows.length) return;
    await admin.query(`CREATE DATABASE ${id(target.database)} ENCODING 'UTF8' TEMPLATE template0`);
    console.log(`[test] ${target.database} olusturuldu.`);
  } finally {
    await admin.end();
  }
}

// Semayi uygulamanin kendi koduyla kurar (boylece sema kodu da denenmis olur).
async function createSchema() {
  const db = require('../db');
  const config = require('../pricefeed/config');
  const repo = require('../pricefeed/repo');
  await db.init();
  for (const m of config.markets) await repo.ensureHistoryTable(m.historyTable);
  await repo.ensureFxHistoryTable(config.fx.historyTable);
}

async function tableColumns(client) {
  const r = await client.query(`
    SELECT c.table_name, c.column_name
    FROM information_schema.columns c
    JOIN information_schema.tables t USING (table_schema, table_name)
    WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.is_generated = 'NEVER'
    ORDER BY c.table_name, c.ordinal_position`);
  const tables = new Map();
  for (const { table_name: t, column_name: c } of r.rows) {
    if (!tables.has(t)) tables.set(t, []);
    tables.get(t).push(c);
  }
  return tables;
}

async function copy(live, test) {
  const source = await tableColumns(live);
  const dest = await tableColumns(test);

  const missing = [];
  for (const [t, cols] of source) {
    if (!dest.has(t)) missing.push(t);
    else missing.push(...cols.filter((c) => !dest.get(t).includes(c)).map((c) => `${t}.${c}`));
  }
  if (missing.length) throw new Error(`Canlida olup test semasinda olmayanlar: ${missing.join(', ')}`);

  await test.query('SET LOCAL session_replication_role = replica'); // tetikleyici ve FK denetimi kapali
  await test.query(`TRUNCATE ${[...dest.keys()].map(id).join(', ')} RESTART IDENTITY`);

  let total = 0;
  for (const [t, cols] of source) {
    // JSON metin olarak tasinir; sayilar JS'e cevrilmedigi icin hassasiyet kaybolmaz
    const r = await live.query(`SELECT count(*)::int AS n, coalesce(json_agg(x), '[]')::text AS data FROM ${id(t)} x`);
    const { n, data } = r.rows[0];
    const list = cols.map(id).join(', ');
    await test.query(
      `INSERT INTO ${id(t)} (${list}) OVERRIDING SYSTEM VALUE
       SELECT ${list} FROM json_populate_recordset(NULL::${id(t)}, $1::json)`,
      [data]
    );
    const got = (await test.query(`SELECT count(*)::int AS n FROM ${id(t)}`)).rows[0].n;
    if (got !== n) throw new Error(`${t}: canli ${n} satir, test ${got} satir`);
    console.log(`  ${t.padEnd(28)} ${n}`);
    total += n;
  }

  const seqs = await live.query(
    "SELECT sequencename AS name, last_value FROM pg_sequences WHERE schemaname = 'public' AND last_value IS NOT NULL"
  );
  for (const s of seqs.rows) {
    const r = await test.query('SELECT to_regclass($1) IS NOT NULL AS ok', [id(s.name)]);
    if (!r.rows[0].ok) throw new Error(`Sayac test semasinda yok: ${s.name}`);
    await test.query('SELECT setval($1::regclass, $2)', [id(s.name), s.last_value]);
  }
  return `${source.size} tablo, ${total} satir kopyalandi; satir sayilari canliyla ayni.`;
}

async function main() {
  if (!liveUrl) throw new Error('.env icinde DATABASE_URL yok');
  await createDatabase();
  await createSchema();

  const live = await connectLive();
  const test = new Client(local);
  try {
    await test.connect();
    await live.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await test.query('BEGIN');
    const summary = await copy(live, test);
    await test.query('COMMIT'); // hata olursa baglanti kapanir, test verisi eski haliyle kalir
    console.log(`[test] ${summary}`);
  } finally {
    await live.end().catch(() => {});
    await test.end().catch(() => {});
  }
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error('[test] HATA:', e.message);
    process.exit(1);
  }
);
