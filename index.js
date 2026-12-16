const express = require('express');
const cors = require('cors');
const WebSocket = require('ws');

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.BOT_AUTH_KEY || 'mahdi_secret_key_123';
const TD_API_KEY = process.env.TWELVE_DATA_API_KEY || '';

// Cache structure: key = `${tdSymbol}_${timeframeSec}` -> { candles: [], lastFetch: 0, subscribed: false }
const candleStore = new Map();
let tdWs = null;
const activeSubscriptions = new Set();

function normalizeSymbol(rawSymbol = 'EURUSD') {
  const cleaned = String(rawSymbol).replace(/_otc$/i, '').replace(/[^a-zA-Z0-9/]/g, '').toUpperCase();
  if (cleaned.includes('/')) return cleaned;
  if (cleaned.length === 6) {
    return `${cleaned.slice(0, 3)}/${cleaned.slice(3)}`;
  }
  if (cleaned.endsWith('USDT')) {
    return `${cleaned.slice(0, -4)}/USD`;
  }
  return cleaned;
}

function mapInterval(timeframeSec = 60) {
  const sec = Number(timeframeSec) || 60;
  if (sec <= 60) return '1min';
  if (sec <= 300) return '5min';
  if (sec <= 900) return '15min';
  if (sec <= 1800) return '30min';
  if (sec <= 3600) return '1h';
  return '1min';
}

async function fetchHistoricalCandles(rawSymbol, timeframeSec, outputsize = 60) {
  const tdSymbol = normalizeSymbol(rawSymbol);
  const interval = mapInterval(timeframeSec);
  const safeSize = Math.max(30, Math.min(Number(outputsize) || 60, 500));

  if (!TD_API_KEY) {
    throw new Error('TWELVE_DATA_API_KEY is missing in environment variables');
  }

  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(tdSymbol)}&interval=${interval}&outputsize=${safeSize}&apikey=${encodeURIComponent(TD_API_KEY)}`;
  const res = await fetch(url);
  const data = await res.json();

  if (!data || data.status === 'error' || !Array.isArray(data.values)) {
    throw new Error(data?.message || 'Failed to fetch historical candles from Twelve Data');
  }

  // Twelve Data returns newest first -> reverse to chronological order
  const candles = data.values
    .slice()
    .reverse()
    .map((item) => {
      const tsSec = Math.floor(new Date(item.datetime.replace(' ', 'T') + 'Z').getTime() / 1000);
      return {
        time: tsSec,
        open: Number(item.open),
        high: Number(item.high),
        low: Number(item.low),
        close: Number(item.close),
      };
    })
    .filter((c) => Number.isFinite(c.time) && Number.isFinite(c.close));

  return candles;
}

function applyLiveTickToStore(tdSymbol, price, tsSec) {
  if (!Number.isFinite(price) || price <= 0) return;

  for (const [key, entry] of candleStore.entries()) {
    if (!key.startsWith(`${tdSymbol}_`)) continue;
    const tfSec = entry.timeframeSec || 60;
    const bucketTime = tsSec - (tsSec % tfSec);
    const candles = entry.candles;

    if (!candles || candles.length === 0) continue;

    const last = candles[candles.length - 1];

    if (bucketTime > last.time) {
      // New candle started
      candles.push({
        time: bucketTime,
        open: price,
        high: price,
        low: price,
        close: price,
      });
      if (candles.length > 500) {
        candles.shift();
      }
    } else {
      // Update currently running candle
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      last.close = price;
    }
  }
}

function sendSubscribe(tdSymbol) {
  activeSubscriptions.add(tdSymbol);
  if (tdWs && tdWs.readyState === WebSocket.OPEN) {
    tdWs.send(
      JSON.stringify({
        action: 'subscribe',
        params: {
          symbols: Array.from(activeSubscriptions).join(','),
        },
      })
    );
  }
}

function connectTwelveDataWebSocket() {
  if (!TD_API_KEY) return;

  const wsUrl = `wss://ws.twelvedata.com/v1/quotes/price?apikey=${encodeURIComponent(TD_API_KEY)}`;
  tdWs = new WebSocket(wsUrl);

  tdWs.on('open', () => {
    console.log('Connected to Twelve Data WebSocket');
    if (activeSubscriptions.size > 0) {
      tdWs.send(
        JSON.stringify({
          action: 'subscribe',
          params: {
            symbols: Array.from(activeSubscriptions).join(','),
          },
        })
      );
    }
  });

  tdWs.on('message', (raw) => {
    try {
      const msg = JSON.parse(raw.toString());
      if (msg.event === 'price' && msg.symbol && msg.price !== undefined) {
        const price = Number(msg.price);
        const tsSec = msg.timestamp ? Number(msg.timestamp) : Math.floor(Date.now() / 1000);
        applyLiveTickToStore(String(msg.symbol).toUpperCase(), price, tsSec);
      }
    } catch (err) {
      console.error('WS message parse error:', err.message);
    }
  });

  tdWs.on('close', () => {
    console.log('Twelve Data WebSocket closed, reconnecting in 5s...');
    setTimeout(connectTwelveDataWebSocket, 5000);
  });

  tdWs.on('error', (err) => {
    console.error('Twelve Data WebSocket error:', err.message);
  });
}

// Auth middleware
app.use((req, res, next) => {
  const key = req.header('X-BOT-AUTH-KEY');
  if (!key || key !== API_KEY) {
    return res.status(401).json({ error: 'Unauthorized: Invalid X-BOT-AUTH-KEY' });
  }
  next();
});

async function getPreparedCandles(symbol, timeframeSec, limit) {
  const tdSymbol = normalizeSymbol(symbol);
  const tfSec = Number(timeframeSec) || 60;
  const safeLimit = Math.max(30, Math.min(Number(limit) || 60, 500));
  const cacheKey = `${tdSymbol}_${tfSec}`;
  const now = Date.now();

  sendSubscribe(tdSymbol);

  let entry = candleStore.get(cacheKey);
  if (!entry || entry.candles.length < 30 || now - entry.lastFetch > 60000) {
    const freshCandles = await fetchHistoricalCandles(tdSymbol, tfSec, safeLimit);
    entry = {
      candles: freshCandles,
      timeframeSec: tfSec,
      lastFetch: now,
    };
    candleStore.set(cacheKey, entry);
  }

  return {
    tdSymbol,
    candles: entry.candles.slice(-safeLimit),
  };
}

app.get('/candles', async (req, res) => {
  try {
    const { symbol = 'EURUSD', timeframe = '60', limit = '60' } = req.query;
    const tfNumber = Number(timeframe) || 60;
    const { tdSymbol, candles } = await getPreparedCandles(symbol, tfNumber, limit);
    const runningCandle = candles[candles.length - 1] || null;

    res.json({
      symbol: String(symbol),
      resolvedSymbol: tdSymbol,
      timeframe: tfNumber,
      runningCandle,
      candles,
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

app.get('/quote', async (req, res) => {
  try {
    const { symbol = 'EURUSD', timeframe = '60' } = req.query;
    const { tdSymbol, candles } = await getPreparedCandles(symbol, timeframe, 30);
    const last = candles[candles.length - 1];

    res.json({
      symbol: String(symbol),
      resolvedSymbol: tdSymbol,
      price: last.close,
      runningCandle: last,
      timestamp: last.time * 1000,
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

connectTwelveDataWebSocket();

app.listen(PORT, () => {
  console.log(`Bridge server running on port ${PORT}`);
});
