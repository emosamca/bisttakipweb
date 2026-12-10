// Fiyat okuyucu ayarlari. Varsayilanlar eski .NET servisinin (BistPriceService)
// appsettings.json degerleriyle birebir aynidir. Asagidaki .env anahtarlariyla
// degistirilebilir.

const env = process.env;
const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);
const bool = (v, d) => (v === undefined || v === '' ? d : /^(1|true|yes|on)$/i.test(v));

const TR = 'Europe/Istanbul';
const NY = 'America/New_York';

module.exports = {
  enabled: bool(env.PRICE_FEED_ENABLED, false),
  debug: bool(env.PRICE_FEED_DEBUG, false),
  requestTimeoutSeconds: num(env.PRICE_FEED_TIMEOUT_SECONDS, 15),
  perSymbolDelayMs: num(env.PRICE_FEED_PER_SYMBOL_DELAY_MS, 250),
  yahooUserAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) BistPriceService/1.0',
  tefasUserAgent:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',

  markets: [
    {
      name: 'BIST',
      pricesTable: 'prices',
      historyTable: 'price_history',
      newSymbolChannel: 'price_new',
      newSymbolTrigger: 'prices_new_notify',
      newSymbolFunction: 'notify_new_symbol',
      suffix: '.IS',
      timeZone: TR,
      open: env.PRICE_FEED_BIST_OPEN || '10:00',
      close: env.PRICE_FEED_BIST_CLOSE || '18:30',
      intervalSeconds: num(env.PRICE_FEED_BIST_INTERVAL_SECONDS, 60),
      onlyDuringMarketHours: true,
      historyStartDate: env.PRICE_FEED_BIST_HISTORY_START || '2025-08-01',
      historyRefreshHours: 24,
    },
    {
      name: 'US',
      pricesTable: 'us_prices',
      historyTable: 'us_price_history',
      newSymbolChannel: 'us_price_new',
      newSymbolTrigger: 'us_prices_new_notify',
      newSymbolFunction: 'notify_us_new_symbol',
      suffix: '',
      timeZone: NY,
      open: env.PRICE_FEED_US_OPEN || '00:00',
      close: env.PRICE_FEED_US_CLOSE || '23:59',
      intervalSeconds: num(env.PRICE_FEED_US_INTERVAL_SECONDS, 60),
      onlyDuringMarketHours: true,
      historyStartDate: env.PRICE_FEED_US_HISTORY_START || '2026-01-01',
      historyRefreshHours: 24,
    },
  ],

  fx: {
    pair: 'USDTRY=X',
    ratesTable: 'fx_rates',
    historyTable: 'fx_rates_history',
    historyStartDate: env.PRICE_FEED_FX_HISTORY_START || '2025-08-01',
    historyRefreshHours: 24,
    intervalSeconds: num(env.PRICE_FEED_FX_INTERVAL_SECONDS, 300),
    timeZone: TR,
    open: '00:00',
    close: '23:59',
  },

  metals: {
    table: 'metal_prices',
    gold: 'GC=F',
    silver: 'SI=F',
    fxPair: 'USDTRY=X',
    gramDivisor: 31.1035,
    intervalSeconds: num(env.PRICE_FEED_METAL_INTERVAL_SECONDS, 300),
    timeZone: TR,
    open: '00:00',
    close: '23:59',
  },

  currencies: {
    table: 'currency_prices',
    items: [{ code: 'eur', pair: 'EURTRY=X' }],
    intervalSeconds: num(env.PRICE_FEED_CURRENCY_INTERVAL_SECONDS, 300),
    timeZone: TR,
    open: '00:00',
    close: '23:59',
  },

  crypto: {
    table: 'crypto_prices',
    quote: 'USDT',
    intervalSeconds: num(env.PRICE_FEED_CRYPTO_INTERVAL_SECONDS, 60),
    perSymbolDelayMs: 100,
  },

  // Aylik enflasyon (TUFE): TCMB EVDS'den. EVDS_API_KEY varsa PRICE_FEED_ENABLED'dan
  // bagimsiz calisir (eski .NET servisi bu tabloya yazmiyor, cakisma yok).
  // TP.GENENDEKS.T1 = Genel endeks (2003=100); 2003'ten bugune kesintisiz, oranlar
  // yeni baz (2025=100) seriyle ayni.
  tufe: {
    apiKey: env.EVDS_API_KEY || '',
    baseUrl: 'https://evds3.tcmb.gov.tr/igmevdsms-dis/',
    series: env.EVDS_TUFE_SERIES || 'TP.GENENDEKS.T1',
    startYm: env.TUFE_START || '2025-08',
    intervalSeconds: num(env.TUFE_INTERVAL_SECONDS, 3 * 3600),
    // Fonlama maliyeti (TCMB agirlikli ortalama, yillik %, is gunu). Ayni anahtar,
    // ayni tur icinde cekilir; TUFE_START ayinin 1'inden itibaren.
    fundingSeries: env.EVDS_FUNDING_SERIES || 'TP.APIFON4',
  },

  // Temettu bildirimleri (KAP) + Telegram/e-posta mesajlari (dividendalerts.js).
  // Mesaj gonderdigi icin varsayilan KAPALI: yerelde canli DB ile calisirken
  // kullaniciya ikinci kez mesaj gitmesin. Sunucuda DIVIDEND_ALERTS_ENABLED=true.
  dividends: {
    enabled: bool(env.DIVIDEND_ALERTS_ENABLED, false),
    intervalSeconds: num(env.DIVIDEND_CHECK_INTERVAL_SECONDS, 2 * 3600), // KAP kontrol sikligi
    lookbackDays: 120,          // KAP'ta geriye bakilan gun
    announceWithinDays: 3,      // bundan eski bildirimler icin "duyuru" mesaji atilmaz
    sendHour: num(env.DIVIDEND_SEND_HOUR, 9), // hatirlatma/odeme mesajlari bu saatten sonra
    detailDelayMs: 1000,        // bildirim sayfalari arasi bekleme (KAP'i yormamak icin)
  },

  funds: {
    table: 'fund_prices',
    newFundChannel: 'fund_new',
    newFundTrigger: 'fund_prices_new_notify',
    newFundFunction: 'notify_new_fund',
    dailyRunTime: env.PRICE_FEED_FUND_RUN_TIME || '09:30',
    timeZone: TR,
    runOnStartup: true,
    perFundDelayMs: 500,
    retryIntervalMinutes: 5,
  },
};
