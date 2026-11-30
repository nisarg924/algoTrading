const zlib = require('zlib');
const {
  calculateEMA,
  calculateRSI,
  calculateMACD,
  calculateVWAP,
  calculateBollingerBands,
  calculateATR,
  analyzeVolume,
  calculatePivotPoints
} = require('./indicators');
const { detectCandlestickPatterns } = require('./candlestickPatterns');
const { generateMarketPrediction } = require('./predictionEngine');
const { generateAccuracyReport } = require('./accuracyReport');

/**
 * Market data comes from ONE source only: the official Upstox API
 * (authenticated with UPSTOX_ACCESS_TOKEN). There is deliberately no fallback
 * provider: if Upstox cannot answer, the request fails with a clear error
 * instead of showing a value that might be wrong.
 */
const UPSTOX_API = 'https://api.upstox.com';
const INSTRUMENTS_URL = 'https://assets.upstox.com/market-quote/instruments/exchange';

// Short-lived caches only de-duplicate concurrent/rapid requests. Stale data is never served on error.
const QUOTE_TTL_MS = 5 * 1000;
const CANDLE_TTL_MS = 5 * 60 * 1000;
const INSTRUMENTS_TTL_MS = 12 * 60 * 60 * 1000;
const cache = new Map();

// App symbols used by the frontend -> Upstox index instrument keys
const INDEX_INSTRUMENTS = {
  '^NSEI': { key: 'NSE_INDEX|Nifty 50', name: 'NIFTY 50' },
  '^BSESN': { key: 'BSE_INDEX|SENSEX', name: 'BSE SENSEX' },
  '^NSEBANK': { key: 'NSE_INDEX|Nifty Bank', name: 'BANK NIFTY' },
  'NIFTY_FIN_SERVICE.NS': { key: 'NSE_INDEX|Nifty Fin Service', name: 'NIFTY FINANCIAL SERVICES' },
  'NIFTY_IT.NS': { key: 'NSE_INDEX|Nifty IT', name: 'NIFTY IT' }
};

const SYMBOL_ALIASES = {
  'NIFTY': '^NSEI',
  'NIFTY50': '^NSEI',
  'NIFTY 50': '^NSEI',
  'SENSEX': '^BSESN',
  'BSESENSEX': '^BSESN',
  'BANKNIFTY': '^NSEBANK',
  'FINNIFTY': 'NIFTY_FIN_SERVICE.NS',
  'NIFTYIT': 'NIFTY_IT.NS',
  'TATAMOTORS': 'TMPV.NS',
  'TATAMOTORS.NS': 'TMPV.NS'
};

function normalizeSymbol(symbol) {
  if (!symbol) return '^NSEI';
  const trimmed = symbol.trim();
  if (trimmed.includes('|')) return trimmed; // raw Upstox instrument key (case-sensitive)
  const clean = trimmed.toUpperCase();
  if (SYMBOL_ALIASES[clean]) return SYMBOL_ALIASES[clean];
  if (!clean.includes('.') && !clean.startsWith('^')) return `${clean}.NS`;
  return clean;
}

function istDate(ms = Date.now()) {
  return new Date(ms + 5.5 * 60 * 60 * 1000).toISOString().split('T')[0];
}

function getToken() {
  const token = process.env.UPSTOX_ACCESS_TOKEN;
  if (!token) {
    throw new Error('UPSTOX_ACCESS_TOKEN is not configured on the server. Add your Upstox Analytics Token to backend/.env and restart.');
  }
  return token;
}

async function upstoxGet(path) {
  const res = await fetch(`${UPSTOX_API}${path}`, {
    headers: {
      'Accept': 'application/json',
      'Authorization': `Bearer ${getToken()}`
    }
  });
  const json = await res.json().catch(() => null);
  if (!res.ok || !json || json.status !== 'success') {
    const msg = json?.errors?.[0]?.message || `HTTP ${res.status}`;
    throw new Error(`Upstox API error (${res.status}): ${msg}`);
  }
  return json.data;
}

async function cached(key, ttl, loader) {
  const hit = cache.get(key);
  if (hit && Date.now() - hit.timestamp < ttl) return hit.promise;
  const promise = loader();
  cache.set(key, { timestamp: Date.now(), promise });
  promise.catch(() => cache.delete(key)); // never keep failures
  return promise;
}

/**
 * Official Upstox instrument master (NSE equities + NSE/BSE indices).
 */
let instruments = null; // { bySymbol: Map, list: [] , loadedAt }
let instrumentsLoading = null;

async function fetchInstrumentFile(exchange) {
  const res = await fetch(`${INSTRUMENTS_URL}/${exchange}.json.gz`);
  if (!res.ok) throw new Error(`Upstox instrument master ${exchange} returned HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  return JSON.parse(zlib.gunzipSync(buf).toString('utf8'));
}

async function loadInstruments() {
  if (instruments && Date.now() - instruments.loadedAt < INSTRUMENTS_TTL_MS) return instruments;
  if (!instrumentsLoading) {
    instrumentsLoading = (async () => {
      const [nse, bse] = await Promise.all([fetchInstrumentFile('NSE'), fetchInstrumentFile('BSE')]);
      const bySymbol = new Map();
      const list = [];
      for (const r of [...nse, ...bse]) {
        let item = null;
        if (r.segment === 'NSE_EQ' && r.instrument_type === 'EQ') {
          item = { symbol: `${r.trading_symbol}.NS`, key: r.instrument_key, name: r.short_name || r.name, exchange: 'NSE', type: 'EQUITY' };
        } else if ((r.segment === 'NSE_INDEX' || r.segment === 'BSE_INDEX') && r.instrument_type === 'INDEX') {
          const known = Object.entries(INDEX_INSTRUMENTS).find(([, v]) => v.key === r.instrument_key);
          item = { symbol: known ? known[0] : r.instrument_key, key: r.instrument_key, name: known ? known[1].name : r.name, exchange: r.exchange, type: 'INDEX', tradingSymbol: r.trading_symbol };
        }
        if (item) {
          bySymbol.set(item.symbol, item);
          list.push(item);
        }
      }
      instruments = { bySymbol, list, loadedAt: Date.now() };
      return instruments;
    })().finally(() => { instrumentsLoading = null; });
  }
  try {
    return await instrumentsLoading;
  } catch (err) {
    // The instrument list is static reference metadata (not prices); keep the last good list if a refresh fails.
    if (instruments) return instruments;
    throw err;
  }
}

async function resolveInstrument(symbol) {
  const normalized = normalizeSymbol(symbol);
  if (INDEX_INSTRUMENTS[normalized]) {
    return { symbol: normalized, key: INDEX_INSTRUMENTS[normalized].key, name: INDEX_INSTRUMENTS[normalized].name };
  }
  const { bySymbol, list } = await loadInstruments();
  const item = bySymbol.get(normalized) || (normalized.includes('|') ? list.find(i => i.key === normalized) : null);
  if (!item) throw new Error(`Unknown symbol "${symbol}". It is not listed in the Upstox NSE/BSE instrument master.`);
  return { symbol: item.symbol, key: item.key, name: item.name };
}

/**
 * Live quote: LTP V3 (last_price + official previous close `cp`) and OHLC V3 (today's session high/low).
 */
async function fetchLiveQuote(instrumentKey) {
  return cached(`quote_${instrumentKey}`, QUOTE_TTL_MS, async () => {
    const enc = encodeURIComponent(instrumentKey);
    const [ltpData, ohlcData] = await Promise.all([
      upstoxGet(`/v3/market-quote/ltp?instrument_key=${enc}`),
      upstoxGet(`/v3/market-quote/ohlc?instrument_key=${enc}&interval=1d`)
    ]);
    const ltp = Object.values(ltpData || {})[0];
    const ohlc = Object.values(ohlcData || {})[0];
    const live = ohlc?.live_ohlc;

    const price = Number(ltp?.last_price);
    const prevClose = Number(ltp?.cp);
    if (!(price > 0) || !(prevClose > 0) || !live) {
      throw new Error(`Upstox returned an incomplete quote for ${instrumentKey}`);
    }

    return {
      price,
      prevClose,
      open: Number(live.open),
      high: Number(live.high),
      low: Number(live.low),
      volume: Number(live.volume) || 0,
      sessionDate: live.ts ? istDate(Number(live.ts)) : istDate()
    };
  });
}

/**
 * Daily candles (V3), oldest first.
 */
async function fetchDailyCandles(instrumentKey) {
  return cached(`candles_${instrumentKey}`, CANDLE_TTL_MS, async () => {
    const toDate = istDate();
    const fromDate = istDate(Date.now() - 365 * 24 * 60 * 60 * 1000);
    const data = await upstoxGet(`/v3/historical-candle/${encodeURIComponent(instrumentKey)}/days/1/${toDate}/${fromDate}`);
    const raw = data?.candles || [];
    if (raw.length === 0) throw new Error(`Upstox returned no daily candles for ${instrumentKey}`);
    return raw.slice().reverse().map(c => ({
      date: c[0].split('T')[0],
      time: Math.floor(new Date(c[0]).getTime() / 1000),
      open: Number(Number(c[1]).toFixed(2)),
      high: Number(Number(c[2]).toFixed(2)),
      low: Number(Number(c[3]).toFixed(2)),
      close: Number(Number(c[4]).toFixed(2)),
      volume: Number(c[5]) || 0
    }));
  });
}

/**
 * Quote + candle history for one symbol, entirely from Upstox.
 */
async function fetchRawMarketData(symbol) {
  const inst = await resolveInstrument(symbol);
  const [candles, quote] = await Promise.all([fetchDailyCandles(inst.key), fetchLiveQuote(inst.key)]);

  // Copy so the cached candle array is never mutated
  const bars = candles.map(b => ({ ...b }));
  const todayBar = {
    date: quote.sessionDate,
    time: Math.floor(new Date(`${quote.sessionDate}T00:00:00+05:30`).getTime() / 1000),
    open: Number(quote.open.toFixed(2)),
    high: Number(quote.high.toFixed(2)),
    low: Number(quote.low.toFixed(2)),
    close: Number(quote.price.toFixed(2)),
    volume: quote.volume
  };
  const last = bars[bars.length - 1];
  if (last.date === todayBar.date) bars[bars.length - 1] = todayBar;
  else if (todayBar.date > last.date) bars.push(todayBar);

  const change = Number((quote.price - quote.prevClose).toFixed(2));
  const changePercent = Number(((change / quote.prevClose) * 100).toFixed(2));

  return {
    symbol: inst.symbol,
    shortName: inst.name,
    regularMarketPrice: Number(quote.price.toFixed(2)),
    regularMarketChange: change,
    regularMarketChangePercent: changePercent,
    regularMarketDayHigh: todayBar.high,
    regularMarketDayLow: todayBar.low,
    regularMarketVolume: quote.volume,
    marketState: 'REGULAR',
    currency: 'INR',
    bars
  };
}

/**
 * Complete Algorithmic Market & Trend Analysis
 */
async function analyzeAsset(symbol) {
  const rawData = await fetchRawMarketData(symbol);
  const { bars, regularMarketPrice } = rawData;
  const lastBar = bars[bars.length - 1];

  // 1. Calculate Technical Indicators
  const rsi = calculateRSI(bars, 14);
  const macd = calculateMACD(bars, 12, 26, 9);
  const vwap = calculateVWAP(bars);
  const bollinger = calculateBollingerBands(bars, 20, 2);
  const atr = calculateATR(bars, 14);
  const volumeAnalysis = analyzeVolume(bars, 20);
  const pivots = calculatePivotPoints(lastBar);

  // EMAs: 9, 21, 50, 200
  const ema9Arr = calculateEMA(bars, 9);
  const ema21Arr = calculateEMA(bars, 21);
  const ema50Arr = calculateEMA(bars, 50);
  const ema200Arr = calculateEMA(bars, 200);

  const emas = [
    { period: 9, value: ema9Arr[ema9Arr.length - 1]?.value || regularMarketPrice, history: ema9Arr.slice(-100) },
    { period: 21, value: ema21Arr[ema21Arr.length - 1]?.value || regularMarketPrice, history: ema21Arr.slice(-100) },
    { period: 50, value: ema50Arr[ema50Arr.length - 1]?.value || regularMarketPrice, history: ema50Arr.slice(-100) },
    { period: 200, value: ema200Arr[ema200Arr.length - 1]?.value || regularMarketPrice, history: ema200Arr.slice(-100) }
  ];

  // 2. Candlestick Pattern Detection
  const candlestickPatterns = detectCandlestickPatterns(bars);

  // 3. Tomorrow's Opening Prediction Model
  const prediction = generateMarketPrediction({
    symbol: rawData.symbol,
    currentPrice: regularMarketPrice,
    bars,
    rsi,
    macd,
    vwap,
    bollinger,
    atr,
    volume: volumeAnalysis,
    pivots,
    candlestickPatterns,
    emas
  });

  return {
    meta: {
      symbol: rawData.symbol,
      name: rawData.shortName,
      price: regularMarketPrice,
      change: rawData.regularMarketChange,
      changePercent: Number(rawData.regularMarketChangePercent.toFixed(2)),
      dayHigh: rawData.regularMarketDayHigh,
      dayLow: rawData.regularMarketDayLow,
      volume: rawData.regularMarketVolume,
      currency: rawData.currency,
      lastUpdated: new Date().toISOString()
    },
    prediction,
    indicators: {
      rsi,
      macd: {
        macd: macd.macd,
        signal: macd.signal,
        histogram: macd.histogram,
        status: macd.status
      },
      vwap,
      bollinger,
      atr,
      volume: volumeAnalysis,
      pivots,
      emas: emas.map(e => ({ period: e.period, value: Number(e.value.toFixed(2)) }))
    },
    candlestickPatterns,
    chartData: {
      candles: bars.slice(-120), // Last 120 bars for smooth responsive charting
      ema9: ema9Arr.slice(-120),
      ema21: ema21Arr.slice(-120),
      ema50: ema50Arr.slice(-120),
      ema200: ema200Arr.slice(-120)
    }
  };
}


/**
 * Search NSE equities and NSE/BSE indices in the official Upstox instrument master.
 */
async function searchSymbols(query) {
  const q = (query || '').trim().toLowerCase();
  if (!q) return [];
  const { list } = await loadInstruments();

  const scored = [];
  for (const item of list) {
    const sym = item.symbol.replace('.NS', '').toLowerCase();
    const trading = (item.tradingSymbol || '').toLowerCase();
    const name = (item.name || '').toLowerCase();
    let score = -1;
    if (sym === q || trading === q) score = 0;
    else if (sym.startsWith(q) || trading.startsWith(q)) score = 1;
    else if (name.startsWith(q)) score = 2;
    else if (name.includes(q) || sym.includes(q)) score = 3;
    if (score < 0) continue;
    if (item.type === 'INDEX') score -= 0.5;
    if (INDEX_INSTRUMENTS[item.symbol]) score -= 0.5;
    scored.push({ score, item });
  }

  return scored
    .sort((a, b) => a.score - b.score || a.item.name.localeCompare(b.item.name))
    .slice(0, 8)
    .map(({ item }) => ({ symbol: item.symbol, name: item.name, exchange: item.exchange, type: item.type }));
}

/**
 * Fetch Market Overview for Top Benchmark Indices
 */
async function getIndicesOverview() {
  const indices = ['^NSEI', '^BSESN', '^NSEBANK'];
  const results = await Promise.all(
    indices.map(async sym => {
      try {
        const analysis = await analyzeAsset(sym);
        return {
          symbol: analysis.meta.symbol,
          name: analysis.meta.name,
          price: analysis.meta.price,
          change: analysis.meta.change,
          changePercent: analysis.meta.changePercent,
          predictedTrend: analysis.prediction.predictedTrend,
          confidenceScore: analysis.prediction.confidenceScore,
          gapProjection: analysis.prediction.gapProjection,
          badgeColor: analysis.prediction.badgeColor
        };
      } catch (e) {
        console.error(`Indices overview: ${sym} failed: ${e.message}`);
        return null;
      }
    })
  );

  const ok = results.filter(Boolean);
  if (ok.length === 0) throw new Error('Upstox market data is unavailable for all benchmark indices.');
  return ok;
}

/**
 * Fetch 1-Month Accuracy & Performance Report
 */
async function getAssetAccuracyReport(symbol, days = 30) {
  const rawData = await fetchRawMarketData(symbol);
  const report = generateAccuracyReport(rawData.bars, days, rawData.symbol);
  return {
    meta: {
      symbol: rawData.symbol,
      name: rawData.shortName,
      price: rawData.regularMarketPrice,
      currency: rawData.currency
    },
    report
  };
}

function clearMarketCache() {
  cache.clear();
  return { success: true, message: 'Market memory cache cleared.' };
}

module.exports = {
  analyzeAsset,
  searchSymbols,
  getIndicesOverview,
  normalizeSymbol,
  getAssetAccuracyReport,
  clearMarketCache
};
