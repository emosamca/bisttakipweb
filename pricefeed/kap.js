// KAP (Kamuyu Aydinlatma Platformu) istemcisi: kar payi (temettu) bildirimleri.
// KAP'in resmi bir API'si yok; sitenin kendi kullandigi uclar okunur:
//  - /tr/bist-sirketler            : hisse kodu -> mkkMemberOid eslemesi
//  - /tr/api/disclosure/members/byCriteria : sirket + tarih araligina gore bildirim listesi
//  - /tr/Bildirim/{index}          : bildirim sayfasi (tarih/tutar tablolari)
// Site degisirse ayristirma bozulabilir; hatalar loglanir, mesaj gonderilmez.

const config = require('./config');

const BASE = 'https://www.kap.org.tr';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const DIVIDEND_SUBJECT = 'Kar Payı Dağıtım İşlemlerine İlişkin Bildirim';

async function request(path, opts = {}) {
  const resp = await fetch(BASE + path, {
    ...opts,
    headers: { 'User-Agent': UA, ...(opts.headers || {}) },
    signal: AbortSignal.timeout(Math.max(30, config.requestTimeoutSeconds) * 1000),
  });
  if (!resp.ok) throw new Error(`KAP HTTP ${resp.status} (${path})`);
  return resp;
}

// ---- hisse kodu -> mkkMemberOid (24 saat onbellek) ----
let memberCache = { at: 0, map: null };
async function getMemberMap() {
  if (memberCache.map && Date.now() - memberCache.at < 24 * 3600 * 1000) return memberCache.map;
  const html = await (await request('/tr/bist-sirketler')).text();
  // Next.js veri blogu kacisli JSON: \"mkkMemberOid\":\"...\", ... \"stockCode\":\"TUPRS, TUPRA\"
  const re = /\\"mkkMemberOid\\":\\"([0-9a-fA-F]+)\\"[^{}]*?\\"stockCode\\":\\"([^"\\]*)\\"/g;
  const map = new Map();
  for (const m of html.matchAll(re)) {
    for (const code of m[2].split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)) {
      if (!map.has(code)) map.set(code, m[1]);
    }
  }
  if (!map.size) throw new Error('KAP sirket listesi ayristirilamadi');
  memberCache = { at: Date.now(), map };
  return map;
}

// 'DD.MM.YYYY' (opsiyonel saat) -> 'YYYY-MM-DD'
function trDate(s) {
  const m = String(s || '').match(/(\d{2})\.(\d{2})\.(\d{4})/);
  return m ? `${m[3]}-${m[2]}-${m[1]}` : null;
}
// '1.037,99282' -> 1037.99282
function trNum(s) {
  const v = Number(String(s).trim().replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(v) ? v : null;
}

// Verilen sirketlerin [from, to] arasindaki kar payi bildirimleri (en yeni once degil, KAP sirasi).
async function listDividendDisclosures(oids, fromDate, toDate) {
  if (!oids.length) return [];
  const body = {
    fromDate, toDate, memberType: '', mkkMemberOidList: oids, inactiveMkkMemberOidList: [],
    disclosureClass: '', subjectList: [], isLate: '', mainSector: '', sector: '', subSector: '',
    marketOid: '', index: '', bdkReview: '', bdkMemberOidList: [], year: '', term: '', ruleType: '',
    period: '', fromSrc: false, srcCategory: '', disclosureIndexList: [],
  };
  const resp = await request('/tr/api/disclosure/members/byCriteria', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body),
  });
  const arr = await resp.json();
  if (!Array.isArray(arr)) throw new Error('KAP bildirim listesi beklenen bicimde degil');
  return arr
    .filter((d) => d && d.subject === DIVIDEND_SUBJECT && d.disclosureIndex)
    .map((d) => ({
      index: Number(d.disclosureIndex),
      publishedAt: d.publishDate, // 'DD.MM.YYYY HH:mm:ss'
      publishDate: trDate(d.publishDate),
      summary: String(d.summary || '').trim(),
      stockCodes: String(d.stockCodes || '').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean),
    }));
}

const decodeEntities = (s) =>
  s.replace(/&nbsp;/g, ' ').replace(/&#x27;|&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');

// Bildirim sayfasindaki tablolari satir/hucre dizisine cevirir. Bos hucreler korunur
// (oneri bildirimlerinde "Kesinlesen" sutunu bos gelir; kaydirma olmasin).
// Sayfa icerigi Next.js verisinde kacisli (<, \") olarak da bulunur; ikisi de cozulur.
async function disclosureRows(index) {
  let html = await (await request(`/tr/Bildirim/${index}`)).text();
  html = html.replace(/\\u003c/gi, '<').replace(/\\u003e/gi, '>').replace(/\\u0026/gi, '&').replace(/\\"/g, '"');
  const rows = [];
  for (const tr of html.matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = [...tr[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)].map((td) =>
      decodeEntities(td[1].replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim()
    );
    if (cells.length) rows.push(cells);
  }
  return rows;
}

// Taksit etiketi: '1. Taksit' veya tek odemede 'Peşin'
const INST_RE = /^(\d+)\. Taksit$|^Peşin$/;
const instNo = (s) => {
  const m = String(s).match(INST_RE);
  return m ? (m[1] ? Number(m[1]) : 1) : null;
};
const isDateOrEmpty = (s) => s === '' || /^\d{2}\.\d{2}\.\d{4}$/.test(s);

// Bildirim tablolarindan taksitleri cikarir:
// [{ symbol, installment, exDate, proposedExDate, isFinal, paymentDate, gross, net, withholding }]
function parseDividend(rows) {
  // Tarih satiri: [taksit, teklif edilen hak kullanim, kesinlesen hak kullanim, odeme, kayit]
  const dates = new Map();
  for (const c of rows) {
    const n = instNo(c[0]);
    if (n == null || c.length < 4 || dates.has(n)) continue;
    if (!c.slice(1, 5).every(isDateOrEmpty)) continue;
    dates.set(n, { proposedExDate: trDate(c[1]), finalExDate: trDate(c[2]), paymentDate: trDate(c[3]) });
  }
  // Tutar satiri: ['A Grubu, TUPRS, TRATUPRS91E8', taksit, brut TL, brut %, stopaj %, net TL, net %]
  const out = [];
  const seen = new Set();
  for (const c of rows) {
    if (c.length < 6) continue;
    // 'A Grubu, TUPRS, TRATUPRS91E8' veya grupsuz 'AKSA, TRAAKSAW91E1'
    const g = c[0].match(/(?:^|,)\s*([A-Z0-9]{3,6})\s*,\s*TR[A-Z0-9]{10}\s*$/);
    const n = instNo(c[1]);
    if (!g || n == null) continue;
    const key = `${g[1]}:${n}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const gross = trNum(c[2]);
    if (!(gross > 0)) continue;
    const d = dates.get(n) || {};
    out.push({
      symbol: g[1],
      installment: n,
      exDate: d.finalExDate || d.proposedExDate || null,
      proposedExDate: d.proposedExDate || null,
      isFinal: !!d.finalExDate,
      paymentDate: d.paymentDate || null,
      gross,
      net: trNum(c[5]),
      withholding: trNum(c[4]),
    });
  }
  return out;
}

module.exports = { getMemberMap, listDividendDisclosures, disclosureRows, parseDividend, DIVIDEND_SUBJECT };
