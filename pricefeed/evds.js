// TCMB EVDS istemcisi: aylik TUFE endeksini ceker. Anahtar istek basliginda ('key')
// gonderilir. Eski evds2 adresi artik HTML donduruyor; API evds3'te.

const config = require('./config');
const { fetchJson } = require('./http');

// 'YYYY-MM' -> EVDS tarih bicimi 'DD-MM-YYYY' (ayin 1'i)
const toEvdsDate = (ym) => `01-${ym.slice(5, 7)}-${ym.slice(0, 4)}`;

// Bir onceki ay ('YYYY-MM')
function prevYm(ym) {
  let y = Number(ym.slice(0, 4));
  let m = Number(ym.slice(5, 7)) - 1;
  if (m === 0) { m = 12; y -= 1; }
  return `${y}-${String(m).padStart(2, '0')}`;
}

// fromYm dahil, yayinlanmis tum aylarin endeksi: [{ ym: 'YYYY-MM', value }]
async function getMonthlyIndex(series, fromYm) {
  const c = config.tufe;
  const end = new Date();
  const endStr = `${String(end.getDate()).padStart(2, '0')}-${String(end.getMonth() + 1).padStart(2, '0')}-${end.getFullYear() + 1}`;
  const url = `${c.baseUrl}series=${series}&startDate=${toEvdsDate(fromYm)}&endDate=${endStr}&type=json`;
  const data = await fetchJson(url, { headers: { key: c.apiKey } });
  const field = series.replace(/\./g, '_');
  const out = [];
  for (const it of (data && data.items) || []) {
    const [y, m] = String(it.Tarih || '').split('-');
    const v = Number(it[field]);
    if (!y || !m || it[field] == null || !Number.isFinite(v) || v <= 0) continue; // henuz yayinlanmamis
    out.push({ ym: `${y}-${m.padStart(2, '0')}`, value: v });
  }
  return out.sort((a, b) => (a.ym < b.ym ? -1 : 1));
}

// startYm'den itibaren aylik oranlar (%): oran = endeks / onceki ay endeksi - 1
async function getMonthlyRates(series, startYm) {
  const idx = await getMonthlyIndex(series, prevYm(startYm));
  const rates = [];
  for (let i = 1; i < idx.length; i++) {
    if (idx[i].ym < startYm || idx[i - 1].ym !== prevYm(idx[i].ym)) continue;
    rates.push({ ym: idx[i].ym, rate: Math.round((idx[i].value / idx[i - 1].value - 1) * 1e6) / 1e4 });
  }
  return rates;
}

// Is gunu serisi (or. TP.APIFON4): fromDate ('YYYY-MM-DD') dahil -> [{ date: 'YYYY-MM-DD', rate }]
async function getDailySeries(series, fromDate) {
  const c = config.tufe;
  const [y, m, d] = fromDate.split('-');
  const end = new Date();
  const endStr = `${String(end.getDate()).padStart(2, '0')}-${String(end.getMonth() + 1).padStart(2, '0')}-${end.getFullYear() + 1}`;
  const url = `${c.baseUrl}series=${series}&startDate=${d}-${m}-${y}&endDate=${endStr}&type=json`;
  const data = await fetchJson(url, { headers: { key: c.apiKey } });
  const field = series.replace(/\./g, '_');
  const out = [];
  for (const it of (data && data.items) || []) {
    const p = String(it.Tarih || '').split('-'); // DD-MM-YYYY
    const v = Number(it[field]);
    if (p.length !== 3 || it[field] == null || !Number.isFinite(v) || v <= 0) continue;
    out.push({ date: `${p[2]}-${p[1]}-${p[0]}`, rate: v });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : 1));
}

module.exports = { getMonthlyIndex, getMonthlyRates, getDailySeries };
