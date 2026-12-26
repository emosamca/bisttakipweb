# BIST Portföy Takip

BIST hisse alımlarını, nakit bakiyeyi ve temettüleri takip eden basit web uygulaması.
Koyu temalı, kullanıcı adı/şifre girişli, PostgreSQL veritabanı kullanır.

## Özellikler

- **Giriş**: Kullanıcı adı ve şifre ile oturum.
- **Dashboard**: Nakit bakiye, toplam maliyet, toplam temettü, yatırılan nakit kartları + hisse tablosu.
- **Alım Ekle**: Tarih, hisse, adet, alış fiyatı, alış kaynağı (Normal/Temettü), dolar kuru.
  Toplam tutar otomatik hesaplanır ve nakit bakiyeden düşülür.
  Girilen tarihten önce o hisseden alım varsa **toplam adet** ve **ortalama maliyet** anlık gösterilir
  (geçmişe dönük girişlerde bile o tarihe göre hesaplanır).
- **Nakit / Temettü Ekle**: Tarih, miktar ve (opsiyonel) hisse. Hisse boşsa nakit girişi sayılır;
  hisse girilirse temettü olarak kaydedilir, bakiyeye eklenir ve o hissenin **ortalama maliyetinden düşülür**.

## Kurulum (Node.js)

Gereksinim: Node.js 18+

```bash
npm install
npm start
```

Uygulama `http://localhost:3000` adresinde çalışır.

Ayarlar `.env` dosyasındadır:

```
DATABASE_URL=""
PORT=3000
SESSION_SECRET=...        # production'da mutlaka değiştirin
DEFAULT_USER=        # ilk açılışta oluşturulur
DEFAULT_PASSWORD=

# E-posta (dogrulama ve sifre sifirlama kodlari) - Resend SMTP
SMTP_HOST=smtp.resend.com
SMTP_PORT=465             # 465: SSL, 587: STARTTLS
SMTP_USER=resend          # Resend'de kullanici adi her zaman "resend"
SMTP_PASS=                # Resend API anahtari (re_..., yalnizca "Sending access")
MAIL_FROM="Portföyüm" <noreply@portfoyum.win>   # istege bagli, varsayilan budur
```

> Gönderim Resend üzerinden yapılır; `noreply@portfoyum.win` bir posta kutusu
> değildir, yalnızca gönderen adrestir. `portfoyum.win` Resend'de doğrulanmıştır:
> Cloudflare DNS'te `resend._domainkey` (DKIM, TXT), `send` (MX + SPF TXT) ve
> `_dmarc` kayıtları bulunur (hepsi "DNS only", proxy kapalı).

> E-postası olmayan kullanıcılar giriş yaptıklarında e-posta adreslerini girip
> adrese gelen kodla doğrulamadan devam edemez. Doğrulamadan sonra girişte
> e-posta veya kullanıcı adı kullanılabilir.

> İlk başlatmada tablolar otomatik oluşturulur ve varsayılan kullanıcı eklenir
> (` / `). Giriş yaptıktan sonra `.env`'deki şifreyi değiştirip
> yeni kullanıcı oluşturmanız önerilir.

### Test ortamı (yerel PostgreSQL)

```bash
npm run test:db       # canlı veritabanını yerel test veritabanına kopyalar
npm run test:server   # uygulamayı http://localhost:3100 adresinde test verisiyle açar
```

#### İlk kurulum (yeni bilgisayar)

1. Node.js ve PostgreSQL 18'i kurun (Windows kurulumu `postgresql-x64-18` servisini
   açar). Ardından `npm install` çalıştırın.
2. `C:\Program Files\PostgreSQL\18\bin` klasörünü kullanıcı PATH'ine ekleyin ve
   terminali / VS Code'u yeniden açın:

   ```powershell
   $bin = 'C:\Program Files\PostgreSQL\18\bin'
   $p = [Environment]::GetEnvironmentVariable('Path','User')
   [Environment]::SetEnvironmentVariable('Path', "$p;$bin", 'User')
   ```

3. Test kullanıcısını ve veritabanını oluşturun (`postgres` parolası kurulumda
   verilen parola; `TEST_PAROLA` yerine yeni bir parola yazın):

   ```powershell
   psql -h 127.0.0.1 -U postgres -d postgres `
     -c "CREATE ROLE bisttakip_test LOGIN PASSWORD 'TEST_PAROLA';" `
     -c "CREATE DATABASE bisttakip_test OWNER bisttakip_test ENCODING 'UTF8' TEMPLATE template0;"
   ```

4. `.env.test` dosyasını aşağıdaki gibi oluşturun ve `DATABASE_URL`'e bu kullanıcıyı yazın.
5. Veriyi yükleyin. Canlıya erişim varsa `npm run test:db` yeterli. Yoksa canlıdan
   alınmış bir `pg_dump -Fc` dosyasını (ör. `bisttakip.dump`) geri yükleyin:

   ```powershell
   pg_restore -h 127.0.0.1 -U bisttakip_test -d bisttakip_test --no-owner --no-privileges --exit-on-error bisttakip.dump
   ```

   `--no-owner --no-privileges` nesneleri canlıdaki `postgres` yerine test
   kullanıcısına verir. Böylece sonradan `npm run test:db` de bu veritabanında çalışır.
6. `npm run test:server` ile açın.

#### Ayarlar

Ayarlar `.env.test` dosyasındadır (depoya girmez):

```
DATABASE_URL=postgresql://bisttakip_test:TEST_PAROLA@127.0.0.1:5432/bisttakip_test
PORT=3100
SESSION_SECRET=...        # canlıdakinden farklı olsun
DEFAULT_USER=...          # canlıdakiyle aynı
PRICE_FEED_ENABLED=true
DIVIDEND_ALERTS_ENABLED=true
EVDS_API_KEY=...
```

- `test:db` canlıyı (`.env`) salt okunur açar. Test veritabanındaki her şeyi silip
  canlının o anki haliyle değiştirir; veritabanı yoksa oluşturur.
- İki komut da veritabanı adresi yerel değilse, adı `_test` ile bitmiyorsa veya
  `BOT_TOKEN` / `SMTP_HOST` tanımlıysa çalışmaz. Testten Telegram ve e-posta gitmez.
- Giriş, canlıdaki kullanıcı adı ve parolayla yapılır. Binance anahtarları canlının
  `SESSION_SECRET` değeriyle şifreli olduğundan testte çözülemez.
- `npm start` yerelde de `.env`'deki veritabanına, yani canlıya bağlanır.

### HTTPS (HTTP ile aynı anda)

Sertifika tanımlanırsa uygulama `PORT` (HTTP) ile birlikte `HTTPS_PORT`'ta
(varsayılan 3443) HTTPS de sunar. Sertifikalar `C:\certs` klasöründedir:

```
HTTPS_PORT=3443
HTTPS_CERT=C:\certs\origin.cert   # sertifika
HTTPS_KEY=C:\certs\origin.pem     # özel anahtar
HTTPS_CA=C:\certs\chain.pem       # isteğe bağlı ara sertifika zinciri
# veya tek .pfx dosyası
HTTPS_PFX=C:\certs\site.pfx
HTTPS_PFX_PASSPHRASE=...
```

Sertifika tanımlı değilse, okunamazsa ya da port doluysa hata loglanır ve
uygulama yalnızca HTTP ile çalışmaya devam eder.

Portları yalnızca Cloudflare'e açmak için (yönetici PowerShell):
`.\deploy\cloudflare-firewall.ps1`. Kurulum scripti bunu otomatik çalıştırır.

## Kurulum (Docker)

```bash
docker build -t bist-takip .
docker run -d -p 3000:3000 --env-file .env --name bist-takip bist-takip
# HTTPS ile (sertifika klasörünü bağlayın, .env'de HTTPS_CERT=/certs/origin.cert vb.)
docker run -d -p 3000:3000 -p 3443:3443 -v C:/certs:/certs:ro --env-file .env --name bist-takip bist-takip
```

## Sunucuda kalıcı çalıştırma (systemd örneği)

`/etc/systemd/system/bist-takip.service`:

```ini
[Unit]
Description=BIST Portfoy Takip
After=network.target

[Service]
WorkingDirectory=/opt/bist-takip
ExecStart=/usr/bin/node server.js
Restart=always
EnvironmentFile=/opt/bist-takip/.env

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now bist-takip
```

## Veritabanı şeması

İlk açılışta otomatik oluşturulur:

- `users` — kullanıcılar (bcrypt'li şifre)
- `purchases` — hisse alımları (tarih, hisse, adet, fiyat, kaynak, dolar kuru, toplam)
- `cash_movements` — nakit girişleri ve temettüler (`kind`: `cash` / `dividend`)
- `prices` — **tüm kullanıcılar için ortak** güncel fiyat tablosu (`symbol` benzersiz)

## Otomatik fiyat güncelleme (Windows servisi entegrasyonu)

`prices` tablosu ortaktır ve kullanıcıdan bağımsızdır. Bir Windows servisi (veya
herhangi bir dış uygulama) fiyatları doğrudan veritabanına yazabilir:

```sql
INSERT INTO prices (symbol, price, updated_at)
VALUES ('THYAO', 312.50, now())
ON CONFLICT (symbol)
DO UPDATE SET price = EXCLUDED.price, updated_at = now();
```

Tablodaki her değişiklikte (INSERT/UPDATE/DELETE) bir veritabanı tetikleyicisi
`pg_notify('price_change', ...)` çağırır. Web sunucusu bu bildirimi `LISTEN` ile
dinler ve açık olan tüm tarayıcılara **SSE** (`/api/events`) üzerinden iletir.
Böylece servis fiyatı güncellediği anda dashboard'daki güncel değer, kâr/zarar,
pasta grafiği ve fiyat tablosu **otomatik** yenilenir — sayfayı yenilemeye gerek yoktur.

> Not: Tetikleyici tablonun kendisinde olduğu için, fiyat değişikliğinin web
> arayüzünden mi yoksa Windows servisinden mi geldiği fark etmez; her iki durumda
> da canlı güncelleme çalışır.

## Dahili fiyat okuyucu (`pricefeed/`)

Eski .NET Windows servisinin (`BistPriceService`) yaptığı işi artık web sunucusunun
kendisi yapabilir. Aynı kaynaklardan aynı tablolara yazar:

| Veri | Kaynak | Tablo | Sıklık |
|---|---|---|---|
| BIST hisseleri (+ geçmiş) | Yahoo `{SYM}.IS` | `prices`, `price_history` | 60 sn, hafta içi 10:00–18:30 TR; geçmiş 24 saatte bir |
| ABD hisseleri (+ geçmiş) | Yahoo | `us_prices`, `us_price_history` | 60 sn, hafta içi (ET) |
| USD/TRY (+ geçmiş) | Yahoo `USDTRY=X` | `fx_rates`, `fx_rates_history` | 300 sn, hafta içi |
| Gram altın/gümüş | Yahoo `GC=F`/`SI=F` × USDTRY ÷ 31,1035 | `metal_prices` | 300 sn, hafta içi |
| EUR/TRY | Yahoo `EURTRY=X` | `currency_prices` | 300 sn, hafta içi |
| Kripto (USD) | Binance `{SYM}USDT` | `crypto_prices` | 60 sn, 7/24 |
| TEFAS fonları | tefas.gov.tr API | `fund_prices` | Her gün 09:30 + açılışta; gelmeyenler 5 dk'da bir |

Tabloya yeni sembol/fon eklenince (`price_new`, `us_price_new`, `fund_new` kanalları)
fiyatı borsa saatine bakmadan hemen çekilir.

**Açmak için** (.env):

```
PRICE_FEED_ENABLED=true
# PRICE_FEED_DEBUG=true   # her tekil fiyatı logla
```

> **Önemli:** Açmadan önce eski Windows servisini durdurun
> (`sc stop BistFiyatServisi`), iki kaynak aynı tablolara aynı anda yazmasın.
> Birkaç gün sorunsuz çalıştıktan sonra `sc delete BistFiyatServisi` ile kaldırılabilir.

Ayarlanabilir diğer anahtarlar `pricefeed/config.js` içinde listelidir
(aralıklar, borsa saatleri, geçmiş başlangıç tarihleri). Kaynakları DB'ye
yazmadan denemek için: `node scripts/pricefeed-dryrun.js THYAO AAPL BTC TTE`

### Aylık enflasyon (TÜFE)

Fon sayfasındaki reel getiri için aylık enflasyon TCMB EVDS'den otomatik alınır
(`pricefeed/evds.js` → `tufe` tablosu). Seri `TP.GENENDEKS.T1` (Genel endeks,
2003=100); oran = endeks / önceki ay − 1. `TUFE_START` (varsayılan `2025-08`)
ayından itibaren yazılır, 3 saatte bir kontrol edilir; TÜİK ayın 3'ünde
açıkladığında yeni ay aynı gün eklenir. `PRICE_FEED_ENABLED`'dan bağımsızdır,
sadece anahtar gerekir (.env):

```
EVDS_API_KEY=...   # evds3.tcmb.gov.tr profilinden
```

Aynı anahtarla TCMB **politika faizi** (1 hafta vadeli repo, `TP.PY.P02.1H`, iş günü)
`funding_rates` tablosuna çekilir; faizin değiştiği günler fon sayfasında soldaki
"Politika Faizi" menüsünde listelenir. Fon sayfasındaki "Faize Karşı" kartı ve grafikteki
mor "Faiz" çizgisi, paranın başlangıçta bu faize konsaydı ne olacağını gösterir:
her takvim günü o günün (tatilde son iş gününün) oranıyla, %17,5 stopaj düşülerek
birikir: `×(1+oran×0,825/36500)`. Stopaj oranı `rates.js` içindeki `WITHHOLDING_PCT`.

### Faize veya dolara yatırsaydım

Fon sayfasında, Aylık Özet'in altındaki liste (`fundcompare.js`, `GET /api/fund/compare`)
her alımın tutarı için aynı paranın bugün hissede, faizde ve dolarda ne edeceğini gösterir.
Faiz, alım gününden bugüne politika faiziyle, %17,5 stopaj düşülerek günlük birikir. Dolar,
alımdaki kur, o yoksa o günkü kur üzerinden hesaplanır. "Temettü" kaynaklı alımlar
temettü parası sayılır; henüz alıma dönmemiş temettü ayrı satır olur. Satış, aynı gün
faizden ve dolardan da para çekilmiş gibi eksi satırdır.

### Temettü bildirimleri (KAP → Telegram + e-posta)

`dividendalerts.js`, elde tutulan hisselerin KAP'taki "Kâr Payı Dağıtım İşlemlerine
İlişkin Bildirim"lerini 2 saatte bir okur (`pricefeed/kap.js`; tablolar
`kap_dividend_disclosures`, `kap_dividends`) ve hissesi olan kullanıcılara hem
Telegram'dan hem e-postadan üç anda mesaj gönderir:

| Ne zaman | Mesaj | Adet |
|---|---|---|
| Yeni KAP bildirimi (öneri, genel kurul onayı, tarih açıklaması) | Duyuru | Güncel adet |
| Hak kullanımdan önceki iş günü, 09:00 sonrası | "Yarın hak kullanım; bugün elinizde olmalı" | Güncel adet |
| Ödeme günü, 09:00 sonrası | Ödeme | Hak kullanım öncesi adet |

Her mesajda pay başına brüt + net (stopajlı) tutar ve adede göre toplam net yazar.
Gönderilenler `app_state`'te işaretlenir, tekrar gitmez. Mesaj attığı için
varsayılan kapalıdır (yerelde canlı DB ile çalışırken çift mesaj gitmesin); sunucuda:

```
DIVIDEND_ALERTS_ENABLED=true
# DIVIDEND_SEND_HOUR=9                    # hatırlatma/ödeme mesaj saati
# DIVIDEND_CHECK_INTERVAL_SECONDS=7200    # KAP kontrol sıklığı
```

> KAP'ın resmi API'si yoktur; sitenin kendi uçları okunur. Site değişirse logda
> `[temettu]` hataları görünür ve mesaj gönderilmez.

## Hesaplama mantığı

- **Nakit bakiye** = tüm nakit/temettü girişleri − tüm alım toplamları
- **Net maliyet** (hisse) = alım toplamları − o hisseye ait temettüler
- **Ortalama maliyet** = net maliyet ÷ adet
- **Tarihten önceki durum** = yalnızca o tarihten önceki alım ve temettüler dikkate alınır
