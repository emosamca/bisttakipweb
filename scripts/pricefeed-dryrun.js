// Fiyat okuyucu istemcilerini VERITABANINA YAZMADAN dener: her kaynaktan birkac
// fiyat ceker ve ekrana basar. Kullanim:
//   node scripts/pricefeed-dryrun.js [BIST_SEMBOL] [US_SEMBOL] [KRIPTO] [FON_KODU]

const yahoo = require('../pricefeed/yahoo');
const binance = require('../pricefeed/binance');
const tefas = require('../pricefeed/tefas');
const clock = require('../pricefeed/clock');
const config = require('../pricefeed/config');

const [bist = 'THYAO', us = 'AAPL', coin = 'BTC', fon = 'TTE'] = process.argv.slice(2);

(async () => {
  const rows = [];
  const add = (label, value) => rows.push({ kaynak: label, deger: value === null ? 'ALINAMADI' : value });

  add(`BIST ${bist}`, await yahoo.getPrice(bist, '.IS'));
  add(`US ${us}`, await yahoo.getPrice(us, ''));
  const usdtry = await yahoo.getLatestPrice('USDTRY=X');
  add('USD/TRY', usdtry);
  add('EUR/TRY', await yahoo.getLatestPrice('EURTRY=X'));
  const gold = await yahoo.getLatestPrice('GC=F');
  const silver = await yahoo.getLatestPrice('SI=F');
  add('Altin gram TL', gold && usdtry ? +((gold * usdtry) / config.metals.gramDivisor).toFixed(4) : null);
  add('Gumus gram TL', silver && usdtry ? +((silver * usdtry) / config.metals.gramDivisor).toFixed(4) : null);
  add(`Kripto ${coin} (USD)`, await binance.getPrice(coin));
  const f = await tefas.getFund(fon);
  add(`Fon ${fon}`, f ? `${f.price} (${f.title})` : null);
  console.table(rows);

  const hist = await yahoo.getDailyHistory(bist, '.IS', '2026-11-01', 'Europe/Istanbul');
  console.log(`BIST ${bist} gecmis: ${hist.length} gun; son 3:`, hist.slice(-3));
  const fxh = await yahoo.getDailyHistory('USDTRY=X', '', '2026-11-01', 'Europe/Istanbul');
  console.log(`USD/TRY gecmis: ${fxh.length} gun; son:`, fxh.slice(-1));

  for (const m of config.markets) {
    console.log(`${m.name} su an acik mi: ${clock.isOpen(m.timeZone, m.open, m.close)}`);
  }
  console.log(`Fon tam taramasina kalan: ${Math.round(clock.msUntilNext('Europe/Istanbul', '09:30') / 60000)} dk`);
})();
