// TCMB politika faiziyle gunluk birikim (fund.js ve fundcompare.js ortak kullanir).
const db = require('./db');

// Mevduat faizi stopaji (%). Her gunku faizden dusulur, birikim net faizle yurur.
const WITHHOLDING_PCT = 17.5;

// Sunucunun yerel bugunu 'YYYY-MM-DD'
const localToday = () =>
  new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);

async function loadPolicyRates() {
  try {
    const r = await db.query('SELECT date, rate FROM funding_rates WHERE date <= CURRENT_DATE ORDER BY date');
    return r.rows.map((x) => ({ date: x.date, rate: Number(x.rate) }));
  } catch (e) {
    if (e.code === '42P01') return [];
    throw e;
  }
}

// from..to (dahil) her takvim gunu icin: o gun gecerli yillik oran (tatilde son is
// gununun orani) ve o gunun basindaki carpan. Carpan from'da 1'dir ve her gun
// stopaj sonrasi net oranla (1+net/36500) buyur; iki gun arasi getiri = factor(b) / factor(a).
// rate ve last BRUT orandir (ekranda politika faizi olarak gosterilir).
function buildRateIndex(rows, from, to) {
  const factor = new Map();
  const rate = new Map();
  if (!rows.length) return { factor, rate, last: null };
  let f = 1, j = 0, cur = rows[0].rate; // ilk kayittan oncesi: ilk orani geriye tasi
  const end = new Date(to + 'T00:00:00Z');
  for (const d = new Date(from + 'T00:00:00Z'); d <= end; d.setUTCDate(d.getUTCDate() + 1)) {
    const ds = d.toISOString().slice(0, 10);
    while (j < rows.length && rows[j].date <= ds) cur = rows[j++].rate;
    factor.set(ds, f);
    rate.set(ds, cur);
    f *= 1 + (cur * (1 - WITHHOLDING_PCT / 100)) / 36500;
  }
  return { factor, rate, last: cur };
}

module.exports = { localToday, loadPolicyRates, buildRateIndex };
