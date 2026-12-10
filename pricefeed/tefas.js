// TEFAS fon fiyati, tefas.gov.tr resmi JSON API'sinden (FundClient.cs karsiligi).
//   POST https://www.tefas.gov.tr/api/funds/fonFiyatBilgiGetir
//   body: { fonKodu, dil: "TR", periyod: 1 }
// Donus: { title, price } | null. price 0 olabilir (fon o gun henuz fiyatlanmamis);
// bu gercek bir API yanitidir, karari cagiran verir.

const config = require('./config');
const { fetchJson } = require('./http');
const log = require('./log');

async function getFund(code) {
  try {
    const body = await fetchJson('https://www.tefas.gov.tr/api/funds/fonFiyatBilgiGetir', {
      method: 'POST',
      headers: {
        // DIKKAT: charset parametresi OLMAMALI; TEFAS gateway'i
        // "application/json; charset=utf-8" ile 500 "Proxy request failed" donuyor.
        'Content-Type': 'application/json',
        'User-Agent': config.tefasUserAgent,
        Accept: 'application/json',
      },
      body: JSON.stringify({ fonKodu: code, dil: 'TR', periyod: 1 }),
    });
    if (!body || body.errorMessage) {
      log.warn(`Fon ${code}: API hata dondurdu (${body && body.errorMessage}).`);
      return null;
    }
    const list = body.resultList;
    if (!Array.isArray(list) || list.length === 0) {
      log.warn(`Fon ${code}: sonuc bos.`);
      return null;
    }
    // Sonuclar tarihe gore artan sirada; en guncel olan sonuncusu.
    const last = list[list.length - 1];
    const price = Number(last.fiyat);
    if (!Number.isFinite(price) || price < 0) {
      log.warn(`Fon ${code}: gecersiz fiyat.`);
      return null;
    }
    return { title: String(last.fonUnvan || '').trim(), price };
  } catch (e) {
    log.warn(`Fon ${code} fiyati alinamadi: ${e.message}`);
    return null;
  }
}

module.exports = { getFund };
