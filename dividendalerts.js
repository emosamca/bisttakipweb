// Temettu bildirimleri: KAP'taki kar payi bildirimlerini izler, elinde hissesi olan
// kullanicilara Telegram + e-posta ile uc anda mesaj gonderir:
//   1) Duyuru   : yeni KAP bildirimi (oneri / genel kurul onayi / tarih aciklamasi)
//   2) Hatirlatma: hak kullanim tarihinden bir onceki is gunu (son alim gunu)
//   3) Odeme    : odeme gunu (hak kullanim oncesi eldeki adede gore)
// Her mesajda pay basina brut + net tutar ve kullanicinin adedine gore toplam net yazar.
// Gonderilenler app_state'te isaretlenir; ayni mesaj ikinci kez gitmez.

const db = require('./db');
const telegram = require('./telegram');
const mailer = require('./mailer');
const kap = require('./pricefeed/kap');
const clock = require('./pricefeed/clock');
const config = require('./pricefeed/config').dividends;

const TZ = 'Europe/Istanbul';
const log = (...a) => console.log('[temettu]', ...a);
const logErr = (...a) => console.error('[temettu]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---- yardimcilar ----
const today = () => clock.todayInZone(TZ);
const hourNow = () => Math.floor(clock.localParts(TZ).minutes / 60);
function addDays(ymd, n) {
  const d = new Date(ymd + 'T00:00:00Z');
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// Bir onceki is gunu (hafta sonu atlanir; resmi tatiller dikkate alinmaz)
function prevBusinessDay(ymd) {
  let d = addDays(ymd, -1);
  while ([0, 6].includes(new Date(d + 'T00:00:00Z').getUTCDay())) d = addDays(d, -1);
  return d;
}
const trDate = (ymd) => (ymd ? `${ymd.slice(8, 10)}.${ymd.slice(5, 7)}.${ymd.slice(0, 4)}` : '—');
const money = (v, max = 2) =>
  Number(v).toLocaleString('tr-TR', { minimumFractionDigits: 2, maximumFractionDigits: max });
const perShare = (v) => money(v, 4);
const qtyStr = (v) => Number(v).toLocaleString('tr-TR', { maximumFractionDigits: 4 });
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

async function getState(key) {
  const r = await db.query('SELECT value FROM app_state WHERE key=$1', [key]);
  return r.rows.length ? r.rows[0].value : null;
}
async function setState(key, value) {
  await db.query(
    `INSERT INTO app_state (key, value, updated_at) VALUES ($1,$2, now())
     ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now()`,
    [key, value]
  );
}

// ---- veri ----

// Su an elinde adet olan (kullanici, hisse) ciftleri
async function currentHoldings() {
  const r = await db.query(
    `SELECT user_id, symbol, SUM(quantity) AS qty FROM purchases
      GROUP BY user_id, symbol HAVING SUM(quantity) > 0`
  );
  return r.rows.map((x) => ({ userId: x.user_id, symbol: x.symbol, qty: Number(x.qty) }));
}

// Hak kullanim tarihinden ONCE eldeki adet (o gun ve sonrasi alimlar temettu almaz)
async function qtyBefore(userId, symbol, date) {
  const r = await db.query(
    'SELECT COALESCE(SUM(quantity),0) AS qty FROM purchases WHERE user_id=$1 AND symbol=$2 AND trade_date < $3',
    [userId, symbol, date]
  );
  return Number(r.rows[0].qty);
}

async function recipients() {
  const r = await db.query(
    'SELECT u.id, u.email, t.chat_id FROM users u LEFT JOIN telegram_settings t ON t.user_id = u.id'
  );
  const m = new Map();
  for (const x of r.rows) m.set(x.id, { email: x.email || null, chatId: x.chat_id || null });
  return m;
}

// KAP'tan elde tutulan hisselerin yeni kar payi bildirimlerini ceker ve kaydeder.
// Yeni kaydedilen bildirim numaralarini dondurur.
async function syncFromKap() {
  const symbols = [...new Set((await currentHoldings()).map((h) => h.symbol))];
  if (!symbols.length) return [];
  const members = await kap.getMemberMap();
  const oids = [...new Set(symbols.map((s) => members.get(s)).filter(Boolean))];
  const missing = symbols.filter((s) => !members.get(s));
  if (missing.length) log(`KAP'ta bulunamayan kodlar: ${missing.join(', ')}`);
  if (!oids.length) return [];

  const list = await kap.listDividendDisclosures(oids, addDays(today(), -config.lookbackDays), today());
  if (!list.length) return [];
  const known = new Set(
    (await db.query('SELECT disclosure_index FROM kap_dividend_disclosures WHERE disclosure_index = ANY($1::bigint[])', [
      list.map((d) => d.index),
    ])).rows.map((r) => Number(r.disclosure_index))
  );

  const added = [];
  for (const d of list) {
    if (known.has(d.index)) continue;
    const symbol = d.stockCodes.find((c) => symbols.includes(c)) || d.stockCodes[0];
    if (!symbol) continue;
    let inst = [];
    try {
      inst = kap.parseDividend(await kap.disclosureRows(d.index)).filter((x) => d.stockCodes.includes(x.symbol) || x.symbol === symbol);
    } catch (e) {
      logErr(`#${d.index} okunamadi: ${e.message}`);
      continue; // kaydetme; sonraki turda tekrar denenir
    }
    const published = d.publishedAt.replace(/^(\d{2})\.(\d{2})\.(\d{4})/, '$3-$2-$1');
    const client = await db.getClient();
    try {
      await client.query('BEGIN');
      await client.query(
        `INSERT INTO kap_dividend_disclosures (disclosure_index, symbol, published_at, summary, installments)
         VALUES ($1,$2,$3,$4,$5) ON CONFLICT (disclosure_index) DO NOTHING`,
        [d.index, symbol, published, d.summary, inst.length]
      );
      for (const x of inst) {
        await client.query(
          `INSERT INTO kap_dividends (disclosure_index, symbol, installment, ex_date, is_final, payment_date, gross, net, withholding)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
          [d.index, x.symbol, x.installment, x.exDate, x.isFinal, x.paymentDate, x.gross, x.net, x.withholding]
        );
      }
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch(() => {});
      throw e;
    } finally {
      client.release();
    }
    log(`#${d.index} ${symbol}: ${d.summary} (${inst.length} taksit)`);
    added.push(d.index);
    await sleep(config.detailDelayMs);
  }
  return added;
}

// Gecerli takvim: her hisse icin, daha sonra yayinlanmis (taksitli) bir bildirimle
// hak kullanim tarihinden once guncellenmemis taksitler. Boylece oneri ->
// genel kurul onayi gibi ardisik bildirimlerde eski tarih hatirlatma uretmez.
async function activeInstallments() {
  const r = await db.query(
    `SELECT k.disclosure_index, k.symbol, k.installment, k.ex_date, k.is_final, k.payment_date,
            k.gross, k.net, k.withholding, to_char(d.published_at, 'YYYY-MM-DD HH24:MI:SS') AS published
       FROM kap_dividends k JOIN kap_dividend_disclosures d USING (disclosure_index)
      ORDER BY k.symbol, d.published_at`
  );
  const rows = r.rows.map((x) => ({
    index: Number(x.disclosure_index), symbol: x.symbol, installment: x.installment, exDate: x.ex_date,
    isFinal: x.is_final, paymentDate: x.payment_date, gross: Number(x.gross),
    net: x.net != null ? Number(x.net) : null, withholding: x.withholding != null ? Number(x.withholding) : null,
    published: x.published,
  }));
  return rows.filter(
    (a) => !rows.some((b) => b.symbol === a.symbol && b.index !== a.index && b.published > a.published && (!a.exDate || b.published.slice(0, 10) <= a.exDate))
  );
}

// ---- mesaj metinleri (Telegram HTML; e-postada ayni HTML + duz metin) ----

function amountLines(inst, qty) {
  const lines = [];
  for (const x of inst) {
    const head = inst.length > 1 ? `<b>${x.installment}. taksit</b> — ` : '';
    lines.push(
      `${head}Hak kullanım: <b>${trDate(x.exDate)}</b>${x.exDate && !x.isFinal ? ' (teklif)' : ''} · Ödeme: ${trDate(x.paymentDate)}`
    );
    lines.push(
      `Pay başına brüt <b>${perShare(x.gross)} TL</b> · net <b>${x.net != null ? perShare(x.net) + ' TL' : '—'}</b>` +
        (x.withholding != null ? ` (stopaj %${qtyStr(x.withholding)})` : '')
    );
  }
  if (qty > 0) {
    const net = inst.reduce((s, x) => s + (x.net != null ? x.net : 0), 0) * qty;
    const gross = inst.reduce((s, x) => s + x.gross, 0) * qty;
    lines.push('');
    lines.push(`Elinizdeki <b>${qtyStr(qty)} adet</b> için: brüt ${money(gross)} TL → <b>net ${money(net)} TL</b>`);
  }
  return lines;
}

function announceText(symbol, disc, inst, qty) {
  const noDate = inst.every((x) => !x.exDate);
  return [
    `📢 <b>${esc(symbol)} temettü duyurusu</b>`,
    `<i>${esc(disc.summary)}</i> (KAP, ${trDate(disc.published)})`,
    '',
    ...amountLines(inst, qty),
    ...(noDate ? ['', 'Hak kullanım ve ödeme tarihi henüz açıklanmadı; açıklanınca ayrıca bildirilecek.'] : []),
  ].join('\n');
}

function reminderText(x, qty) {
  return [
    `⏰ <b>Yarın ${esc(x.symbol)} temettü hak kullanım günü</b> (${trDate(x.exDate)})`,
    `Temettü alabilmek için hisseyi <b>bugün kapanışa kadar</b> elinizde tutmalısınız; yarın ve sonrasında alınan paylar bu temettüyü almaz.`,
    '',
    ...amountLines([x], qty),
  ].join('\n');
}

function paymentText(x, qty) {
  return [
    `💰 <b>Bugün ${esc(x.symbol)} temettü ödeme günü</b> (${trDate(x.paymentDate)})`,
    `Hak kullanım (${trDate(x.exDate)}) öncesi elinizdeki adede göre hesabınıza geçmesi beklenen tutar:`,
    '',
    ...amountLines([x], qty),
    '',
    'Temettü kaydını uygulamaya girmeyi unutmayın.',
  ].join('\n');
}

const toPlain = (html) => html.replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

// Telegram + e-posta. En az biri gittiyse true (isaretlenir); hicbiri gitmediyse
// false (sonraki turda tekrar denenir). Hic kanal yoksa da true (bekletme).
async function deliver(rcpt, subject, html) {
  if (!rcpt || (!rcpt.chatId && !rcpt.email)) return true;
  let ok = false;
  if (rcpt.chatId && telegram.configured()) {
    const r = await telegram.send(rcpt.chatId, html);
    if (r.ok) ok = true;
    else logErr('Telegram hatasi:', r.error);
  }
  if (rcpt.email && mailer.configured()) {
    const body = `<div style="font-family:Segoe UI,Arial,sans-serif;font-size:15px;line-height:1.5">${html.replace(/\n/g, '<br>')}</div>`;
    const r = await mailer.send(rcpt.email, subject, toPlain(html), body);
    if (r.ok) ok = true;
    else logErr('E-posta hatasi:', r.error);
  }
  if (!telegram.configured() && !mailer.configured()) return true;
  return ok;
}

// Bir mesaji (anahtar ile) bir kez gonder
async function sendOnce(key, rcpt, subject, html) {
  if ((await getState(key)) != null) return false;
  if (!(await deliver(rcpt, subject, html))) return false;
  await setState(key, today());
  return true;
}

// ---- tur: duyuru + hatirlatma + odeme ----
async function runAlerts() {
  const t = today();
  const holdings = await currentHoldings();
  if (!holdings.length) return;
  const rcpts = await recipients();
  const active = await activeInstallments();

  // 1) Duyurular: son N gunde yayinlanmis, taksitli ve gecmiste kalmamis bildirimler
  const since = addDays(t, -config.announceWithinDays);
  const discs = (
    await db.query(
      `SELECT disclosure_index, symbol, summary, to_char(published_at,'YYYY-MM-DD') AS published
         FROM kap_dividend_disclosures WHERE installments > 0 AND published_at >= $1 ORDER BY published_at`,
      [since]
    )
  ).rows;
  for (const d of discs) {
    const inst = (
      await db.query(
        `SELECT symbol, installment, ex_date, is_final, payment_date, gross, net, withholding
           FROM kap_dividends WHERE disclosure_index=$1 ORDER BY installment`,
        [d.disclosure_index]
      )
    ).rows.map((x) => ({
      symbol: x.symbol, installment: x.installment, exDate: x.ex_date, isFinal: x.is_final, paymentDate: x.payment_date,
      gross: Number(x.gross), net: x.net != null ? Number(x.net) : null, withholding: x.withholding != null ? Number(x.withholding) : null,
    }));
    if (inst.length && inst.every((x) => x.exDate && x.exDate < t)) continue; // hepsi gecmiste
    for (const h of holdings.filter((h) => h.symbol === d.symbol)) {
      const sent = await sendOnce(
        `div_ann:${h.userId}:${d.disclosure_index}`,
        rcpts.get(h.userId),
        `${d.symbol} temettü duyurusu`,
        announceText(d.symbol, d, inst, h.qty)
      );
      if (sent) log(`duyuru gonderildi: user ${h.userId} ${d.symbol} #${d.disclosure_index}`);
    }
  }

  if (hourNow() < config.sendHour) return;

  // 2) Hatirlatma: bugun, hak kullanimdan onceki is gunu ise (su anki adet)
  // 3) Odeme: bugun odeme gunu ise (hak kullanim oncesi adet)
  const seen = new Set();
  for (const x of active) {
    if (x.exDate && prevBusinessDay(x.exDate) === t) {
      for (const h of holdings.filter((h) => h.symbol === x.symbol)) {
        const key = `div_pre:${h.userId}:${x.symbol}:${x.exDate}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (await sendOnce(key, rcpts.get(h.userId), `${x.symbol} temettü: yarın hak kullanım`, reminderText(x, h.qty)))
          log(`hatirlatma gonderildi: user ${h.userId} ${x.symbol} ${x.exDate}`);
      }
    }
    if (x.paymentDate === t && x.exDate) {
      const users = [...new Set((await db.query('SELECT DISTINCT user_id FROM purchases WHERE symbol=$1', [x.symbol])).rows.map((r) => r.user_id))];
      for (const uid of users) {
        const key = `div_pay:${uid}:${x.symbol}:${x.paymentDate}:${x.installment}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const q = await qtyBefore(uid, x.symbol, x.exDate);
        if (q <= 0) continue;
        if (await sendOnce(key, rcpts.get(uid), `${x.symbol} temettü ödemesi bugün`, paymentText(x, q)))
          log(`odeme bildirimi gonderildi: user ${uid} ${x.symbol} ${x.paymentDate}`);
      }
    }
  }
}

// ---- zamanlama ----
let running = false;
async function cycle(withKap) {
  if (running) return;
  running = true;
  try {
    if (withKap) await syncFromKap();
    await runAlerts();
  } catch (e) {
    logErr('tur hatasi:', e.message);
  } finally {
    running = false;
  }
}

function start() {
  if (!config.enabled) {
    log('KAPALI (DIVIDEND_ALERTS_ENABLED=true degil).');
    return;
  }
  cycle(true);
  setInterval(() => cycle(true), Math.max(600, config.intervalSeconds) * 1000); // KAP + mesajlar
  setInterval(() => cycle(false), 15 * 60 * 1000); // sadece mesajlar (saat esigi icin)
  log(`AKTIF: KAP ${Math.round(config.intervalSeconds / 60)} dk'da bir, hatirlatmalar ${config.sendHour}:00 sonrasi.`);
}

module.exports = { start, syncFromKap, runAlerts, activeInstallments, announceText, reminderText, paymentText, prevBusinessDay };
