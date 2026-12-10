// Saat dilimi yardimcilari (MarketClock.cs + TimeZoneHelper.cs karsiligi).
// Intl ile calistigi icin yaz/kis saati (DST) otomatik uyarlanir.

const fmtCache = new Map();
function formatter(timeZone) {
  if (!fmtCache.has(timeZone)) {
    fmtCache.set(
      timeZone,
      new Intl.DateTimeFormat('en-US', {
        timeZone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        weekday: 'short',
        hourCycle: 'h23',
      })
    );
  }
  return fmtCache.get(timeZone);
}

// Verilen andaki yerel takvim/saat parcalari.
function localParts(timeZone, date = new Date()) {
  const p = {};
  for (const { type, value } of formatter(timeZone).formatToParts(date)) p[type] = value;
  return {
    date: `${p.year}-${p.month}-${p.day}`,
    weekday: p.weekday, // Mon..Sun
    minutes: Number(p.hour) * 60 + Number(p.minute),
    seconds: Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second),
  };
}

const toMinutes = (hhmm) => {
  const [h, m] = String(hhmm).split(':').map(Number);
  return h * 60 + (m || 0);
};

// Hafta ici ve [open, close] araliginda mi?
function isOpen(timeZone, open, close, date = new Date()) {
  const l = localParts(timeZone, date);
  if (l.weekday === 'Sat' || l.weekday === 'Sun') return false;
  return l.minutes >= toMinutes(open) && l.minutes <= toMinutes(close);
}

// Unix saniyesinin verilen saat dilimindeki tarihi (YYYY-MM-DD).
function dateInZone(unixSeconds, timeZone) {
  return localParts(timeZone, new Date(unixSeconds * 1000)).date;
}

function todayInZone(timeZone) {
  return localParts(timeZone).date;
}

// Saat dilimindeki bir sonraki HH:MM'e kalan milisaniye (en az 1 dk).
function msUntilNext(timeZone, hhmm) {
  const nowSec = localParts(timeZone).seconds;
  const target = toMinutes(hhmm) * 60;
  let diff = target - nowSec;
  if (diff <= 0) diff += 24 * 3600;
  return Math.max(60, diff) * 1000;
}

module.exports = { isOpen, dateInZone, todayInZone, msUntilNext, localParts };
