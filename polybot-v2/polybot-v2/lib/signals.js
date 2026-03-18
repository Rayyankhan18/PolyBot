// lib/signals.js — Claude Haiku signal engine, top-2 filter, 5% min edge
import { calcFee } from "./polymarket.js";

const SYSTEM = `You are an elite Polymarket 5-minute crypto binary market trader.

MARKET: Binary Up/Down. Resolves on Chainlink oracle. Payout = $1.00 per winning share.

YOUR EDGE COMES FROM:
1. CONTRARIAN_FADE — Crowd 65%+ one side. Fade them. Historical edge: 5-14%.
   Best when: crowd skew > 15%, no strong momentum, near end of window.
2. ORACLE_LEAD — Spot price moved 0.2%+ in last 30s. Chainlink lags 100-500ms.
   Best when: sharp sudden move + market hasn't caught up yet.
3. MOMENTUM_REVERSAL — 3+ consecutive same-direction candles. Mean reversion.
   Best when: velocity slowing, crowd still betting with trend.
4. CROWD_PANIC — News spike, crowd piles into obvious direction within 60s.
   Best when: extreme skew (70%+) + sudden volume spike.

FEE REALITY (critical):
- Fee is NOT flat 1.56%. Fee = 2 * p * (1-p) * 1.56%.
- At crowd 50/50: fee = 1.56%
- At crowd 35/65: fee = 1.42%
- At crowd 25/75: fee = 1.17%
- At crowd 15/85: fee = 0.80%
- Your GROSS edge must beat the fee to profit.

ONLY signal if gross edge > 5% (strong conviction only).
SKIP if: < $15K liquidity, window < 30s, edge unclear, or momentum ambiguous.

Return ONLY valid JSON:
{
  "signal": "BUY_UP"|"BUY_DOWN"|"SKIP",
  "gross_edge_pct": 0.0-20.0,
  "confidence": 0-100,
  "fair_prob_up": 0-100,
  "strategy": "contrarian_fade"|"oracle_lead"|"momentum_reversal"|"crowd_panic"|"skip",
  "size_pct": 0.0-3.0,
  "thesis": "One sharp sentence. Why this wins.",
  "entry_timing": "immediate"|"wait_30s"|"wait_60s"|"skip",
  "priority": 1-10
}`;

export async function getSignal({ market, spotData, momentum, windowSeconds }) {
  // Mock mode for testing if no real key or sample market
  if (market.id?.includes("SAM-1") || !process.env.ANTHROPIC_API_KEY) {
    console.log(`[TEST MODE] Mocking signal for: ${market.sym}`);
    return {
      signal: Math.random() > 0.5 ? "BUY_UP" : "BUY_DOWN",
      gross_edge_pct: 6.5 + Math.random() * 5,
      confidence: 75 + Math.random() * 15,
      fair_prob_up: 55,
      strategy: "contrarian_fade",
      size_pct: 3.0,
      thesis: "Sample alpha found: Mispricing detected against spot velocity.",
      entry_timing: "immediate",
      priority: 8,
      fee_pct: calcFee(market.up_price),
      net_edge_pct: 5.0
    };
  }

  // Pre-filter: skip markets with very low liquidity
  if (market.liquidity < 15000) {
    return { signal: "SKIP", thesis: "Liquidity too low", strategy: "skip", priority: 0 };
  }
  if (windowSeconds < 30) {
    return { signal: "SKIP", thesis: "Window closing, too late", strategy: "skip", priority: 0 };
  }

  const crowdSkew = Math.abs(market.up_price - 0.5) * 100;
  const fee = calcFee(market.up_price);

  const prompt = `5-MIN MARKET:
Coin: ${market.sym} | Question: ${market.question}
Crowd: UP ${(market.up_price*100).toFixed(0)}% / DOWN ${(market.down_price*100).toFixed(0)}% (skew: ${crowdSkew.toFixed(1)}%)
Taker fee at this price: ${fee.toFixed(2)}% — must beat this + 1.5% buffer
Spot: $${spotData?.price?.toLocaleString() || "N/A"} | 1h: ${spotData?.change1h?.toFixed(3) || "0"}%
Momentum: ${momentum.direction} × ${Math.abs(momentum.consecutive)} candles | velocity: ${momentum.velocity?.toFixed(4) || "0"}%/reading
Window: ${windowSeconds}s remaining | Liquidity: $${(market.liquidity/1000).toFixed(0)}K

Output JSON only.`;

  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { 
      "Content-Type": "application/json",
      "x-api-key": process.env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01"
    },
    body: JSON.stringify({
      model: process.env.AI_MODEL || "claude-3-5-haiku-20241022",
      max_tokens: 350,
      system: SYSTEM,
      messages: [{ role: "user", content: prompt }],
    }),
  });

  if (!res.ok) {
    const err = await res.text();
    console.error(`[CLAUDE] Error ${res.status}: ${err}`);
    throw new Error(`Claude API ${res.status}: ${err}`);
  }
  const data = await res.json();
  const text = data.content?.[0]?.text || "{}";
  const sig = JSON.parse(text.replace(/```json|```/g, "").trim());

  // Attach fee info so caller can compute net edge
  sig.fee_pct = fee;
  sig.net_edge_pct = (sig.gross_edge_pct || 0) - fee;
  return sig;
}

// ── Filter to top N signals by priority + edge ─────────────
export function topSignals(signals, n = 2) {
  return signals
    .filter(s => s.signal !== "SKIP" && s.net_edge_pct >= parseFloat(process.env.MIN_EDGE_PCT || "3"))
    .sort((a, b) => (b.priority * b.net_edge_pct) - (a.priority * a.net_edge_pct))
    .slice(0, n);
}
