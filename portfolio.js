const db = require('./db');

// Belirli bir tarihten ONCE (o tarih haric) bir hissenin durumu.
// Adet = o tarihten onceki alimlarin toplam adedi
// Maliyet tabani = alim toplamlari - o hisseye ait temettuler
// Ortalama maliyet = maliyet tabani / adet
async function holdingsBeforeDate(userId, symbol, date) {
  const sym = symbol.trim().toUpperCase();
  const buyRes = await db.query(
    `SELECT COALESCE(SUM(quantity),0) AS qty, COALESCE(SUM(total),0) AS cost
       FROM purchases
      WHERE user_id = $1 AND symbol = $2 AND trade_date < $3`,
    [userId, sym, date]
  );
  const divRes = await db.query(
    `SELECT COALESCE(SUM(amount),0) AS div
       FROM cash_movements
      WHERE user_id = $1 AND symbol = $2 AND kind = 'dividend' AND move_date < $3`,
    [userId, sym, date]
  );

  const qty = Number(buyRes.rows[0].qty);
  const cost = Number(buyRes.rows[0].cost);
  const div = Number(divRes.rows[0].div);
  const costBasis = cost - div;
  const avgCost = qty > 0 ? costBasis / qty : 0;

  return { symbol: sym, quantity: qty, costBasis, avgCost, dividendsApplied: div };
}

// Tum portfoyun guncel ozeti (her hisse icin adet + ortalama maliyet)
async function currentPortfolio(userId) {
  const res = await db.query(
    `SELECT p.symbol,
            SUM(p.quantity) AS qty,
            SUM(p.total)    AS cost,
            COALESCE((SELECT SUM(c.amount) FROM cash_movements c
                       WHERE c.user_id = p.user_id AND c.symbol = p.symbol
                         AND c.kind = 'dividend'), 0) AS dividends
       FROM purchases p
      WHERE p.user_id = $1
      GROUP BY p.symbol, p.user_id
      ORDER BY p.symbol`,
    [userId]
  );

  return res.rows
    .map((r) => {
      const qty = Number(r.qty);
      const cost = Number(r.cost);
      const dividends = Number(r.dividends);
      const costBasis = cost - dividends;
      return {
        symbol: r.symbol,
        quantity: qty,
        grossCost: cost,
        dividends,
        costBasis,
        avgCost: qty > 0 ? costBasis / qty : 0,
      };
    })
    // tam satilmis hisse: adet 0, net maliyet ~0 (kayan nokta artigi toleransli)
    .filter((h) => h.quantity > 1e-9 || Math.abs(h.costBasis) > 1e-4);
}

// Bir hissenin SU ANKI toplam adedi+maliyeti (butun alim+cekim satirlari dahil,
// temettu dususu dahil). excludeId verilirse o satir disarida tutulur (cekim
// DUZENLEME'de "bu cekim hic olmasaydi ortalama maliyet ne olurdu" sorusunun
// cevabi icin kullanilir).
async function currentTotals(userId, symbol, excludeId) {
  const sym = symbol.trim().toUpperCase();
  const buy = excludeId
    ? await db.query(
        `SELECT COALESCE(SUM(quantity),0) qty, COALESCE(SUM(total),0) cost
           FROM purchases WHERE user_id=$1 AND symbol=$2 AND id<>$3`,
        [userId, sym, excludeId]
      )
    : await db.query(
        `SELECT COALESCE(SUM(quantity),0) qty, COALESCE(SUM(total),0) cost
           FROM purchases WHERE user_id=$1 AND symbol=$2`,
        [userId, sym]
      );
  const div = await db.query(
    `SELECT COALESCE(SUM(amount),0) v FROM cash_movements WHERE user_id=$1 AND symbol=$2 AND kind='dividend'`,
    [userId, sym]
  );
  const qty = Number(buy.rows[0].qty);
  const costBasis = Number(buy.rows[0].cost) - Number(div.rows[0].v);
  return { qty, costBasis, avgCost: qty > 0 ? costBasis / qty : 0 };
}

// Nakit bakiye = tum nakit/temettu girisleri - tum alim toplamlari
async function cashBalance(userId) {
  const inRes = await db.query(
    `SELECT COALESCE(SUM(amount),0) AS v FROM cash_movements WHERE user_id = $1`,
    [userId]
  );
  const outRes = await db.query(
    `SELECT COALESCE(SUM(total),0) AS v FROM purchases WHERE user_id = $1`,
    [userId]
  );
  return Number(inRes.rows[0].v) - Number(outRes.rows[0].v);
}

// Ortak fiyat tablosunu sembol -> fiyat seklinde dondur (tum kullanicilar ayni)
async function priceMap() {
  const res = await db.query('SELECT symbol, price FROM prices');
  const map = {};
  res.rows.forEach((r) => {
    map[r.symbol] = Number(r.price);
  });
  return map;
}

// Dashboard ozeti
async function summary(userId) {
  const holdings = await currentPortfolio(userId);
  const cash = await cashBalance(userId);
  const prices = await priceMap();

  // Her hisseye guncel fiyat / deger / kar-zarar ekle
  holdings.forEach((h) => {
    const price = prices[h.symbol];
    h.currentPrice = price !== undefined ? price : null;
    h.currentValue = price !== undefined ? price * h.quantity : null;
    h.profit = h.currentValue !== null ? h.currentValue - h.costBasis : null;
    h.profitPct = h.currentValue !== null && h.costBasis > 0
      ? ((h.currentValue - h.costBasis) / h.costBasis) * 100
      : null;
  });

  const totalCurrentValue = holdings.reduce(
    (s, h) => s + (h.currentValue !== null ? h.currentValue : 0),
    0
  );
  const hasAnyPrice = holdings.some((h) => h.currentValue !== null);
  const totalProfit = holdings.reduce((s, h) => s + (h.profit !== null ? h.profit : 0), 0);

  const totalCostBasis = holdings.reduce((s, h) => s + h.costBasis, 0);
  const totalDividends = holdings.reduce((s, h) => s + h.dividends, 0);

  // toplam nakit girisi (sadece kind='cash')
  const cashInRes = await db.query(
    `SELECT COALESCE(SUM(amount),0) AS v FROM cash_movements WHERE user_id = $1 AND kind = 'cash'`,
    [userId]
  );
  const allDivRes = await db.query(
    `SELECT COALESCE(SUM(amount),0) AS v FROM cash_movements WHERE user_id = $1 AND kind = 'dividend'`,
    [userId]
  );
  // su ana kadar odenen toplam komisyon+bsmv: alimda total - (adet*fiyat);
  // satista (price = satis fiyati) satis tutari * komisyon% * (1 + bsmv%)
  const commRes = await db.query(
    `SELECT COALESCE(SUM(CASE WHEN kind = 'withdraw'
                              THEN ABS(quantity) * price * commission_rate / 100 * (1 + bsmv_rate / 100)
                              ELSE total - quantity * price END),0) AS v
       FROM purchases WHERE user_id = $1`,
    [userId]
  );
  // net yatirilan para: nakit girisleri (temettu ve Nakit duzeltme haric)
  const contribRes = await db.query(
    `SELECT COALESCE(SUM(amount),0) AS v FROM cash_movements
      WHERE user_id = $1 AND kind = 'cash' AND COALESCE(note,'') <> 'Nakit düzeltme'`,
    [userId]
  );

  return {
    cash,
    holdings,
    totalCostBasis,
    totalDividends,
    totalDeposits: Number(cashInRes.rows[0].v),
    totalDividendIncome: Number(allDivRes.rows[0].v),
    totalCommission: Number(commRes.rows[0].v),
    netContributions: Number(contribRes.rows[0].v),
    portfolioValueAtCost: totalCostBasis,
    totalCurrentValue: hasAnyPrice ? totalCurrentValue : null,
    totalProfit: hasAnyPrice ? totalProfit : null,
    totalAssets: hasAnyPrice ? totalCurrentValue + cash : null,
  };
}

// Yil yil ve ay ay temettu istatistikleri
async function dividendStats(userId) {
  const res = await db.query(
    `SELECT EXTRACT(YEAR FROM move_date)::int  AS yr,
            EXTRACT(MONTH FROM move_date)::int AS mo,
            SUM(amount) AS total
       FROM cash_movements
      WHERE user_id = $1 AND kind = 'dividend'
      GROUP BY yr, mo
      ORDER BY yr DESC, mo`,
    [userId]
  );

  const byYear = {};
  res.rows.forEach((r) => {
    const yr = r.yr;
    if (!byYear[yr]) byYear[yr] = { year: yr, total: 0, months: Array(12).fill(0) };
    byYear[yr].months[r.mo - 1] = Number(r.total);
    byYear[yr].total += Number(r.total);
  });

  return Object.values(byYear).sort((a, b) => b.year - a.year);
}

// Temettu geliri sekmesi: BIST (TL) + ABD (USD -> TL) temettuleri tek listede.
// ABD temettusu, temettu tarihindeki USD/TRY kuruyla TL'ye cevrilir
// (usportfolio.rateOnDate). O tarihe kur bulunamazsa guncel kur kullanilir ve
// satir estimated=true isaretlenir. Yil bazinda ay ay / hisse hisse dokum,
// aylik ortalama (toplam / 12) ve gecen aya gore ortalama da hesaplanir.
async function dividendIncome(userId) {
  const usportfolio = require('./usportfolio');
  const [bist, us] = await Promise.all([
    db.query(
      `SELECT move_date, symbol, amount FROM cash_movements
        WHERE user_id=$1 AND kind='dividend' ORDER BY move_date, id`,
      [userId]
    ),
    db.query(
      `SELECT move_date, symbol, amount FROM us_cash_movements
        WHERE user_id=$1 AND kind='dividend' ORDER BY move_date, id`,
      [userId]
    ),
  ]);
  const dstr = (d) => (d instanceof Date ? localDate(d) : String(d).slice(0, 10));

  const items = bist.rows.map((r) => ({
    date: dstr(r.move_date), market: 'BIST', symbol: r.symbol || '—',
    amount: Number(r.amount), usd: null, rate: null, estimated: false,
  }));

  // Ayni gune ait birden cok ABD temettusu icin kur bir kez sorgulanir
  const rateCache = {};
  let fallbackRate;
  for (const r of us.rows) {
    const date = dstr(r.move_date);
    if (!(date in rateCache)) rateCache[date] = (await usportfolio.rateOnDate(date)).rate;
    let rate = rateCache[date];
    let estimated = false;
    if (!(rate > 0)) {
      if (fallbackRate === undefined) fallbackRate = await usportfolio.currentRate();
      rate = fallbackRate || 0;
      estimated = true;
    }
    const usd = Number(r.amount);
    items.push({ date, market: 'ABD', symbol: r.symbol || '—', amount: usd * rate, usd, rate, estimated });
  }
  items.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  const today = localDate(new Date());
  const curYear = Number(today.slice(0, 4));
  const curMonth = Number(today.slice(5, 7));
  const d12 = new Date();
  d12.setFullYear(d12.getFullYear() - 1);
  const last12From = localDate(d12);

  const byYear = {};
  let total = 0, totalBist = 0, totalUs = 0, totalUsUsd = 0, last12 = 0;
  for (const it of items) {
    const yr = Number(it.date.slice(0, 4));
    const mo = Number(it.date.slice(5, 7)) - 1;
    if (!byYear[yr]) {
      byYear[yr] = {
        year: yr, total: 0, bist: 0, us: 0, usUsd: 0, count: 0,
        months: Array.from({ length: 12 }, () => ({ total: 0, bist: 0, us: 0, symbols: {} })),
        symbols: {},
      };
    }
    const y = byYear[yr];
    const m = y.months[mo];
    const key = `${it.market}:${it.symbol}`;
    const add = (bucket) => {
      if (!bucket[key]) bucket[key] = { symbol: it.symbol, market: it.market, amount: 0, usd: 0, count: 0, estimated: false };
      bucket[key].amount += it.amount;
      if (it.usd != null) bucket[key].usd += it.usd;
      bucket[key].count++;
      if (it.estimated) bucket[key].estimated = true;
    };
    add(m.symbols);
    add(y.symbols);
    m.total += it.amount;
    y.total += it.amount;
    y.count++;
    if (it.market === 'ABD') {
      m.us += it.amount; y.us += it.amount; y.usUsd += it.usd;
      totalUs += it.amount; totalUsUsd += it.usd;
    } else {
      m.bist += it.amount; y.bist += it.amount; totalBist += it.amount;
    }
    total += it.amount;
    if (it.date > last12From && it.date <= today) last12 += it.amount;
  }

  const sortSyms = (obj, base) =>
    Object.values(obj)
      .sort((a, b) => b.amount - a.amount)
      .map((s) => ({ ...s, share: base > 0 ? (s.amount / base) * 100 : 0 }));

  const years = Object.values(byYear)
    .sort((a, b) => b.year - a.year)
    .map((y) => {
      // Icinde bulunulan yil icin "gecen ay" sayisi (bu ay dahil); gecmis yillar 12
      const monthsElapsed = y.year === curYear ? curMonth : 12;
      const prev = byYear[y.year - 1];
      return {
        year: y.year,
        total: y.total,
        bist: y.bist,
        us: y.us,
        usUsd: y.usUsd,
        count: y.count,
        avg12: y.total / 12,
        monthsElapsed,
        avgElapsed: y.total / monthsElapsed,
        prevTotal: prev ? prev.total : null,
        paidMonths: y.months.filter((m) => m.total > 0).length,
        months: y.months.map((m) => ({ total: m.total, bist: m.bist, us: m.us, symbols: sortSyms(m.symbols, m.total) })),
        bySymbol: sortSyms(y.symbols, y.total),
      };
    });

  return {
    total, totalBist, totalUs, totalUsUsd, last12,
    count: items.length,
    estimatedCount: items.filter((i) => i.estimated).length,
    firstDate: items.length ? items[0].date : null,
    currentYear: curYear,
    years,
  };
}

// Yerel tarih (YYYY-MM-DD); toISOString UTC'ye kaydirdigi icin kullanilmaz
function localDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

// Portfoyun zaman icindeki piyasa degeri (price_history.close ile).
// Her tarihte: o tarihe kadar (<=) alinan adet * o gunku close, hisseler toplami.
async function portfolioHistory(userId, fromDate = '2025-08-01') {
  try {
    const res = await db.query(
      `SELECT ph.date AS date,
              SUM(ph.close * (
                SELECT COALESCE(SUM(p.quantity), 0) FROM purchases p
                 WHERE p.user_id = $1 AND p.symbol = ph.symbol AND p.trade_date <= ph.date
              )) AS value,
              (SELECT COALESCE(SUM(c.amount), 0) FROM cash_movements c
                 WHERE c.user_id = $1 AND c.kind = 'cash'
                   AND COALESCE(c.note, '') <> 'Nakit düzeltme'
                   AND c.move_date <= ph.date) AS deposits
         FROM price_history ph
        WHERE ph.symbol IN (SELECT DISTINCT symbol FROM purchases WHERE user_id = $1)
          AND ph.date >= GREATEST($2::date,
                (SELECT MIN(trade_date) FROM purchases WHERE user_id = $1))
        GROUP BY ph.date
        ORDER BY ph.date`,
      [userId, fromDate]
    );
    return res.rows.map((r) => ({
      date: r.date,
      value: Number(r.value),
      deposits: Number(r.deposits),
    }));
  } catch (err) {
    if (err.code === '42P01') return []; // price_history tablosu yoksa
    throw err;
  }
}

// Gecmis fiyati olan hisse kodlari (hesap makinesi dropdown'u icin)
async function historySymbols() {
  try {
    const r = await db.query('SELECT DISTINCT symbol FROM price_history ORDER BY symbol');
    return r.rows.map((x) => x.symbol);
  } catch (err) {
    if (err.code === '42P01') return [];
    throw err;
  }
}

// Temettu takvimini listele (opsiyonel sembol filtresi)
async function listDividends(symbol) {
  if (symbol) {
    const r = await db.query(
      'SELECT * FROM dividends WHERE symbol = $1 ORDER BY pay_date DESC, id DESC',
      [symbol.trim().toUpperCase()]
    );
    return r.rows;
  }
  const r = await db.query('SELECT * FROM dividends ORDER BY pay_date DESC, id DESC');
  return r.rows;
}

// Duzenli alim (DCA) hesabi: start tarihinden itibaren her islem gununde
// 'daily' TL'lik alim yapilsaydi bugun ne kadar olurdu.
// reinvest=true ise temettu (net) ile o gunku fiyattan hisse alinir;
// degilse temettu nakit olarak biriktirilir.
async function dca(symbol, start, daily, reinvest = false) {
  const sym = symbol.trim().toUpperCase();
  const startDate = start < '2025-08-01' ? '2025-08-01' : start;
  const empty = {
    symbol: sym, start: startDate, daily, days: 0, invested: 0, totalShares: 0,
    lastDate: null, lastClose: 0, currentValue: 0, dividendCash: 0, dividendCount: 0,
    reinvest, total: 0, profit: 0, profitPct: 0,
  };
  try {
    const r = await db.query(
      `SELECT date, close FROM price_history
        WHERE symbol = $1 AND date >= $2 AND close > 0
        ORDER BY date`,
      [sym, startDate]
    );
    const rows = r.rows;
    const days = rows.length;
    if (!days) return empty;
    const lastDate = rows[days - 1].date;

    // bu sembolun, donem icindeki temettuleri (net, hisse basina)
    const divRes = await db.query(
      `SELECT pay_date, net FROM dividends
        WHERE symbol = $1 AND pay_date >= $2 AND pay_date <= $3
        ORDER BY pay_date`,
      [sym, startDate, lastDate]
    );
    const divs = divRes.rows;

    let shares = 0;
    let invested = 0;
    let dividendCash = 0;
    let dividendCount = 0;
    let lastClose = 0;
    let di = 0;
    for (const row of rows) {
      const close = Number(row.close);
      // bugune (<=) gelen temettuleri, gunluk alimdan ONCE isle (elde tutulan adet uzerinden)
      while (di < divs.length && divs[di].pay_date <= row.date) {
        const netPer = Number(divs[di].net);
        const cash = shares * netPer;
        if (cash > 0) {
          if (reinvest) {
            const p = divs[di].pay_date === row.date ? close : lastClose || close;
            if (p > 0) shares += cash / p;
          } else {
            dividendCash += cash;
          }
          dividendCount++;
        }
        di++;
      }
      shares += daily / close;
      invested += daily;
      lastClose = close;
    }
    const currentValue = shares * lastClose;
    const total = currentValue + dividendCash;
    return {
      symbol: sym, start: startDate, daily, days, invested,
      totalShares: shares, lastDate, lastClose, currentValue,
      dividendCash, dividendCount, reinvest, total,
      profit: total - invested,
      profitPct: invested > 0 ? ((total - invested) / invested) * 100 : 0,
    };
  } catch (err) {
    if (err.code === '42P01') return empty;
    throw err;
  }
}

// Ortak: bir sembolun startDate'ten itibaren (gun, kapanis) serisi + donem temettuleri.
// dca/simulate fonksiyonlari ayni veriyi kullanir.
async function _priceAndDivs(sym, startDate) {
  const r = await db.query(
    `SELECT date, close FROM price_history
      WHERE symbol = $1 AND date >= $2 AND close > 0
      ORDER BY date`,
    [sym, startDate]
  );
  const rows = r.rows;
  if (!rows.length) return { rows: [], divs: [] };
  const lastDate = rows[rows.length - 1].date;
  const divRes = await db.query(
    `SELECT pay_date, net FROM dividends
      WHERE symbol = $1 AND pay_date >= $2 AND pay_date <= $3
      ORDER BY pay_date`,
    [sym, startDate, lastDate]
  );
  return { rows, divs: divRes.rows };
}

// Strateji 1: Maliyet dususunde alim.
// Ilk gun 'qty' adet alinir. Sonraki her gun, kapanis ortalama maliyetin
// 'dropPct' yuzde altina inerse yeniden alim yapilir:
//   mode='qty'    -> yine 'qty' adet
//   mode='amount' -> ilk alimin TL degeri kadar (qty * ilk kapanis)
// reinvest=true ise gelen temettu o gunku fiyattan hisseye donusur (avg maliyeti dusurur).
async function simulateDip(symbol, start, qty, dropPct, mode, reinvest = false) {
  const sym = symbol.trim().toUpperCase();
  const startDate = start < '2025-08-01' ? '2025-08-01' : start;
  const m = mode === 'amount' ? 'amount' : 'qty';
  const empty = {
    symbol: sym, start: startDate, qty, dropPct, mode: m, reinvest,
    days: 0, buys: 0, invested: 0, totalShares: 0, lastDate: null, lastClose: 0,
    avgCost: 0, currentValue: 0, dividendCash: 0, dividendCount: 0, total: 0,
    profit: 0, profitPct: 0,
  };
  try {
    const { rows, divs } = await _priceAndDivs(sym, startDate);
    if (!rows.length) return empty;
    const lastDate = rows[rows.length - 1].date;
    const firstClose = Number(rows[0].close);
    const fixedAmount = qty * firstClose; // mode='amount' icin sabit TL
    let shares = 0, costBasis = 0, invested = 0;
    let dividendCash = 0, dividendCount = 0, buys = 0, lastClose = 0, di = 0;
    for (let i = 0; i < rows.length; i++) {
      const close = Number(rows[i].close);
      // once temettuleri isle (elde tutulan adet uzerinden)
      while (di < divs.length && divs[di].pay_date <= rows[i].date) {
        const cash = shares * Number(divs[di].net);
        if (cash > 0) {
          if (reinvest) { if (close > 0) shares += cash / close; }
          else dividendCash += cash;
          dividendCount++;
        }
        di++;
      }
      if (i === 0) {
        shares += qty; costBasis += qty * close; invested += qty * close; buys++;
      } else {
        const avg = shares > 0 ? costBasis / shares : 0;
        if (avg > 0 && close <= avg * (1 - dropPct / 100)) {
          if (m === 'amount') { shares += fixedAmount / close; costBasis += fixedAmount; invested += fixedAmount; }
          else { shares += qty; costBasis += qty * close; invested += qty * close; }
          buys++;
        }
      }
      lastClose = close;
    }
    const avgCost = shares > 0 ? costBasis / shares : 0;
    const currentValue = shares * lastClose;
    const total = currentValue + dividendCash;
    return {
      symbol: sym, start: startDate, qty, dropPct, mode: m, reinvest,
      days: rows.length, buys, invested, totalShares: shares, lastDate, lastClose,
      avgCost, currentValue, dividendCash, dividendCount, total,
      profit: total - invested, profitPct: invested > 0 ? ((total - invested) / invested) * 100 : 0,
    };
  } catch (err) {
    if (err.code === '42P01') return empty;
    throw err;
  }
}

// Strateji 2: Periyodik alim.
// Ilk gun 'qty' adet alinir; sonra her 'period' (day|week) bir tekrar alim:
//   mode='qty'    -> yine 'qty' adet
//   mode='amount' -> ilk alimin TL degeri kadar
// reinvest=true ise temettu o gunku fiyattan hisseye donusur.
async function simulatePeriodic(symbol, start, qty, period, mode, reinvest = false) {
  const sym = symbol.trim().toUpperCase();
  const startDate = start < '2025-08-01' ? '2025-08-01' : start;
  const m = mode === 'amount' ? 'amount' : 'qty';
  const per = period === 'week' ? 'week' : 'day';
  const empty = {
    symbol: sym, start: startDate, qty, period: per, mode: m, reinvest,
    days: 0, buys: 0, invested: 0, totalShares: 0, lastDate: null, lastClose: 0,
    avgCost: 0, currentValue: 0, dividendCash: 0, dividendCount: 0, total: 0,
    profit: 0, profitPct: 0,
  };
  try {
    const { rows, divs } = await _priceAndDivs(sym, startDate);
    if (!rows.length) return empty;
    const lastDate = rows[rows.length - 1].date;
    const firstClose = Number(rows[0].close);
    const fixedAmount = qty * firstClose;
    const WEEK = 7 * 86400000;
    let shares = 0, costBasis = 0, invested = 0;
    let dividendCash = 0, dividendCount = 0, buys = 0, lastClose = 0, di = 0, lastBuyTime = null;
    for (let i = 0; i < rows.length; i++) {
      const close = Number(rows[i].close);
      while (di < divs.length && divs[di].pay_date <= rows[i].date) {
        const cash = shares * Number(divs[di].net);
        if (cash > 0) {
          if (reinvest) { if (close > 0) shares += cash / close; }
          else dividendCash += cash;
          dividendCount++;
        }
        di++;
      }
      const t = new Date(rows[i].date).getTime();
      let doBuy = i === 0;
      if (i > 0) doBuy = per === 'week' ? t - lastBuyTime >= WEEK : true;
      if (doBuy) {
        if (m === 'amount') { shares += fixedAmount / close; costBasis += fixedAmount; invested += fixedAmount; }
        else { shares += qty; costBasis += qty * close; invested += qty * close; }
        buys++; lastBuyTime = t;
      }
      lastClose = close;
    }
    const avgCost = shares > 0 ? costBasis / shares : 0;
    const currentValue = shares * lastClose;
    const total = currentValue + dividendCash;
    return {
      symbol: sym, start: startDate, qty, period: per, mode: m, reinvest,
      days: rows.length, buys, invested, totalShares: shares, lastDate, lastClose,
      avgCost, currentValue, dividendCash, dividendCount, total,
      profit: total - invested, profitPct: invested > 0 ? ((total - invested) / invested) * 100 : 0,
    };
  } catch (err) {
    if (err.code === '42P01') return empty;
    throw err;
  }
}

// Belirli bir tarihteki kapanis fiyati (yoksa o tarihten onceki en yakin gun)
async function priceOnDate(symbol, date) {
  const sym = symbol.trim().toUpperCase();
  try {
    const r = await db.query(
      `SELECT date, close FROM price_history
        WHERE symbol = $1 AND date <= $2
        ORDER BY date DESC LIMIT 1`,
      [sym, date]
    );
    if (!r.rows.length) return { symbol: sym, date: null, close: null };
    return { symbol: sym, date: r.rows[0].date, close: Number(r.rows[0].close) };
  } catch (err) {
    if (err.code === '42P01') return { symbol: sym, date: null, close: null };
    throw err;
  }
}

module.exports = {
  holdingsBeforeDate,
  currentPortfolio,
  currentTotals,
  cashBalance,
  summary,
  dividendStats,
  dividendIncome,
  portfolioHistory,
  priceOnDate,
  historySymbols,
  dca,
  simulateDip,
  simulatePeriodic,
  listDividends,
};
