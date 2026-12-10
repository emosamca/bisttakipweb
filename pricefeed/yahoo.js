// Yahoo Finance "chart" uc noktasindan anlik ve gecmis fiyat (YahooFinanceClient.cs karsiligi).
// API anahtari gerekmez. Basarisizlikta null / bos liste doner, hata firlatmaz.

const config = require('./config');
const { fetchJson } = require('./http');
const { dateInZone } = require('./clock');
const log = require('./log');

const BASE = 'https://query1.finance.yahoo.com/';
const headers = () => ({ 'User-Agent': config.yahooUserAgent, Accept: 'application/json' });

// Ham sembolu Yahoo formatina cevirir (zaten son ek varsa dokunmaz).
function toYahooSymbol(symbol, suffix) {
  const s = String(symbol).trim().toUpperCase();
  if (!suffix) return s;
  return s.endsWith(suffix.toUpperCase()) ? s : s + suffix;
}

async function getChart(yahooSymbol, query) {
  const url = `${BASE}v8/finance/chart/${encodeURIComponent(yahooSymbol)}?${query}`;
  const body = await fetchJson(url, { headers: headers() });
  const chart = body && body.chart;
  if (!chart) throw new Error('chart alani yok');
  if (chart.error) throw new Error(JSON.stringify(chart.error));
  if (!Array.isArray(chart.result) || chart.result.length === 0) return null;
  return chart.result[0];
}

// Yahoo sembolu icin son fiyat (regularMarketPrice, yoksa chartPreviousClose).
async function getLatestPrice(yahooSymbol) {
  try {
    const res = await getChart(yahooSymbol, 'interval=1d&range=1d');
    if (!res) {
      log.warn(`Yahoo ${yahooSymbol} icin sonuc bulunamadi.`);
      return null;
    }
    const meta = res.meta || {};
    if (typeof meta.regularMarketPrice === 'number') return meta.regularMarketPrice;
    if (typeof meta.chartPreviousClose === 'number') {
      log.debug(`Yahoo ${yahooSymbol}: regularMarketPrice yok, previousClose kullanildi.`);
      return meta.chartPreviousClose;
    }
    log.warn(`Yahoo ${yahooSymbol}: fiyat alani bulunamadi.`);
    return null;
  } catch (e) {
    log.warn(`Yahoo ${yahooSymbol} fiyati alinamadi: ${e.message}`);
    return null;
  }
}

const getPrice = (symbol, suffix) => getLatestPrice(toYahooSymbol(symbol, suffix));

// [fromDate, bugun] araligindaki gunluk kapanislar: [{date, close, adjClose}].
// Tarih, borsanin saat diliminde (exchangeTz) belirlenir.
async function getDailyHistory(symbol, suffix, fromDate, exchangeTz) {
  const yahooSymbol = toYahooSymbol(symbol, suffix);
  const period1 = Math.floor(Date.parse(`${fromDate}T00:00:00Z`) / 1000);
  const period2 = Math.floor(Date.now() / 1000) + 86400;
  try {
    const res = await getChart(yahooSymbol, `period1=${period1}&period2=${period2}&interval=1d`);
    if (!res || !Array.isArray(res.timestamp)) return [];
    const ind = res.indicators || {};
    const closes = (ind.quote && ind.quote[0] && ind.quote[0].close) || [];
    const adj = (ind.adjclose && ind.adjclose[0] && ind.adjclose[0].adjclose) || [];
    const num = (v) => (typeof v === 'number' ? v : null);
    const bars = [];
    const seen = new Map();
    res.timestamp.forEach((ts, i) => {
      const close = num(closes[i]);
      const adjClose = num(adj[i]);
      if (close === null && adjClose === null) return;
      const bar = { date: dateInZone(ts, exchangeTz), close, adjClose };
      // Ayni gun iki kez gelirse (canli bar) sonuncusu kazanir; unnest+ON CONFLICT
      // ayni anahtari iki kez gorurse hata verir.
      if (seen.has(bar.date)) bars[seen.get(bar.date)] = bar;
      else {
        seen.set(bar.date, bars.length);
        bars.push(bar);
      }
    });
    return bars;
  } catch (e) {
    log.warn(`Yahoo gecmis ${yahooSymbol} alinamadi: ${e.message}`);
    return [];
  }
}

module.exports = { toYahooSymbol, getLatestPrice, getPrice, getDailyHistory };
