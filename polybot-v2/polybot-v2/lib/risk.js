// lib/risk.js — Kelly sizing, compounding tracker, daily limits

const state = {
  bankroll: parseFloat(process.env.STARTING_BANKROLL || "200"),
  startingBankroll: parseFloat(process.env.STARTING_BANKROLL || "200"),
  dailyPnl: 0,
  dailyTrades: 0,
  dailyWins: 0,
  dailyFeesPaid: 0,
  dailyRebatesEarned: 0,
  totalTrades: 0,
  totalWins: 0,
  totalPnl: 0,
  totalFeesPaid: 0,
  totalRebatesEarned: 0,
  dayStart: new Date().toDateString(),
  paused: false,
  pauseReason: "",
  history: [],  // daily snapshots for compounding chart
};

function checkDayReset() {
  const today = new Date().toDateString();
  if (state.dayStart !== today) {
    // Save daily snapshot
    state.history.push({
      date: state.dayStart,
      bankroll: state.bankroll,
      pnl: state.dailyPnl,
      trades: state.dailyTrades,
      winRate: state.dailyTrades > 0 ? (state.dailyWins / state.dailyTrades) : 0,
    });
    // Reset daily
    state.dailyPnl = 0;
    state.dailyTrades = 0;
    state.dailyWins = 0;
    state.dailyFeesPaid = 0;
    state.dailyRebatesEarned = 0;
    state.dayStart = today;
    state.paused = false;
    state.pauseReason = "";
    console.log(`[RISK] New day. Bankroll: $${state.bankroll.toFixed(2)}`);
  }
}

// ── Half-Kelly with fee-adjusted edge ─────────────────────
// Correct formula accounts for actual fee at this probability
export function kellySize(edgePct, confidence, feePct = 1.56) {
  checkDayReset();

  // Net edge after fee
  const netEdge = edgePct - feePct;
  if (netEdge <= 0) return { fraction: 0, pct: "0", size_usdc: 0 };

  const p = confidence / 100;
  const q = 1 - p;
  // b = net payout odds. At netEdge% advantage, payout ≈ 1/(1-netEdge/100) - 1
  const b = netEdge / 100 / (1 - netEdge / 100);
  if (b <= 0) return { fraction: 0, pct: "0", size_usdc: 0 };

  const fullKelly = (b * p - q) / b;
  const halfKelly = Math.max(0, fullKelly / 2); // half-kelly for safety

  const maxPct = parseFloat(process.env.MAX_TRADE_PCT || "3") / 100;
  const fraction = Math.min(halfKelly, maxPct);

  return {
    fraction,
    pct: (fraction * 100).toFixed(2),
    size_usdc: Math.max(1, parseFloat((state.bankroll * fraction).toFixed(2))),
  };
}

// ── Pre-trade check ────────────────────────────────────────
export function canTrade(netEdgePct) {
  checkDayReset();

  const minEdge = parseFloat(process.env.MIN_EDGE_PCT || "3");
  const maxDailyTrades = parseInt(process.env.MAX_DAILY_TRADES || "60");
  const lossLimit = state.bankroll * parseFloat(process.env.DAILY_LOSS_LIMIT_PCT || "12") / 100;

  if (state.paused) return { ok: false, reason: state.pauseReason };
  if (netEdgePct < minEdge) return { ok: false, reason: `Net edge ${netEdgePct.toFixed(1)}% < min ${minEdge}%` };
  if (state.dailyTrades >= maxDailyTrades) return { ok: false, reason: `Daily trade limit ${maxDailyTrades} reached` };
  if (state.dailyPnl < -lossLimit) {
    state.paused = true;
    state.pauseReason = `Daily loss limit hit ($${Math.abs(state.dailyPnl).toFixed(2)})`;
    return { ok: false, reason: state.pauseReason };
  }
  return { ok: true };
}

// ── Record outcome ─────────────────────────────────────────
export function recordOutcome(pnl, feePaid = 0, rebateEarned = 0) {
  checkDayReset();
  state.bankroll += pnl;
  state.dailyPnl += pnl;
  state.dailyTrades++;
  state.totalTrades++;
  state.dailyFeesPaid += feePaid;
  state.totalFeesPaid += feePaid;
  state.dailyRebatesEarned += rebateEarned;
  state.totalRebatesEarned += rebateEarned;
  state.totalPnl += pnl;
  if (pnl > 0) { state.dailyWins++; state.totalWins++; }
  console.log(`[RISK] PnL: ${pnl >= 0 ? "+" : ""}$${pnl.toFixed(3)} | Bankroll: $${state.bankroll.toFixed(2)} | Day: ${state.dailyPnl >= 0 ? "+" : ""}$${state.dailyPnl.toFixed(2)}`);
}

export function addFunds(amount) {
  state.bankroll += amount;
  console.log(`[RISK] Deposit: +$${amount} | New bankroll: $${state.bankroll.toFixed(2)}`);
}

export function getStats() {
  checkDayReset();
  const growth = ((state.bankroll - state.startingBankroll) / state.startingBankroll * 100);

  // Project compounding forward (30/60/90 days) based on recent daily avg
  const recentDays = state.history.slice(-7);
  const avgDailyReturn = recentDays.length > 0
    ? recentDays.reduce((a, d) => a + (d.pnl / (d.bankroll - d.pnl || state.startingBankroll)), 0) / recentDays.length
    : 0.01; // default 1% daily estimate

  const project = (days) => state.bankroll * Math.pow(1 + avgDailyReturn, days);

  return {
    bankroll: state.bankroll,
    startingBankroll: state.startingBankroll,
    growth_pct: growth.toFixed(2),
    dailyPnl: state.dailyPnl,
    dailyTrades: state.dailyTrades,
    dailyWinRate: state.dailyTrades > 0 ? (state.dailyWins / state.dailyTrades * 100).toFixed(1) : "—",
    dailyFeesPaid: state.dailyFeesPaid.toFixed(3),
    dailyRebatesEarned: state.dailyRebatesEarned.toFixed(3),
    totalTrades: state.totalTrades,
    totalWinRate: state.totalTrades > 0 ? (state.totalWins / state.totalTrades * 100).toFixed(1) : "—",
    totalPnl: state.totalPnl.toFixed(2),
    totalFeesPaid: state.totalFeesPaid.toFixed(2),
    totalRebatesEarned: state.totalRebatesEarned.toFixed(2),
    paused: state.paused,
    pauseReason: state.pauseReason,
    history: state.history,
    projections: {
      days30: project(30).toFixed(2),
      days60: project(60).toFixed(2),
      days90: project(90).toFixed(2),
    },
  };
}
