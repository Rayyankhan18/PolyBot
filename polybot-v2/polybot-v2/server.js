// server.js — PolyBot 5M v2
// Fixes: maker orders, fee-adjusted Kelly, top-2 filter, WebSocket, compounding tracker

import "dotenv/config";
import express from "express";
import cors from "cors";
import cron from "node-cron";
import fs from "fs";
import {
  fetchFiveMinMarkets, fetchSpotPrices,
  executeTrade, getBalance, getPositions
} from "./lib/polymarket.js";
import { getSignal, topSignals } from "./lib/signals.js";
import { canTrade, kellySize, recordOutcome, addFunds, getStats } from "./lib/risk.js";

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 3000;

// State
let markets = [];
let spotPrices = {};
let priceHistory = {};
let lastAnalysisTime = null;

const STATE_FILE = "./.bot_state.json";
let autoRunning = false;
try {
  if (fs.existsSync(STATE_FILE)) {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
    if (s.autoRunning) autoRunning = true;
  }
} catch (e) {}

function saveState() {
  try {
    fs.writeFileSync(STATE_FILE, JSON.stringify({ autoRunning }));
  } catch (e) {}
}

let pendingOrders = {}; // track GTC orders for outcome recording

// ── Momentum tracker ──────────────────────────────────────
function updatePriceHistory(prices) {
  for (const [sym, data] of Object.entries(prices)) {
    if (!priceHistory[sym]) priceHistory[sym] = [];
    priceHistory[sym] = [...priceHistory[sym].slice(-8), { price: data.price, time: Date.now() }];
  }
}

function getMomentum(sym) {
  const hist = priceHistory[sym] || [];
  if (hist.length < 3) return { consecutive: 0, direction: "flat", velocity: 0 };
  const recent = hist.slice(-4);
  const changes = recent.slice(1).map((h, i) => (h.price - recent[i].price) / recent[i].price);
  const allUp = changes.every(c => c > 0);
  const allDown = changes.every(c => c < 0);
  const consecutive = allUp ? changes.length : allDown ? -changes.length : 0;
  return {
    consecutive,
    direction: consecutive > 0 ? "up" : consecutive < 0 ? "down" : "flat",
    velocity: changes[changes.length - 1] * 100,
  };
}

// ── Window countdown ──────────────────────────────────────
function windowSecondsLeft() {
  const now = new Date();
  return 300 - ((now.getMinutes() % 5) * 60 + now.getSeconds());
}

// ── Routes ────────────────────────────────────────────────

// Health
app.get("/", (_, res) => res.json({ status: "ok", bot: "PolyBot 5M v2", time: new Date().toISOString() }));

// Status + compounding stats
app.get("/api/status", async (_, res) => {
  try {
    const [balance, positions, stats] = await Promise.all([getBalance(), getPositions(), getStats()]);
    res.json({
      ok: true,
      balance_usdc: balance?.usdc || 0,
      open_positions: positions?.length || 0,
      markets_loaded: markets.length,
      auto_running: autoRunning,
      window_seconds: windowSecondsLeft(),
      last_analysis: lastAnalysisTime,
      spot_prices: spotPrices,
      ...stats,
    });
  } catch (e) { res.json({ ok: false, error: e.message }); }
});

// Load markets
app.get("/api/markets", async (_, res) => {
  try {
    markets = await fetchFiveMinMarkets();
    res.json({ ok: true, count: markets.length, markets });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Full analysis — returns ALL signals + top 2 recommended
app.post("/api/analyze", async (_, res) => {
  try {
    if (markets.length === 0) markets = await fetchFiveMinMarkets();
    spotPrices = await fetchSpotPrices();
    updatePriceHistory(spotPrices);

    const windowSecs = windowSecondsLeft();
    const allSignals = [];

    for (const market of markets) {
      try {
        const sig = await getSignal({
          market,
          spotData: spotPrices[market.sym],
          momentum: getMomentum(market.sym),
          windowSeconds: windowSecs,
        });
        if (sig) {
          const stats = getStats();
          const sizing = kellySize(sig.gross_edge_pct, sig.confidence, sig.fee_pct);
          allSignals.push({
            ...sig,
            market,
            kelly_size: sizing,
            market_fee_pct: sig.fee_pct,
            net_edge_pct: sig.net_edge_pct,
          });
        }
      } catch (e) { console.error(`Signal error ${market.sym}:`, e.message); }
      await new Promise(r => setTimeout(r, 250));
    }

    const recommended = topSignals(allSignals, 2); // TOP 2 ONLY
    lastAnalysisTime = new Date().toISOString();

    res.json({
      ok: true,
      all_signals: allSignals,
      recommended,            // ← only 2 high-conviction trades per window
      window_seconds: windowSecs,
      timestamp: lastAnalysisTime,
    });
  } catch (e) { res.status(500).json({ ok: false, error: e.message }); }
});

// Execute single trade
app.post("/api/execute", async (req, res) => {
  const { market_id, signal, gross_edge_pct, net_edge_pct, confidence, fee_pct, kelly_size } = req.body;

  try {
    const market = markets.find(m => m.id === market_id);
    if (!market) return res.status(404).json({ ok: false, error: "Market not found — call /api/markets first" });

    // Risk checks
    const riskCheck = canTrade(net_edge_pct);
    if (!riskCheck.ok) return res.status(400).json({ ok: false, error: riskCheck.reason });

    const sizing = kelly_size || kellySize(gross_edge_pct, confidence, fee_pct);
    if (sizing.size_usdc < 1) return res.status(400).json({ ok: false, error: "Position size below $1 minimum" });

    const isBuyUp = signal === "BUY_UP";
    const token_id = isBuyUp ? market.up_token_id : market.down_token_id;
    const price = isBuyUp ? market.up_price : market.down_price;

    if (!token_id) return res.status(400).json({ ok: false, error: "Token ID missing — market may have expired" });

    const result = await executeTrade({ token_id, signal, size_usdc: sizing.size_usdc, price, market });

    // Track pending GTC orders for outcome recording later
    if (result.order_id) {
      pendingOrders[result.order_id] = {
        market_id, signal, size_usdc: sizing.size_usdc,
        fee_pct, timestamp: Date.now()
      };
    }

    console.log(`[EXECUTE] ${market.sym} ${signal} $${sizing.size_usdc} → ${result.status}`);
    res.json({ ok: true, ...result, sizing });

  } catch (e) {
    console.error("[EXECUTE]", e.message);
    res.status(500).json({ ok: false, error: e.message });
  }
});

// Record trade outcome (call after market resolves)
app.post("/api/outcome", (req, res) => {
  const { pnl, fee_paid = 0, rebate_earned = 0 } = req.body;
  if (typeof pnl !== "number") return res.status(400).json({ ok: false, error: "pnl required" });
  recordOutcome(pnl, fee_paid, rebate_earned);
  res.json({ ok: true, stats: getStats() });
});

// Add funds (when you top up your Polymarket wallet)
app.post("/api/deposit", (req, res) => {
  const { amount } = req.body;
  if (!amount || amount < 1) return res.status(400).json({ ok: false, error: "Invalid amount" });
  addFunds(amount);
  res.json({ ok: true, stats: getStats() });
});

// Compounding projection
app.get("/api/projection", (_, res) => {
  res.json({ ok: true, ...getStats() });
});

// ── Auto mode ─────────────────────────────────────────────
app.post("/api/auto/start", (_, res) => {
  autoRunning = true;
  saveState();
  console.log("[AUTO] Started");
  res.json({ ok: true, message: "Auto-trading started. Fires 90s before each 5-min window (top 2 signals only, confidence ≥72%)." });
});

app.post("/api/auto/stop", (_, res) => {
  autoRunning = false;
  saveState();
  console.log("[AUTO] Stopped");
  res.json({ ok: true, message: "Auto-trading stopped." });
});

// ── Cron: fires 90s before each 5-min window ─────────────
// At :30s past :03, :08, :13, :18, :23, :28, :33, :38, :43, :48, :53, :58
cron.schedule("30 3,8,13,18,23,28,33,38,43,48,53,58 * * * *", async () => {
  if (!autoRunning) return;

  console.log(`\n[CRON] Window trigger | ${windowSecondsLeft()}s remaining`);

  try {
    // Refresh markets + prices
    markets = await fetchFiveMinMarkets();
    spotPrices = await fetchSpotPrices();
    updatePriceHistory(spotPrices);

    const windowSecs = windowSecondsLeft();
    const allSignals = [];

    for (const market of markets) {
      try {
        const sig = await getSignal({
          market, spotData: spotPrices[market.sym],
          momentum: getMomentum(market.sym), windowSeconds: windowSecs,
        });
        if (sig) {
          const sizing = kellySize(sig.gross_edge_pct, sig.confidence, sig.fee_pct);
          allSignals.push({ ...sig, market, kelly_size: sizing });
        }
      } catch {}
      await new Promise(r => setTimeout(r, 200));
    }

    // TOP 2 only, confidence >= threshold
    const minConf = parseInt(process.env.AUTO_EXECUTE_MIN_CONFIDENCE || "72");
    const trades = topSignals(allSignals, 2).filter(s => s.confidence >= minConf);

    console.log(`[CRON] ${allSignals.filter(s=>s.signal!=="SKIP").length} signals → executing ${trades.length} (top 2, conf≥${minConf}%)`);

    for (const sig of trades) {
      const riskCheck = canTrade(sig.net_edge_pct);
      if (!riskCheck.ok) { console.log(`[CRON] SKIP: ${riskCheck.reason}`); continue; }

      try {
        const isBuyUp = sig.signal === "BUY_UP";
        const token_id = isBuyUp ? sig.market.up_token_id : sig.market.down_token_id;
        const price = isBuyUp ? sig.market.up_price : sig.market.down_price;

        const result = await executeTrade({
          token_id, signal: sig.signal,
          size_usdc: sig.kelly_size.size_usdc,
          price, market: sig.market,
        });
        console.log(`[AUTO TRADE] ${sig.market.sym} ${sig.signal} $${sig.kelly_size.size_usdc} | ${sig.strategy} | edge: +${sig.net_edge_pct?.toFixed(1)}% | ${result.status}`);
      } catch (e) { console.error(`[AUTO TRADE ERROR] ${e.message}`); }

      await new Promise(r => setTimeout(r, 500));
    }
  } catch (e) { console.error("[CRON ERROR]", e.message); }
});

// ── Start ─────────────────────────────────────────────────
app.listen(PORT, () => {
  const stats = getStats();
  console.log(`
╔════════════════════════════════════════════════╗
║  PolyBot 5M v2 — RUNNING                       ║
║  Port: ${PORT}                                    ║
║  Bankroll: $${stats.bankroll.toFixed(2).padEnd(35)}║
╚════════════════════════════════════════════════╝

  Endpoints:
  GET  /api/status      — balance + compounding stats
  GET  /api/markets     — load live 5-min markets
  POST /api/analyze     — Claude signal analysis
  POST /api/execute     — execute a trade
  POST /api/outcome     — record win/loss
  POST /api/deposit     — add funds to bankroll
  GET  /api/projection  — compounding projections
  POST /api/auto/start  — start 24/7 auto-trading
  POST /api/auto/stop   — stop auto-trading

  Rules:
  ✓ Top 2 signals per window only
  ✓ Min net edge: ${process.env.MIN_EDGE_PCT || 3}% (after fees)
  ✓ Max trade size: ${process.env.MAX_TRADE_PCT || 3}% bankroll (half-Kelly)
  ✓ Daily loss limit: ${process.env.DAILY_LOSS_LIMIT_PCT || 12}%
  ✓ GTC maker orders = earn rebates instead of paying fees
  ✓ Auto-fires 90s before each 5-min window
`);

  if (!process.env.CLOB_API_KEY) {
    console.warn("⚠  CLOB_API_KEY missing — run: npm run setup\n");
  }
});
