const { Pool, Client, types } = require('pg');

// DATE (OID 1082) sutunlarini saat dilimi kaymasi olmadan duz 'YYYY-MM-DD' string dondur.
types.setTypeParser(1082, (val) => val);

const connectionString = process.env.DATABASE_URL;

// SSL Mode=Prefer => once SSL ile dene, olmazsa SSL'siz baglan.
// Trust Server Certificate=true => sertifika dogrulamasi yapma.
function buildPool(useSsl) {
  return new Pool({
    connectionString,
    ssl: useSsl ? { rejectUnauthorized: false } : false,
    max: 10,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000,
  });
}

let pool = buildPool(true);
let useSsl = true; // init() SSL'siz baglanmaya dusunce false olur (LISTEN istemcisi de ayni ayari kullanir)

// Baslangicta calisan baglanti testi; SSL basarisiz olursa SSL'siz dener.
async function init() {
  try {
    const client = await pool.connect();
    client.release();
    console.log('Veritabanina SSL ile baglanildi.');
  } catch (err) {
    console.warn('SSL ile baglanti basarisiz, SSL\'siz deneniyor:', err.message);
    await pool.end().catch(() => {});
    pool = buildPool(false);
    useSsl = false;
    const client = await pool.connect();
    client.release();
    console.log('Veritabanina SSL\'siz baglanildi.');
  }
  await migrate();
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id                    SERIAL PRIMARY KEY,
  username              TEXT NOT NULL UNIQUE,
  password              TEXT NOT NULL,
  role                  TEXT NOT NULL DEFAULT 'normal',  -- 'admin' | 'normal'
  must_change_password  BOOLEAN NOT NULL DEFAULT false,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Temettu takvimi (hisse basina brut/net temettu; ORTAK referans veri)
CREATE TABLE IF NOT EXISTS dividends (
  id          SERIAL PRIMARY KEY,
  symbol      TEXT NOT NULL,
  pay_date    DATE NOT NULL,
  gross       NUMERIC(18,6) NOT NULL,   -- hisse basina brut
  net         NUMERIC(18,6) NOT NULL,   -- hisse basina net (varsayilan brut*0.825)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_dividends_symbol ON dividends(symbol, pay_date);

-- Parola gecmisi (son 3 parolayi tekrar engellemek icin)
CREATE TABLE IF NOT EXISTS password_history (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  password    TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_pwhist_user ON password_history(user_id);

-- Oturumlar (connect-pg-simple); sunucu yeniden baslasa da kullanicilar girisli kalir
CREATE TABLE IF NOT EXISTS "session" (
  sid     VARCHAR NOT NULL PRIMARY KEY,
  sess    JSON NOT NULL,
  expire  TIMESTAMP(6) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_session_expire ON "session"(expire);

-- E-posta dogrulama: dogrulanacak adres + e-postaya gonderilen tek kullanimlik kod
CREATE TABLE IF NOT EXISTS email_verifications (
  user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  code_hash   TEXT NOT NULL,          -- bcrypt ile hash'lenmis 6 haneli kod
  expires_at  TIMESTAMPTZ NOT NULL,   -- olusturma + 10 dk
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Sifremi unuttum: Telegram'a gonderilen tek kullanimlik kod (kullanici basina tek aktif kod)
CREATE TABLE IF NOT EXISTS password_resets (
  user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  code_hash   TEXT NOT NULL,          -- bcrypt ile hash'lenmis 6 haneli kod
  expires_at  TIMESTAMPTZ NOT NULL,   -- olusturma + 10 dk
  attempts    INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Hisse alimlari
-- Cekim (satis) satirlari NEGATIF quantity/total ile tutulur (kind='withdraw');
-- bu sayede SUM(quantity)/SUM(total) tabanli ortalama maliyet hesabi hicbir ek
-- kod degisikligi gerektirmeden dogru sonucu verir (doviz/maden/kripto/ABD
-- cekimiyle ayni mantik; bedelsiz/bedelli de ayni "ozel satir" felsefesini
-- kullanir). cashBalance = girisler - SUM(total) oldugundan, satis satirinin
-- negatif total'i nakit bakiyeyi otomatik artirir (ek kod gerekmez).
CREATE TABLE IF NOT EXISTS purchases (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade_date  DATE NOT NULL,
  symbol      TEXT NOT NULL,
  quantity    NUMERIC(18,4) NOT NULL CHECK (quantity <> 0),  -- cekimde negatif
  price       NUMERIC(18,4) NOT NULL CHECK (price >= 0),
  source          TEXT NOT NULL DEFAULT 'normal',   -- 'normal' | 'temettu' | 'bedelsiz' | 'bedelli'
  usd_rate        NUMERIC(18,6),                    -- alis anindaki dolar kuru (TL/USD)
  commission_rate NUMERIC(8,4) NOT NULL DEFAULT 0,  -- komisyon yuzdesi
  bsmv_rate       NUMERIC(8,4) NOT NULL DEFAULT 0,  -- bsmv yuzdesi (komisyon uzerine)
  total           NUMERIC(18,4) NOT NULL,           -- ara toplam + komisyon + bsmv; cekimde negatif
  kind            TEXT NOT NULL DEFAULT 'buy',      -- 'buy' | 'withdraw'
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Nakit hareketleri ve temettuler
-- kind = 'cash'     => nakit giris (bakiyeyi artirir)
-- kind = 'dividend' => temettu (bakiyeyi artirir, symbol verilirse o hissenin maliyetini dusurur)
CREATE TABLE IF NOT EXISTS cash_movements (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  move_date   DATE NOT NULL,
  amount      NUMERIC(18,4) NOT NULL,
  kind        TEXT NOT NULL DEFAULT 'cash',     -- 'cash' | 'dividend'
  symbol      TEXT,                             -- temettu ise hisse kodu
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Guncel fiyat tablosu (TUM kullanicilar icin ORTAK; Windows servisi de doldurabilir)
CREATE TABLE IF NOT EXISTS prices (
  id          SERIAL PRIMARY KEY,
  symbol      TEXT NOT NULL UNIQUE,
  price       NUMERIC(18,4) NOT NULL CHECK (price >= 0),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== ABD (US) tablolari =====================
-- Tamamen ayri; mevcut BIST yapisini etkilemez.
-- Cekim (satis) satirlari NEGATIF quantity/total ile tutulur (kind='withdraw');
-- bu sayede SUM(quantity)/SUM(total) tabanli ortalama maliyet hesabi hicbir ek
-- kod degisikligi gerektirmeden dogru sonucu verir (doviz/maden/kripto cekimiyle
-- ayni mantik). usdtry da maliyet-agirlikli ortalama kur olarak yazilir ki TL
-- maliyet de ayni sekilde korunsun. Binance paneli bu kapsama girmiyor.
CREATE TABLE IF NOT EXISTS us_purchases (
  id              SERIAL PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade_date      DATE NOT NULL,
  symbol          TEXT NOT NULL,
  quantity        NUMERIC(18,6) NOT NULL CHECK (quantity <> 0),  -- cekimde negatif
  price           NUMERIC(18,6) NOT NULL CHECK (price >= 0),   -- USD (alis / cekimdeki ort. maliyet)
  source          TEXT NOT NULL DEFAULT 'normal',
  usdtry          NUMERIC(18,6),                               -- alis anindaki / cekimdeki ort. USD/TRY
  commission_rate NUMERIC(8,4) NOT NULL DEFAULT 0,
  bsmv_rate       NUMERIC(8,4) NOT NULL DEFAULT 0,
  total           NUMERIC(18,6) NOT NULL,                      -- USD, masraf dahil; cekimde negatif
  kind            TEXT NOT NULL DEFAULT 'buy',                 -- 'buy' | 'withdraw'
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_us_purchases_user ON us_purchases(user_id);
CREATE INDEX IF NOT EXISTS idx_us_purchases_symbol ON us_purchases(user_id, symbol);

CREATE TABLE IF NOT EXISTS us_cash_movements (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  move_date   DATE NOT NULL,
  amount      NUMERIC(18,6) NOT NULL,           -- USD
  kind        TEXT NOT NULL DEFAULT 'cash',     -- 'cash' | 'dividend'
  symbol      TEXT,
  note        TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_us_cash_user ON us_cash_movements(user_id);

-- Guncel ABD fiyatlari (servis doldurur; ORTAK)
CREATE TABLE IF NOT EXISTS us_prices (
  id          SERIAL PRIMARY KEY,
  symbol      TEXT NOT NULL UNIQUE,
  price       NUMERIC(18,6) NOT NULL CHECK (price >= 0),   -- USD
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ABD gecmis fiyatlari (servis doldurur; ORTAK)
CREATE TABLE IF NOT EXISTS us_price_history (
  symbol      TEXT NOT NULL,
  date        DATE NOT NULL,
  close       NUMERIC(18,6) NOT NULL,
  adj_close   NUMERIC(18,6),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (symbol, date)
);

-- Gunluk USD/TRY kuru (servis doldurur; ORTAK)
CREATE TABLE IF NOT EXISTS fx_rates (
  date        DATE PRIMARY KEY,
  rate        NUMERIC(18,6) NOT NULL,           -- USD/TRY
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== KIYMETLI MADEN tablolari =====================
-- Tamamen ayri; mevcut yapiyi etkilemez. Komisyon yok; sadece alim.
-- Cekim satirlari NEGATIF quantity/total ile tutulur (kind='withdraw');
-- bu sayede SUM(quantity)/SUM(total) tabanli ortalama maliyet hesabi
-- hicbir ek kod degisikligi gerektirmeden dogru sonucu verir (doviz'deki
-- cekim mantigiyla ayni).
CREATE TABLE IF NOT EXISTS metal_purchases (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade_date  DATE NOT NULL,
  metal       TEXT NOT NULL,                                  -- 'gold' | 'silver'
  quantity    NUMERIC(18,4) NOT NULL CHECK (quantity <> 0),   -- gram; cekimde negatif
  price       NUMERIC(18,4) NOT NULL CHECK (price >= 0),      -- TL / gram (alis / cekimdeki ort. maliyet)
  total       NUMERIC(18,4) NOT NULL,                         -- TL (gram * fiyat); cekimde negatif
  kind        TEXT NOT NULL DEFAULT 'buy',                    -- 'buy' | 'withdraw'
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_metal_purchases_user ON metal_purchases(user_id, metal);

-- Guncel gram TL fiyatlari (servis doldurur; ORTAK). Sadece son deger tutulur.
CREATE TABLE IF NOT EXISTS metal_prices (
  metal       TEXT PRIMARY KEY,                               -- 'gold' | 'silver'
  price       NUMERIC(18,4) NOT NULL CHECK (price >= 0),      -- TL / gram
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== DOVIZ tablolari =====================
-- Maden ile ayni mantik. Komisyon yok; alim + cekim. Birim TL fiyati.
-- Cekim satirlari NEGATIF quantity/total ile tutulur (kind='withdraw');
-- bu sayede SUM(quantity)/SUM(total) tabanli ortalama maliyet hesabi
-- hicbir ek kod degisikligi gerektirmeden dogru sonucu verir (cekim,
-- o anki ortalama maliyetle orantili dustugu icin maliyeti degistirmez).
CREATE TABLE IF NOT EXISTS currency_purchases (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade_date  DATE NOT NULL,
  currency    TEXT NOT NULL,                                  -- 'usd' | 'eur'
  quantity    NUMERIC(18,4) NOT NULL CHECK (quantity <> 0),   -- doviz adedi; cekimde negatif
  price       NUMERIC(18,4) NOT NULL CHECK (price >= 0),      -- TL / birim (alis kuru / cekimdeki ort. maliyet)
  total       NUMERIC(18,4) NOT NULL,                         -- TL (adet * kur); cekimde negatif
  kind        TEXT NOT NULL DEFAULT 'buy',                    -- 'buy' | 'withdraw'
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_currency_purchases_user ON currency_purchases(user_id, currency);

-- Guncel doviz TL kurlari. USD fx_rates'ten okunur; EUR'yu servis buraya yazar.
CREATE TABLE IF NOT EXISTS currency_prices (
  currency    TEXT PRIMARY KEY,                               -- 'usd' | 'eur'
  price       NUMERIC(18,4) NOT NULL CHECK (price >= 0),      -- TL / birim
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== KRIPTO tablolari =====================
-- Alim USD (USDT) bazli. symbol = coin (orn 'ADA'); Binance ciftleri symbol||'USDT'.
-- Kripto adetleri/fiyatlari cok ondalikli olabilir -> NUMERIC(28,10).
-- Cekim satirlari NEGATIF quantity/total ile tutulur (kind='withdraw');
-- bu sayede SUM(quantity)/SUM(total) tabanli ortalama maliyet hesabi
-- hicbir ek kod degisikligi gerektirmeden dogru sonucu verir (doviz/maden
-- cekimiyle ayni mantik). Bu, manuel Kripto panelidir; Binance paneli ayri.
CREATE TABLE IF NOT EXISTS crypto_purchases (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade_date  DATE NOT NULL,
  symbol      TEXT NOT NULL,                                  -- coin (orn 'ADA')
  quantity    NUMERIC(28,10) NOT NULL CHECK (quantity <> 0),  -- coin adedi; cekimde negatif
  price       NUMERIC(28,10) NOT NULL CHECK (price >= 0),     -- USD / coin (alis / cekimdeki ort. maliyet)
  total       NUMERIC(28,10) NOT NULL,                        -- USD (adet * fiyat); cekimde negatif
  kind        TEXT NOT NULL DEFAULT 'buy',                    -- 'buy' | 'withdraw'
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_crypto_purchases_user ON crypto_purchases(user_id, symbol);

-- Guncel kripto fiyatlari (USD; ORTAK). Yalnizca alimi yapilan coin'ler burada
-- tutulur -> fiyat ceken servis SELECT symbol FROM crypto_prices ile sadece
-- gerekli coin'leri ceker. Sadece son fiyat tutulur (volume/degisim yok).
CREATE TABLE IF NOT EXISTS crypto_prices (
  symbol      TEXT PRIMARY KEY,                               -- coin (orn 'ADA')
  price       NUMERIC(28,10) NOT NULL CHECK (price >= 0),     -- USD
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ===================== TEFAS FON fiyatlari (ORTAK; servis doldurur) =====================
-- Anlik pay fiyati (TL). Fon kodu bazli; servis TEFAS'tan cekip buraya yazar.
CREATE TABLE IF NOT EXISTS fund_prices (
  code        TEXT PRIMARY KEY,                               -- fon kodu (orn 'AFA')
  title       TEXT,                                           -- fon adi/unvani
  price       NUMERIC(18,6) NOT NULL CHECK (price >= 0),      -- anlik pay fiyati (TL)
  price_old   NUMERIC(18,6) NOT NULL DEFAULT 0 CHECK (price_old >= 0), -- price 0 gelirse yedek olarak kullanilir
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Uygulamanin kendi tuttugu SON GECERLI fon fiyati. fund_prices.price 0 gelince
-- (servis o gun fiyati henuz cekememis) gosterilecek deger buradan alinir.
-- Servisin price_old kolonu nullable ve bazen 0/NULL geldiginden ona tek basina
-- guvenilmiyor; burasi yalnizca 0'dan buyuk fiyatlarla dolar.
CREATE TABLE IF NOT EXISTS fund_price_last_good (
  code     TEXT PRIMARY KEY,                                -- fon kodu
  price    NUMERIC(18,6) NOT NULL CHECK (price > 0),        -- gorulen son gecerli fiyat (TL)
  seen_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- TEFAS fon alimlari (kullaniciya ozel). Komisyon yok; TL bazli.
CREATE TABLE IF NOT EXISTS fund_purchases (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  trade_date  DATE NOT NULL,
  code        TEXT NOT NULL,                                  -- fon kodu
  quantity    NUMERIC(24,6) NOT NULL CHECK (quantity > 0),    -- pay adedi
  price       NUMERIC(18,6) NOT NULL CHECK (price >= 0),      -- TL / pay (alis)
  total       NUMERIC(20,4) NOT NULL,                         -- TL (adet * fiyat)
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_fund_purchases_user ON fund_purchases(user_id, code);

-- Elde tutulan nakit (kullanici basina tek satir; TL/EUR/USD). Genel panoda kullanilir.
CREATE TABLE IF NOT EXISTS cash_holdings (
  user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  try_amount  NUMERIC(18,4) NOT NULL DEFAULT 0,   -- elde TL
  eur_amount  NUMERIC(18,4) NOT NULL DEFAULT 0,   -- elde EUR
  usd_amount  NUMERIC(18,4) NOT NULL DEFAULT 0,   -- elde USD
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Kullaniciya ozel Binance API anahtarlari (AES-GCM ile sifreli saklanir; read-only)
CREATE TABLE IF NOT EXISTS binance_keys (
  user_id     INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  api_key     TEXT NOT NULL,                      -- sifreli
  api_secret  TEXT NOT NULL,                      -- sifreli
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Kullaniciya ozel Telegram bildirim ayari (chat_id yoksa mesaj gonderilmez)
CREATE TABLE IF NOT EXISTS telegram_settings (
  user_id        INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  chat_id        TEXT NOT NULL,
  weekly_chat_id TEXT,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Aylik enflasyon orani % (ORTAK; TCMB EVDS ile otomatik, pricefeed/evds.js). Fon-enflasyon kiyasi icin.
-- Kumulatif carpan kod tarafinda her ay (1+rate/100) ile hesaplanir.
CREATE TABLE IF NOT EXISTS tufe (
  ym          TEXT PRIMARY KEY,                 -- 'YYYY-MM'
  rate        NUMERIC(10,4) NOT NULL,           -- aylik enflasyon orani %
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- KAP kar payi (temettu) bildirimleri (ORTAK; pricefeed/kap.js + dividendalerts.js).
-- Her bildirim bir kez okunur; taksitler kap_dividends'e yazilir. Tarih/tutar
-- olmayan bildirimler de (or. sadece YK karari) tekrar okunmasin diye kaydedilir.
CREATE TABLE IF NOT EXISTS kap_dividend_disclosures (
  disclosure_index BIGINT PRIMARY KEY,
  symbol           TEXT NOT NULL,
  published_at     TIMESTAMP NOT NULL,              -- KAP yayin zamani (TR saati)
  summary          TEXT,
  installments     INT NOT NULL DEFAULT 0,          -- ayristirilan taksit sayisi
  fetched_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS kap_dividends (
  disclosure_index BIGINT NOT NULL REFERENCES kap_dividend_disclosures(disclosure_index) ON DELETE CASCADE,
  symbol           TEXT NOT NULL,
  installment      INT NOT NULL,
  ex_date          DATE,                            -- hak kullanim tarihi (kesinlesen, yoksa teklif)
  is_final         BOOLEAN NOT NULL DEFAULT false,  -- hak kullanim tarihi kesinlesti mi
  payment_date     DATE,
  gross            NUMERIC(18,8) NOT NULL,          -- 1 pay basina brut TL
  net              NUMERIC(18,8),                   -- 1 pay basina net TL (stopaj sonrasi)
  withholding      NUMERIC(6,2),                    -- stopaj %
  PRIMARY KEY (disclosure_index, symbol, installment)
);
CREATE INDEX IF NOT EXISTS kap_dividends_symbol_idx ON kap_dividends(symbol);

-- TCMB politika faizi (1 hafta vadeli repo, yillik %, is gunu; EVDS TP.PY.P02.1H).
-- Fon sayfasinda "faizde dursaydi" kiyasi icin; gunluk, stopaj dusulerek birikir (rates.js).
-- Tablo adi, once kullanilan fonlama maliyeti serisinden kalma.
CREATE TABLE IF NOT EXISTS funding_rates (
  date        DATE PRIMARY KEY,
  rate        NUMERIC(10,4) NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Kullanicinin kazandigi basarimlar (kupalar). Tanimlar kodda; burada sadece kazanim.
CREATE TABLE IF NOT EXISTS user_achievements (
  user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  achievement_key  TEXT NOT NULL,
  unlocked_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, achievement_key)
);

-- Gunluk portfoy snapshot'lari (kullanici basina gunde 1 satir). Haftalik ozet ve
-- Genel zaman grafigi icin kullanilir.
CREATE TABLE IF NOT EXISTS portfolio_snapshots (
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  snap_date   DATE NOT NULL,
  total_try   NUMERIC(20,4) NOT NULL DEFAULT 0,
  bist        NUMERIC(20,4) NOT NULL DEFAULT 0,
  us          NUMERIC(20,4) NOT NULL DEFAULT 0,
  metal       NUMERIC(20,4) NOT NULL DEFAULT 0,
  currency    NUMERIC(20,4) NOT NULL DEFAULT 0,
  crypto      NUMERIC(20,4) NOT NULL DEFAULT 0,
  cash        NUMERIC(20,4) NOT NULL DEFAULT 0,
  binance     NUMERIC(20,4) NOT NULL DEFAULT 0,
  fund        NUMERIC(20,4) NOT NULL DEFAULT 0,
  usd_rate    NUMERIC(18,6),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, snap_date)
);

-- Kalici anahtar/deger durum tablosu. Sunucu restart'larinda bellekte kaybolmamasi
-- gereken kucuk bayraklar icin (orn. gunluk/haftalik ozetin en son gonderildigi gun).
CREATE TABLE IF NOT EXISTS app_state (
  key         TEXT PRIMARY KEY,
  value       TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_purchases_user ON purchases(user_id);
CREATE INDEX IF NOT EXISTS idx_purchases_symbol ON purchases(user_id, symbol);
CREATE INDEX IF NOT EXISTS idx_cash_user ON cash_movements(user_id);
`;

// Eski (kullaniciya ozel) prices tablosunu ortak yapiya tasi + fiyat
// degisikliklerinde NOTIFY gonderecek tetikleyiciyi kur.
const MIGRATIONS = `
-- Eski users tablosuna yeni sutunlari ekle
ALTER TABLE users ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'normal';
ALTER TABLE users ADD COLUMN IF NOT EXISTS must_change_password BOOLEAN NOT NULL DEFAULT false;

-- Dogrulanmis e-posta (giris kullanici adi veya e-posta ile); buyuk/kucuk harf duyarsiz benzersiz
ALTER TABLE users ADD COLUMN IF NOT EXISTS email TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS users_email_lower_key ON users (lower(email));

-- Eski purchases tablosuna komisyon/bsmv sutunlari (eski kayitlar 0)
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS commission_rate NUMERIC(8,4) NOT NULL DEFAULT 0;
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS bsmv_rate NUMERIC(8,4) NOT NULL DEFAULT 0;

-- tufe.idx (eski: endeks) -> tufe.rate (yeni: aylik oran %) yeniden adlandir
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='tufe' AND column_name='idx')
     AND NOT EXISTS (SELECT 1 FROM information_schema.columns WHERE table_name='tufe' AND column_name='rate') THEN
    ALTER TABLE tufe RENAME COLUMN idx TO rate;
  END IF;
END$$;

-- ABD alimlarda komisyon SABIT USD (yuzde/bsmv yok)
ALTER TABLE us_purchases ADD COLUMN IF NOT EXISTS commission NUMERIC(18,6) NOT NULL DEFAULT 0;

-- Snapshot tablosuna fon degeri (eski kayitlar 0 kabul edilir)
ALTER TABLE portfolio_snapshots ADD COLUMN IF NOT EXISTS fund NUMERIC(20,4) NOT NULL DEFAULT 0;

-- Haftalik raporlar icin ayri chat id (bos ise ana chat_id'ye gonderilir)
ALTER TABLE telegram_settings ADD COLUMN IF NOT EXISTS weekly_chat_id TEXT;

-- Aylik raporlar icin ayri chat id (bos ise ana chat_id'ye gonderilir)
ALTER TABLE telegram_settings ADD COLUMN IF NOT EXISTS monthly_chat_id TEXT;

-- Fon fiyati servisten 0 gelirse yedek olarak kullanilacak onceki fiyat
ALTER TABLE fund_prices ADD COLUMN IF NOT EXISTS price_old NUMERIC(18,6) NOT NULL DEFAULT 0;

-- Doviz cekimi: kayit turu + negatif adede izin ver (eski kisit quantity > 0 idi)
ALTER TABLE currency_purchases ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'buy';
ALTER TABLE currency_purchases DROP CONSTRAINT IF EXISTS currency_purchases_quantity_check;
ALTER TABLE currency_purchases ADD CONSTRAINT currency_purchases_quantity_check CHECK (quantity <> 0);

-- Maden cekimi: kayit turu + negatif adede izin ver (eski kisit quantity > 0 idi)
ALTER TABLE metal_purchases ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'buy';
ALTER TABLE metal_purchases DROP CONSTRAINT IF EXISTS metal_purchases_quantity_check;
ALTER TABLE metal_purchases ADD CONSTRAINT metal_purchases_quantity_check CHECK (quantity <> 0);

-- Kripto cekimi: kayit turu + negatif adede izin ver (eski kisit quantity > 0 idi)
ALTER TABLE crypto_purchases ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'buy';
ALTER TABLE crypto_purchases DROP CONSTRAINT IF EXISTS crypto_purchases_quantity_check;
ALTER TABLE crypto_purchases ADD CONSTRAINT crypto_purchases_quantity_check CHECK (quantity <> 0);

-- ABD cekimi (satis): kayit turu + negatif adede izin ver (eski kisit quantity > 0 idi)
ALTER TABLE us_purchases ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'buy';
ALTER TABLE us_purchases DROP CONSTRAINT IF EXISTS us_purchases_quantity_check;
ALTER TABLE us_purchases ADD CONSTRAINT us_purchases_quantity_check CHECK (quantity <> 0);

-- BIST cekimi (satis): kayit turu + negatif adede izin ver (eski kisit quantity > 0 idi)
ALTER TABLE purchases ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'buy';
ALTER TABLE purchases DROP CONSTRAINT IF EXISTS purchases_quantity_check;
ALTER TABLE purchases ADD CONSTRAINT purchases_quantity_check CHECK (quantity <> 0);

-- Satis (kind='withdraw') satirina bagli gerceklesen kar/zarar nakit hareketi (kind='sale').
-- Satis satiri maliyeti (net ort. maliyetle) duser ve nakde maliyeti ekler; bagli hareket
-- (satis tutari - maliyet) farkini ekler -> nakit = gercek satis tutari. Satis silinince
-- bagli hareket de silinir (ON DELETE CASCADE).
ALTER TABLE cash_movements ADD COLUMN IF NOT EXISTS purchase_id INTEGER REFERENCES purchases(id) ON DELETE CASCADE;
ALTER TABLE us_cash_movements ADD COLUMN IF NOT EXISTS purchase_id INTEGER REFERENCES us_purchases(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX IF NOT EXISTS idx_cash_purchase ON cash_movements(purchase_id) WHERE purchase_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_us_cash_purchase ON us_cash_movements(purchase_id) WHERE purchase_id IS NOT NULL;

-- Gecmisi olmayan kullanicilar icin mevcut parolayi gecmise tohumla
INSERT INTO password_history (user_id, password)
SELECT id, password FROM users u
WHERE NOT EXISTS (SELECT 1 FROM password_history h WHERE h.user_id = u.id);

DO $$
BEGIN
  -- prices tablosunda eski user_id sutunu varsa ortak yapiya gec
  IF EXISTS (SELECT 1 FROM information_schema.columns
              WHERE table_name='prices' AND column_name='user_id') THEN
    -- ayni semboldekilerden en gunceli (en buyuk id) birak
    DELETE FROM prices p USING prices q WHERE p.symbol = q.symbol AND p.id < q.id;
    ALTER TABLE prices DROP COLUMN user_id CASCADE;
  END IF;

  -- symbol uzerinde benzersizlik yoksa ekle
  IF NOT EXISTS (SELECT 1 FROM pg_constraint
                  WHERE conrelid = 'prices'::regclass AND contype = 'u') THEN
    ALTER TABLE prices ADD CONSTRAINT prices_symbol_key UNIQUE (symbol);
  END IF;
END$$;

-- Fiyat degisikliginde bildirim gonder (web sayfasi anlik guncellensin)
CREATE OR REPLACE FUNCTION notify_price_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('price_change', COALESCE(NEW.symbol, OLD.symbol, ''));
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS prices_notify ON prices;
CREATE TRIGGER prices_notify
  AFTER INSERT OR UPDATE OR DELETE ON prices
  FOR EACH ROW EXECUTE PROCEDURE notify_price_change();

-- price_history degisince (Windows servisi yazinca) bir kez bildirim gonder.
-- Servis toplu yazabileceginden STATEMENT bazli (her satir icin degil).
CREATE OR REPLACE FUNCTION notify_history_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('history_change', '');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

-- price_history tablosu (servis tarafindan olusturulur) varsa tetikleyiciyi kur
DO $$
BEGIN
  IF to_regclass('price_history') IS NOT NULL THEN
    EXECUTE 'DROP TRIGGER IF EXISTS price_history_notify ON price_history';
    EXECUTE 'CREATE TRIGGER price_history_notify
               AFTER INSERT OR UPDATE OR DELETE ON price_history
               FOR EACH STATEMENT EXECUTE PROCEDURE notify_history_change()';
  END IF;
END$$;

-- ABD: us_prices veya fx_rates degisince ABD dashboard'u guncellemek icin bildirim
CREATE OR REPLACE FUNCTION notify_us_price_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('us_price_change', '');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS us_prices_notify ON us_prices;
CREATE TRIGGER us_prices_notify
  AFTER INSERT OR UPDATE OR DELETE ON us_prices
  FOR EACH ROW EXECUTE PROCEDURE notify_us_price_change();

DROP TRIGGER IF EXISTS fx_rates_notify ON fx_rates;
CREATE TRIGGER fx_rates_notify
  AFTER INSERT OR UPDATE OR DELETE ON fx_rates
  FOR EACH STATEMENT EXECUTE PROCEDURE notify_us_price_change();

-- Kiymetli maden fiyat satirlarini tohumla (servis bu satirlari gunceller)
INSERT INTO metal_prices (metal, price) VALUES ('gold', 0), ('silver', 0)
  ON CONFLICT (metal) DO NOTHING;

-- metal_prices degisince (servis yazinca) kiymetli maden panosunu guncelle
CREATE OR REPLACE FUNCTION notify_metal_price_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('metal_price_change', '');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS metal_prices_notify ON metal_prices;
CREATE TRIGGER metal_prices_notify
  AFTER INSERT OR UPDATE OR DELETE ON metal_prices
  FOR EACH STATEMENT EXECUTE PROCEDURE notify_metal_price_change();

-- Doviz fiyat satirlarini tohumla (USD fx_rates'ten okunur; EUR'yu servis gunceller)
INSERT INTO currency_prices (currency, price) VALUES ('usd', 0), ('eur', 0)
  ON CONFLICT (currency) DO NOTHING;

-- currency_prices degisince (servis EUR yazinca) doviz panosunu guncelle
CREATE OR REPLACE FUNCTION notify_currency_price_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('currency_price_change', '');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS currency_prices_notify ON currency_prices;
CREATE TRIGGER currency_prices_notify
  AFTER INSERT OR UPDATE OR DELETE ON currency_prices
  FOR EACH STATEMENT EXECUTE PROCEDURE notify_currency_price_change();

-- crypto_prices degisince (servis veya alim aninda) kripto panosunu guncelle
CREATE OR REPLACE FUNCTION notify_crypto_price_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('crypto_price_change', '');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS crypto_prices_notify ON crypto_prices;
CREATE TRIGGER crypto_prices_notify
  AFTER INSERT OR UPDATE OR DELETE ON crypto_prices
  FOR EACH STATEMENT EXECUTE PROCEDURE notify_crypto_price_change();

-- fund_prices degisince (servis yazinca) fon panosunu guncelle
CREATE OR REPLACE FUNCTION notify_fund_price_change() RETURNS trigger AS $$
BEGIN
  PERFORM pg_notify('fund_price_change', '');
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS fund_prices_notify ON fund_prices;
CREATE TRIGGER fund_prices_notify
  AFTER INSERT OR UPDATE OR DELETE ON fund_prices
  FOR EACH STATEMENT EXECUTE PROCEDURE notify_fund_price_change();
`;

async function migrate() {
  await pool.query(SCHEMA);
  await pool.query(MIGRATIONS);
  console.log('Tablolar hazir.');
}

// LISTEN/NOTIFY: tum kanallar havuz DISINDAKI tek bir kalici baglantiyi paylasir.
// (Eskiden her kanal havuzdan bir baglantiyi kalici tutuyordu; kanal sayisi havuz
// boyutuna ulasinca oturum/API sorgulari "timeout exceeded when trying to connect"
// ile dusuyordu.) Baglanti koparsa yeniden baglanip tum kanallari tekrar dinler.
const listeners = new Map(); // kanal -> [handler]
let listenClient = null;
let listenConnecting = null;

function connectListener() {
  if (listenClient) return Promise.resolve(listenClient);
  if (listenConnecting) return listenConnecting;
  listenConnecting = (async () => {
    const client = new Client({
      connectionString,
      ssl: useSsl ? { rejectUnauthorized: false } : false,
      connectionTimeoutMillis: 10000,
    });
    try {
      await client.connect();
      client.on('notification', (msg) => {
        for (const fn of listeners.get(msg.channel) || []) {
          try { fn(msg.payload); } catch (e) { console.error(`NOTIFY ${msg.channel} isleyici hatasi:`, e.message); }
        }
      });
      let dropped = false;
      const reconnect = (err) => {
        if (dropped) return;
        dropped = true;
        if (err) console.warn('LISTEN baglantisi koptu, yeniden baglaniliyor:', err.message);
        try { client.removeAllListeners(); } catch (_) {}
        client.end().catch(() => {});
        if (listenClient === client) listenClient = null;
        setTimeout(() => connectListener().catch(() => {}), 2000);
      };
      client.on('error', reconnect);
      client.on('end', () => reconnect());
      for (const ch of listeners.keys()) await client.query(`LISTEN ${ch}`);
      listenClient = client;
      return client;
    } catch (e) {
      client.end().catch(() => {});
      console.warn('LISTEN baglanti hatasi, tekrar denenecek:', e.message);
      setTimeout(() => connectListener().catch(() => {}), 3000);
      throw e;
    } finally {
      listenConnecting = null;
    }
  })();
  return listenConnecting;
}

async function listen(channel, onNotify) {
  if (typeof onNotify !== 'function') return;
  const isNew = !listeners.has(channel);
  if (isNew) listeners.set(channel, []);
  listeners.get(channel).push(onNotify);
  if (!isNew) return;
  try {
    // Baglanti yeni kuruluyorsa tum kanallari (bu dahil) zaten dinler
    const wasConnected = !!listenClient;
    const client = await connectListener();
    if (wasConnected) await client.query(`LISTEN ${channel}`);
    console.log(`LISTEN ${channel} aktif.`);
  } catch (e) {
    // Yeniden baglanma zamanlandi; kanal listede, baglaninca dinlenecek
  }
}

module.exports = {
  query: (text, params) => pool.query(text, params),
  getClient: () => pool.connect(),
  // Oturum deposu icin: pool init()'te SSL fallback ile degisebildiginden her cagrida guncelini kullan
  sessionPool: { query: (...args) => pool.query(...args) },
  init,
  listen,
};
