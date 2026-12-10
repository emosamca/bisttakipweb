// Fiyat istemcileri icin ortak HTTP yardimcisi: zaman asimi + 429/5xx/ag hatasinda
// kisa geri cekilmeli tekrar. Node 18+ yerlesik fetch kullanilir (ek paket yok).

const config = require('./config');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const RETRY_DELAYS_MS = [1000, 3000];

// JSON dondurur; basarisizlikta Error firlatir (err.status varsa HTTP durum kodu).
async function fetchJson(url, options = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
    try {
      const resp = await fetch(url, {
        ...options,
        signal: AbortSignal.timeout(config.requestTimeoutSeconds * 1000),
      });
      if (resp.ok) return await resp.json();
      const err = new Error(`HTTP ${resp.status}`);
      err.status = resp.status;
      // Sadece gecici hatalarda tekrar dene
      if (resp.status !== 429 && resp.status < 500) throw err;
      lastErr = err;
    } catch (e) {
      if (e.status && e.status !== 429 && e.status < 500) throw e;
      lastErr = e;
    }
    if (attempt < RETRY_DELAYS_MS.length) await sleep(RETRY_DELAYS_MS[attempt]);
  }
  throw lastErr;
}

module.exports = { fetchJson, sleep };
