// "Her alimi faize / dolara yatirsaydim bugun ne olurdu?" listesi (BIST Fon sekmesi).
//
// Satirlar:
// - Her alim: odenen tutar (komisyon dahil), alis gunundeki politika faizi ve kur.
// - Temettuyle yapilan alim (source='temettu') temettu parasinin kendisidir; temettu
//   ayrica sayilmaz. Henuz hisseye donmemis temettu varsa o kisim ayri satir olur.
// - Satis: hisseden cikan para ayni gun faizden/dolardan da cekilmis sayilir (eksi satir).
// - Bedelsiz: para cikmaz, satir olmaz; onceki alimlarin bugunku adedini buyutur.
const db = require('./db');
const { localToday, loadPolicyRates, buildRateIndex } = require('./rates');

const lastOnOrBefore = (rows, date) => {
  let v = null;
  for (const r of rows) { if (r.date <= date) v = r.rate; else break; }
  return v;
};

async function optional(sql) {
  try {
    return (await db.query(sql)).rows;
  } catch (e) {
    if (e.code === '42P01') return []; // tablo henuz yok
    throw e;
  }
}

async function computeCompare(userId) {
  const [purchases, dividends, priceRows, fxRaw, fxLatest, policy] = await Promise.all([
    db.query(
      `SELECT p.id, p.trade_date AS date, p.symbol, p.quantity, p.total, p.source, p.kind, p.usd_rate,
              COALESCE((SELECT SUM(m.amount) FROM cash_movements m WHERE m.purchase_id = p.id AND m.kind = 'sale'), 0) AS pnl
         FROM purchases p WHERE p.user_id = $1 ORDER BY p.trade_date, p.id`,
      [userId]
    ).then((r) => r.rows),
    db.query(
      "SELECT move_date AS date, symbol, amount FROM cash_movements WHERE user_id = $1 AND kind = 'dividend' AND amount > 0 ORDER BY move_date, id",
      [userId]
    ).then((r) => r.rows),
    db.query('SELECT symbol, price FROM prices').then((r) => r.rows),
    optional('SELECT date, rate FROM fx_rates_history ORDER BY date'),
    optional('SELECT rate FROM fx_rates ORDER BY date DESC LIMIT 1'),
    loadPolicyRates(),
  ]);

  const today = localToday();
  const priceOf = new Map(priceRows.map((r) => [r.symbol, Number(r.price)]));
  const fxRows = fxRaw.map((r) => ({ date: r.date, rate: Number(r.rate) }));
  const usdNow = fxLatest.length && Number(fxLatest[0].rate) > 0 ? Number(fxLatest[0].rate) : lastOnOrBefore(fxRows, today);

  const rows = [];
  const lots = {}; // sembol -> bedelsizde buyutulecek satirlar
  const held = {}; // sembol -> o ana kadarki adet
  for (const p of purchases) {
    const qty = Number(p.quantity);
    const before = held[p.symbol] || 0;
    held[p.symbol] = before + qty;
    if (p.source === 'bedelsiz') {
      if (before > 0) for (const lot of lots[p.symbol] || []) lot.qty *= held[p.symbol] / before;
      continue;
    }
    const sale = p.kind === 'withdraw';
    const row = {
      date: p.date,
      symbol: p.symbol,
      source: sale ? 'withdraw' : p.source,
      amount: sale ? Number(p.total) - Number(p.pnl) : Number(p.total), // satis: -(maliyet + kar)
      usdRate: Number(p.usd_rate) > 0 ? Number(p.usd_rate) : null,
      boughtQty: qty, // kayittaki adet; qty bedelsizle buyuyebilir
      qty,
    };
    rows.push(row);
    (lots[p.symbol] = lots[p.symbol] || []).push(row);
  }

  // Temettu parasi once "temettu" kaynakli alimlara gider; artan kisim nakit durur
  let spent = rows.filter((r) => r.source === 'temettu').reduce((s, r) => s + r.amount, 0);
  for (const d of dividends) {
    const used = Math.min(spent, Number(d.amount));
    spent -= used;
    const left = Number(d.amount) - used;
    if (left >= 0.01) rows.push({ date: d.date, symbol: d.symbol, source: 'dividend', amount: left, usdRate: null, boughtQty: null, qty: null });
  }

  rows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0)); // yeniden eskiye
  const index = policy.length && rows.length ? buildRateIndex(policy, policy[0].date, today) : null;
  const endFactor = index ? index.factor.get(today) : null;

  const out = rows.map((r) => {
    const usdRate = r.usdRate || lastOnOrBefore(fxRows, r.date);
    const f = index ? index.factor.get(r.date) : undefined; // faiz verisinden eski tarih: hesaplanmaz
    const price = priceOf.get(r.symbol);
    return {
      date: r.date,
      symbol: r.symbol,
      source: r.source,
      qty: r.boughtQty,
      amount: r.amount,
      usdRate,
      usdAmount: usdRate ? r.amount / usdRate : null,
      policyRate: f ? index.rate.get(r.date) : null,
      interestValue: f ? (r.amount * endFactor) / f : null,
      usdValue: usdRate && usdNow ? (r.amount / usdRate) * usdNow : null,
      stockValue: r.source === 'dividend' ? r.amount : price > 0 ? r.qty * price : null,
    };
  });

  return { today, usdNow, policyRate: index ? index.last : null, rows: out };
}

module.exports = { computeCompare };
