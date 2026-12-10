// Fiyat tablolari uzerinde okuma/yazma (PriceRepository.cs karsiligi; SQL birebir ayni).
// Tablo adlari config.js'ten gelir (kullanici girdisi degil); degerler parametreyle gecer.

const db = require('../db');

async function getSymbols(table) {
  const r = await db.query(`SELECT symbol FROM ${table} ORDER BY symbol`);
  return r.rows.map((x) => (x.symbol || '').trim()).filter(Boolean);
}

async function updatePrice(table, symbol, price) {
  await db.query(
    `INSERT INTO ${table} (symbol, price, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (symbol)
     DO UPDATE SET price = EXCLUDED.price, updated_at = now()`,
    [symbol, price]
  );
}

// Fiyat tablosuna YENI sembol eklenince kanala bildirim gonderen tetikleyici (idempotent).
// Sadece INSERT'te tetiklenir; okuyucunun kendi UPDATE'leri dongu olusturmaz.
async function ensureNewRowTrigger(table, fn, trigger, channel, column) {
  await db.query(`
    CREATE OR REPLACE FUNCTION ${fn}() RETURNS trigger AS $$
    BEGIN
      PERFORM pg_notify('${channel}', NEW.${column});
      RETURN NULL;
    END;
    $$ LANGUAGE plpgsql;

    DROP TRIGGER IF EXISTS ${trigger} ON ${table};
    CREATE TRIGGER ${trigger}
      AFTER INSERT ON ${table}
      FOR EACH ROW EXECUTE PROCEDURE ${fn}();`);
}

async function ensureHistoryTable(table) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS ${table} (
      symbol      TEXT NOT NULL,
      date        DATE NOT NULL,
      close       NUMERIC(18,4),
      adj_close   NUMERIC(18,4),
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (symbol, date)
    );
    CREATE INDEX IF NOT EXISTS idx_${table}_symbol_date ON ${table}(symbol, date);`);
}

// Bir sembolun gunluk kapanislarini toplu UPSERT eder; yazilan satir sayisini dondurur.
async function upsertHistory(table, symbol, bars) {
  if (!bars.length) return 0;
  const r = await db.query(
    `INSERT INTO ${table} (symbol, date, close, adj_close, updated_at)
     SELECT $1, d, c, a, now()
     FROM unnest($2::date[], $3::numeric[], $4::numeric[]) AS t(d, c, a)
     ON CONFLICT (symbol, date)
     DO UPDATE SET close = EXCLUDED.close, adj_close = EXCLUDED.adj_close, updated_at = now()`,
    [symbol, bars.map((b) => b.date), bars.map((b) => b.close), bars.map((b) => b.adjClose)]
  );
  return r.rowCount;
}

async function upsertFxRate(table, date, rate) {
  await db.query(
    `INSERT INTO ${table} (date, rate, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (date)
     DO UPDATE SET rate = EXCLUDED.rate, updated_at = now()`,
    [date, rate]
  );
}

async function ensureFxHistoryTable(table) {
  await db.query(`
    CREATE TABLE IF NOT EXISTS ${table} (
      date        DATE NOT NULL PRIMARY KEY,
      rate        NUMERIC(18,6) NOT NULL,
      updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
    );`);
}

async function upsertFxHistory(table, bars) {
  const valid = bars.filter((b) => b.close !== null);
  if (!valid.length) return 0;
  const r = await db.query(
    `INSERT INTO ${table} (date, rate, updated_at)
     SELECT d, r, now()
     FROM unnest($1::date[], $2::numeric[]) AS t(d, r)
     ON CONFLICT (date)
     DO UPDATE SET rate = EXCLUDED.rate, updated_at = now()`,
    [valid.map((b) => b.date), valid.map((b) => b.close)]
  );
  return r.rowCount;
}

async function upsertMetal(table, metal, price) {
  await db.query(
    `INSERT INTO ${table} (metal, price, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (metal)
     DO UPDATE SET price = EXCLUDED.price, updated_at = now()`,
    [metal, price]
  );
}

async function upsertCurrency(table, currency, price) {
  await db.query(
    `INSERT INTO ${table} (currency, price, updated_at)
     VALUES ($1, $2, now())
     ON CONFLICT (currency)
     DO UPDATE SET price = EXCLUDED.price, updated_at = now()`,
    [currency, price]
  );
}

async function getFundCodes(table) {
  const r = await db.query(`SELECT code FROM ${table} ORDER BY code`);
  return r.rows.map((x) => (x.code || '').trim()).filter(Boolean);
}

// Fon adini ve fiyatini yazar; price_old da ayni degere yazilir.
async function upsertFund(table, code, title, price) {
  await db.query(
    `INSERT INTO ${table} (code, title, price, price_old, updated_at)
     VALUES ($1, $2, $3, $3, now())
     ON CONFLICT (code)
     DO UPDATE SET title = EXCLUDED.title, price = EXCLUDED.price, price_old = EXCLUDED.price, updated_at = now()`,
    [code, title, price]
  );
}

// Fon henuz fiyatlanmamis (0): mevcut price -> price_old, price = 0.
async function markFundPriceZero(table, code, title) {
  await db.query(
    `INSERT INTO ${table} (code, title, price, price_old, updated_at)
     VALUES ($1, $2, 0, 0, now())
     ON CONFLICT (code)
     DO UPDATE SET title = EXCLUDED.title, price_old = ${table}.price, price = 0, updated_at = now()`,
    [code, title]
  );
}

// Aylik enflasyon oranlarini (%) tufe tablosuna yazar; degismeyen satira dokunmaz.
// Degisen/eklenen satir sayisini dondurur.
async function upsertTufe(rates) {
  if (!rates.length) return 0;
  const r = await db.query(
    `INSERT INTO tufe (ym, rate, updated_at)
     SELECT ym, rate, now() FROM unnest($1::text[], $2::numeric[]) AS t(ym, rate)
     ON CONFLICT (ym) DO UPDATE SET rate = EXCLUDED.rate, updated_at = now()
     WHERE tufe.rate IS DISTINCT FROM EXCLUDED.rate`,
    [rates.map((x) => x.ym), rates.map((x) => x.rate)]
  );
  return r.rowCount;
}

// Gunluk politika faizini yazar (tablo adi eski seriden kalma); degismeyen satira dokunmaz.
async function upsertPolicyRates(rows) {
  if (!rows.length) return 0;
  const r = await db.query(
    `INSERT INTO funding_rates (date, rate, updated_at)
     SELECT date, rate, now() FROM unnest($1::date[], $2::numeric[]) AS t(date, rate)
     ON CONFLICT (date) DO UPDATE SET rate = EXCLUDED.rate, updated_at = now()
     WHERE funding_rates.rate IS DISTINCT FROM EXCLUDED.rate`,
    [rows.map((x) => x.date), rows.map((x) => x.rate)]
  );
  return r.rowCount;
}

module.exports = {
  upsertTufe,
  upsertPolicyRates,
  getSymbols,
  updatePrice,
  ensureNewRowTrigger,
  ensureHistoryTable,
  upsertHistory,
  upsertFxRate,
  ensureFxHistoryTable,
  upsertFxHistory,
  upsertMetal,
  upsertCurrency,
  getFundCodes,
  upsertFund,
  markFundPriceZero,
};
