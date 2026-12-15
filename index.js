const express = require('express');
const cors = require('cors');
const app = express();

app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.BOT_AUTH_KEY || 'mahdi_secret_key_123';

// অথেনটিকেশন মিডলওয়্যার
app.use((req, res, next) => {
  const key = req.header('X-BOT-AUTH-KEY');
  if (!key || key !== API_KEY) {
    return res.status(401).json({ error: 'Unauthorized: Invalid X-BOT-AUTH-KEY' });
  }
  next();
});

// স্যাম্পল/ব্রিজ ক্যান্ডেল এন্ডপয়েন্ট (এখানে আপনার লাইভ ডেটা ফিড যুক্ত হবে)
app.get('/candles', (req, res) => {
  const { symbol = 'EURUSD_otc', timeframe = '60' } = req.query;
  // এখানে আপনার সংগৃহীত লাইভ OHLC অ্যারে রিটার্ন করবেন
  res.json({
    symbol,
    timeframe: Number(timeframe),
    candles: [
      { time: Math.floor(Date.now() / 1000) - 60, open: 1.0850, high: 1.0855, low: 1.0848, close: 1.0853 }
    ]
  });
});

app.get('/quote', (req, res) => {
  const { symbol = 'EURUSD_otc' } = req.query;
  res.json({ symbol, price: 1.0853, timestamp: Date.now() });
});

app.listen(PORT, () => console.log(`Bridge server running on port ${PORT}`));