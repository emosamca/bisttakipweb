// Fiyat okuyucu: eski .NET Windows servisinin (BistPriceService) yerini alir.
// PRICE_FEED_ENABLED=true degilse hicbir sey yapmaz. Iki kaynak ayni tablolara
// ayni anda yazmasin diye, acmadan once .NET servisi durdurulmalidir.
//
// Yazilan tablolar web'in NOTIFY tetikleyicilerini calistirir; arayuz SSE ile
// bugunku gibi canli guncellenir.

const db = require('../db');
const config = require('./config');
const repo = require('./repo');
const workers = require('./workers');
const log = require('./log');

// Ayni kanaldan gelen yeni sembolleri sirayla isle (ayni anda tek istek).
function serial(handler) {
  let chain = Promise.resolve();
  return (payload) => {
    const v = (payload || '').trim();
    if (!v) return;
    chain = chain.then(() => handler(v)).catch(() => {});
  };
}

async function ensureSchema() {
  for (const m of config.markets) {
    await repo.ensureHistoryTable(m.historyTable);
    await repo.ensureNewRowTrigger(m.pricesTable, m.newSymbolFunction, m.newSymbolTrigger, m.newSymbolChannel, 'symbol');
  }
  await repo.ensureFxHistoryTable(config.fx.historyTable);
  const f = config.funds;
  await repo.ensureNewRowTrigger(f.table, f.newFundFunction, f.newFundTrigger, f.newFundChannel, 'code');
}

async function start() {
  if (config.tufe.apiKey) {
    workers.startTufe();
    log.info(`TUFE + fonlama maliyeti: EVDS'den otomatik (${config.tufe.startYm} itibariyle).`);
  } else {
    log.info('TUFE: EVDS_API_KEY yok, enflasyon otomatik cekilmiyor.');
  }

  if (!config.enabled) {
    log.info('KAPALI (PRICE_FEED_ENABLED=true degil); fiyatlari harici servis yaziyor olmali.');
    return;
  }
  await ensureSchema();

  for (const m of config.markets) {
    await db.listen(m.newSymbolChannel, serial((s) => workers.onNewSymbol(m, s)));
    workers.startMarket(m);
  }
  await db.listen(config.funds.newFundChannel, serial((c) => workers.onNewFund(c)));

  workers.startFx();
  workers.startMetals();
  workers.startCurrencies();
  workers.startCrypto();
  workers.startFunds();
  log.info('AKTIF: BIST, US, USD/TRY, maden, doviz, kripto ve fon fiyatlari bu sunucu tarafindan okunuyor.');
}

module.exports = { start };
