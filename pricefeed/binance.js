// Binance public API'den anlik kripto fiyati, USD cinsinden (BinanceClient.cs karsiligi).
//   GET /api/v3/ticker/price?symbol=<SYMBOL>USDT -> { symbol, price: "..." }

const { fetchJson } = require('./http');
const log = require('./log');

async function getPrice(symbol, quote = 'USDT') {
  const pair = String(symbol).trim().toUpperCase() + quote;
  const url = `https://api.binance.com/api/v3/ticker/price?symbol=${encodeURIComponent(pair)}`;
  try {
    const body = await fetchJson(url, { headers: { Accept: 'application/json' } });
    if (!body || body.price === undefined) {
      log.warn(`Binance ${pair}: price alani yok.`);
      return null;
    }
    const price = Number(body.price);
    if (!Number.isFinite(price)) {
      log.warn(`Binance ${pair}: price ('${body.price}') cozumlenemedi.`);
      return null;
    }
    return price;
  } catch (e) {
    log.warn(`Binance ${pair} fiyati alinamadi: ${e.message}`);
    return null;
  }
}

module.exports = { getPrice };
