// Periyodik fiyat isleri (PriceWorker, HistoryBackfiller, FxWorker, FxHistoryBackfiller,
// MetalWorker, CurrencyWorker, CryptoWorker, FundWorker karsiliklari).
// Her tur try/catch icindedir; bir hata sonraki turu durdurmaz. Bir tur hala
// suruyorsa yeni tur baslamaz (ust uste binme yok).

const config = require('./config');
const repo = require('./repo');
const yahoo = require('./yahoo');
const binance = require('./binance');
const tefas = require('./tefas');
const evds = require('./evds');
const clock = require('./clock');
const log = require('./log');
const { sleep } = require('./http');

// Ilk turu hemen, sonra her intervalSeconds'ta bir calistirir. gate() false ise tur atlanir.
function every(name, intervalSeconds, gate, fn) {
  let running = false;
  const tick = async () => {
    if (running) return;
    if (gate && !gate()) {
      log.debug(`[${name}] pencere disi, tur atlaniyor.`);
      return;
    }
    running = true;
    try {
      await fn();
    } catch (e) {
      log.error(`[${name}] turda hata: ${e.message}`);
    } finally {
      running = false;
    }
  };
  tick();
  return setInterval(tick, Math.max(5, intervalSeconds) * 1000);
}

// ---- Hisse piyasalari (BIST / US) ----

async function fetchStock(market, symbol) {
  const price = await yahoo.getPrice(symbol, market.suffix);
  if (price > 0) {
    await repo.updatePrice(market.pricesTable, symbol, price);
    log.debug(`[${market.name}] ${symbol} = ${price}`);
    return true;
  }
  log.warn(`[${market.name}] ${symbol} icin gecerli fiyat alinamadi.`);
  return false;
}

async function stockCycle(market) {
  const symbols = await repo.getSymbols(market.pricesTable);
  if (!symbols.length) return;
  let ok = 0;
  for (const s of symbols) {
    if (await fetchStock(market, s)) ok++;
    if (config.perSymbolDelayMs > 0) await sleep(config.perSymbolDelayMs);
  }
  log.debug(`[${market.name}] tur tamamlandi. Basarili: ${ok}, Basarisiz: ${symbols.length - ok}`);
}

async function backfillSymbol(market, symbol) {
  const bars = await yahoo.getDailyHistory(symbol, market.suffix, market.historyStartDate, market.timeZone);
  if (!bars.length) {
    log.warn(`[${market.name}] ${symbol} icin gecmis veri alinamadi.`);
    return 0;
  }
  return repo.upsertHistory(market.historyTable, symbol, bars);
}

async function backfillAll(market) {
  const symbols = await repo.getSymbols(market.pricesTable);
  let total = 0;
  for (const s of symbols) {
    try {
      total += await backfillSymbol(market, s);
    } catch (e) {
      log.warn(`[${market.name}] ${s} gecmisi yazilamadi: ${e.message}`);
    }
    if (config.perSymbolDelayMs > 0) await sleep(config.perSymbolDelayMs);
  }
  log.info(`[${market.name}] gecmis taramasi tamamlandi (${symbols.length} sembol, ${total} satir).`);
}

// Yeni eklenen sembol: borsa saatine bakmadan anlik fiyat + gecmis.
async function onNewSymbol(market, symbol) {
  log.info(`[${market.name}] yeni sembol: ${symbol}, aninda cekiliyor.`);
  try {
    await fetchStock(market, symbol);
    await backfillSymbol(market, symbol);
  } catch (e) {
    log.error(`[${market.name}] yeni sembol ${symbol} islenirken hata: ${e.message}`);
  }
}

function startMarket(market) {
  every(
    market.name,
    market.intervalSeconds,
    () => !market.onlyDuringMarketHours || clock.isOpen(market.timeZone, market.open, market.close),
    () => stockCycle(market)
  );
  every(`${market.name}-gecmis`, market.historyRefreshHours * 3600, null, () => backfillAll(market));
}

// ---- USD/TRY ----

function startFx() {
  const fx = config.fx;
  every(
    'FX',
    fx.intervalSeconds,
    () => clock.isOpen(fx.timeZone, fx.open, fx.close),
    async () => {
      const rate = await yahoo.getLatestPrice(fx.pair);
      if (!(rate > 0)) return log.warn('[FX] gecerli kur alinamadi.');
      const today = clock.todayInZone(fx.timeZone);
      await repo.upsertFxRate(fx.ratesTable, today, rate);
      log.debug(`[FX] USD/TRY = ${rate} (${today})`);
    }
  );
  every('FX-gecmis', fx.historyRefreshHours * 3600, null, async () => {
    const bars = await yahoo.getDailyHistory(fx.pair, '', fx.historyStartDate, fx.timeZone);
    if (!bars.length) return log.warn('[FX] gecmis veri alinamadi.');
    const n = await repo.upsertFxHistory(fx.historyTable, bars);
    log.info(`[FX] gecmis: ${bars.length} gun cekildi, ${n} satir yazildi.`);
  });
}

// ---- Kiymetli maden: gram_tl = ons_usd * USDTRY / 31.1035 ----

function startMetals() {
  const m = config.metals;
  every(
    'METAL',
    m.intervalSeconds,
    () => clock.isOpen(m.timeZone, m.open, m.close),
    async () => {
      const usdtry = await yahoo.getLatestPrice(m.fxPair);
      if (!(usdtry > 0)) return log.warn('[METAL] USD/TRY alinamadi, tur atlaniyor.');
      for (const [metal, sym] of [['gold', m.gold], ['silver', m.silver]]) {
        const ons = await yahoo.getLatestPrice(sym);
        if (!(ons > 0)) {
          log.warn(`[METAL] ${metal} ons fiyati (${sym}) alinamadi, atlandi.`);
          continue;
        }
        const gram = (ons * usdtry) / m.gramDivisor;
        await repo.upsertMetal(m.table, metal, Math.round(gram * 10000) / 10000);
        log.debug(`[METAL] ${metal} = ${gram.toFixed(4)} TL/gram`);
      }
    }
  );
}

// ---- Doviz (EUR/TRY ...) ----

function startCurrencies() {
  const c = config.currencies;
  every(
    'CUR',
    c.intervalSeconds,
    () => clock.isOpen(c.timeZone, c.open, c.close),
    async () => {
      for (const item of c.items) {
        const price = await yahoo.getLatestPrice(item.pair);
        if (price > 0) {
          await repo.upsertCurrency(c.table, item.code, price);
          log.debug(`[CUR] ${item.code} = ${price}`);
        } else {
          log.warn(`[CUR] ${item.code} (${item.pair}) alinamadi.`);
        }
      }
    }
  );
}

// ---- Kripto (Binance, USD) ----

function startCrypto() {
  const c = config.crypto;
  every('CRYPTO', c.intervalSeconds, null, async () => {
    const symbols = await repo.getSymbols(c.table);
    for (const s of symbols) {
      const price = await binance.getPrice(s, c.quote);
      if (price > 0) {
        await repo.updatePrice(c.table, s, price);
        log.debug(`[CRYPTO] ${s} = ${price} USD`);
      } else {
        log.warn(`[CRYPTO] ${s} icin gecerli fiyat alinamadi.`);
      }
      if (c.perSymbolDelayMs > 0) await sleep(c.perSymbolDelayMs);
    }
  });
}

// ---- TEFAS fonlari ----
// Gunluk tam tarama dailyRunTime'da (ve acilista). Fiyati gelmeyen (0 veya hata)
// fonlar retryIntervalMinutes'ta bir, fiyat gelene ya da sonraki tam taramaya kadar denenir.

// true: fiyat geldi; false: gelmedi (bekleyenlere eklenmeli)
async function fetchFund(code) {
  const f = config.funds;
  const q = await tefas.getFund(code);
  if (q && q.price > 0) {
    await repo.upsertFund(f.table, code, q.title, q.price);
    log.debug(`[FON] ${code} = ${q.price} (${q.title})`);
    return true;
  }
  if (q && q.price === 0) {
    await repo.markFundPriceZero(f.table, code, q.title);
    log.debug(`[FON] ${code} henuz fiyatlanmamis (0), onceki fiyat price_old'a tasindi.`);
  } else {
    log.warn(`[FON] ${code} icin fiyat alinamadi.`);
  }
  return false;
}

async function fundPass(codes) {
  const failed = new Set();
  for (const code of codes) {
    try {
      if (!(await fetchFund(code))) failed.add(code);
    } catch (e) {
      failed.add(code);
      log.warn(`[FON] ${code} yazilamadi: ${e.message}`);
    }
    if (config.funds.perFundDelayMs > 0) await sleep(config.funds.perFundDelayMs);
  }
  return failed;
}

function startFunds() {
  const f = config.funds;
  let pending = new Set();

  const fullScan = async () => {
    const codes = await repo.getFundCodes(f.table);
    pending = await fundPass(codes);
    log.info(`[FON] tam tarama: ${codes.length - pending.size}/${codes.length} fon fiyatlandi.`);
  };

  const loop = async () => {
    const toRun = clock.msUntilNext(f.timeZone, f.dailyRunTime);
    const retry = Math.max(1, f.retryIntervalMinutes) * 60 * 1000;
    const isFull = pending.size === 0 || toRun <= retry;
    setTimeout(async () => {
      try {
        if (isFull) await fullScan();
        else {
          pending = await fundPass([...pending]);
          log.debug(`[FON] tekrar deneme: ${pending.size} fon hala bekliyor.`);
        }
      } catch (e) {
        log.error(`[FON] turda hata: ${e.message}`);
      }
      loop();
    }, isFull ? toRun : retry);
  };

  (async () => {
    if (f.runOnStartup) {
      try {
        await fullScan();
      } catch (e) {
        log.error(`[FON] baslangic turunda hata: ${e.message}`);
      }
    }
    loop();
  })();
}

async function onNewFund(code) {
  log.info(`[FON] yeni fon: ${code}, aninda cekiliyor.`);
  try {
    await fetchFund(code);
  } catch (e) {
    log.error(`[FON] yeni fon ${code} islenirken hata: ${e.message}`);
  }
}

// ---- Aylik enflasyon (TUFE, EVDS) ----
// TUIK ayin 3'unde (tatilse sonraki is gunu) aciklar; tarih hesabi yerine birkac
// saatte bir sorulur, yeni ay yayinlaninca ilk turda yazilir.
function startTufe() {
  const c = config.tufe;
  every('TUFE', c.intervalSeconds, null, async () => {
    const rates = await evds.getMonthlyRates(c.series, c.startYm);
    const changed = await repo.upsertTufe(rates);
    const last = rates[rates.length - 1];
    if (changed) log.info(`[TUFE] ${changed} ay yazildi/guncellendi (son: ${last.ym} %${last.rate}).`);
    else log.debug(`[TUFE] degisiklik yok (son: ${last ? last.ym : '-'}).`);
  });
  every('FAIZ', c.intervalSeconds, null, async () => {
    const rows = await evds.getDailySeries(c.fundingSeries, `${c.startYm}-01`);
    const changed = await repo.upsertFundingRates(rows);
    const last = rows[rows.length - 1];
    if (changed) log.info(`[FAIZ] ${changed} gun yazildi/guncellendi (son: ${last.date} %${last.rate}).`);
    else log.debug(`[FAIZ] degisiklik yok (son: ${last ? last.date : '-'}).`);
  });
}

module.exports = {
  startTufe,
  startMarket,
  startFx,
  startMetals,
  startCurrencies,
  startCrypto,
  startFunds,
  onNewSymbol,
  onNewFund,
};
