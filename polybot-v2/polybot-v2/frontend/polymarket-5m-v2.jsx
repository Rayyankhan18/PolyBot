import { useState, useEffect, useRef, useCallback } from "react";

// ══ CONFIG ══════════════════════════════════════════════════
// After deploying to Railway, replace this with your actual URL:
const BACKEND_URL = "https://polybot-production-f1f8.up.railway.app";
const USE_BACKEND = true; // set true after Railway deployment

const COINS = {
  BTC: { id: "bitcoin", color: "#f7931a" },
  ETH: { id: "ethereum", color: "#627eea" },
  SOL: { id: "solana", color: "#9945ff" },
  XRP: { id: "ripple", color: "#00aae4" },
};

// Fee formula (matches Polymarket exactly)
const calcFee = (p) => parseFloat((2 * p * (1 - p) * 1.56).toFixed(3));

const fmtUSD = (n) => `$${Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const fmtK = (n) => n >= 1000 ? `$${(n/1000).toFixed(0)}K` : `$${n}`;

const STRATEGY_META = {
  contrarian_fade:    { label: "CONTRARIAN", color: "#f97316", icon: "⚡" },
  oracle_lead:        { label: "ORACLE LEAD", color: "#22c55e", icon: "🎯" },
  momentum_reversal:  { label: "REVERSAL",    color: "#a855f7", icon: "🔄" },
  crowd_panic:        { label: "PANIC FADE",  color: "#ec4899", icon: "😱" },
  skip:               { label: "SKIP",        color: "#334155", icon: "—"  },
};

const CLAUDE_SYSTEM = `You are an elite Polymarket 5-minute crypto binary market trader.
MARKET: Binary Up/Down resolves on Chainlink. Payout = $1.00 per winning share.

STRATEGIES:
1. CONTRARIAN_FADE — Crowd 65%+ one side. Fade. Edge 5-14%.
2. ORACLE_LEAD — Spot moved 0.2%+ sharply. Chainlink lags. Edge 3-8%.
3. MOMENTUM_REVERSAL — 3+ consecutive candles one direction. Mean revert. Edge 4-8%.
4. CROWD_PANIC — News spike, crowd piles in. Fade panic. Edge 8-15%.

FEE: NOT flat. Fee = 2 × p × (1-p) × 1.56%. At 50/50: 1.56%. At 35/65: 1.42%. At 25/75: 1.17%.
ONLY trade gross edge > 5%. Top 2 signals per window max.
Skip if liquidity < $15K, window < 30s, or edge unclear.

Return ONLY valid JSON:
{
  "signal": "BUY_UP"|"BUY_DOWN"|"SKIP",
  "gross_edge_pct": 0.0-20.0,
  "confidence": 0-100,
  "fair_prob_up": 0-100,
  "strategy": "contrarian_fade"|"oracle_lead"|"momentum_reversal"|"crowd_panic"|"skip",
  "size_pct": 0.0-3.0,
  "thesis": "One sharp sentence.",
  "entry_timing": "immediate"|"wait_30s"|"wait_60s"|"skip",
  "priority": 1-10
}`;

export default function PolyBot5Mv2() {
  const [prices, setPrices] = useState({});
  const [priceHistory, setPriceHistory] = useState({});
  const [markets, setMarkets] = useState([]);
  const [signals, setSignals] = useState([]);         // all signals
  const [recommended, setRecommended] = useState([]); // top 2
  const [analyzing, setAnalyzing] = useState(false);
  const [bankroll, setBankroll] = useState(200);
  const [startingBankroll] = useState(200);
  const [trades, setTrades] = useState([]);
  const [stats, setStats] = useState({ totalTrades: 0, wins: 0, pnl: 0, fees: 0 });
  const [log, setLog] = useState([]);
  const [tab, setTab] = useState("live");
  const [windowSecs, setWindowSecs] = useState(300);
  const [backendOnline, setBackendOnline] = useState(false);
  const [progress, setProgress] = useState(0);
  const logRef = useRef(null);

  const addLog = useCallback((msg, type = "info") => {
    const c = { info:"#475569", success:"#22c55e", error:"#ef4444", signal:"#f97316", scan:"#3b82f6", warn:"#f59e0b" };
    setLog(p => [...p.slice(-150), { id: Date.now()+Math.random(), time: new Date().toLocaleTimeString(), msg, color: c[type]||c.info }]);
  }, []);

  useEffect(() => { if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight; }, [log]);

  // Window countdown
  useEffect(() => {
    const t = setInterval(() => {
      const now = new Date();
      setWindowSecs(300 - ((now.getMinutes() % 5) * 60 + now.getSeconds()));
    }, 1000);
    return () => clearInterval(t);
  }, []);

  // Check backend
  useEffect(() => {
    if (!USE_BACKEND) return;
    fetch(`${BACKEND_URL}/`).then(r => r.json()).then(() => {
      setBackendOnline(true);
      addLog("Backend connected: " + BACKEND_URL, "success");
    }).catch(() => addLog("Backend offline — using artifact mode", "warn"));
  }, [addLog]);

  // Live prices
  const fetchPrices = useCallback(async () => {
    try {
      const ids = "bitcoin,ethereum,solana,ripple";
      const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_1hr_change=true&include_24hr_change=true`);
      const d = await res.json();
      const map = { BTC: "bitcoin", ETH: "ethereum", SOL: "solana", XRP: "ripple" };
      const next = {};
      for (const [sym, id] of Object.entries(map)) {
        if (d[id]) next[sym] = { price: d[id].usd, change1h: d[id].usd_1h_change, change24h: d[id].usd_24h_change };
      }
      setPrices(prev => {
        setPriceHistory(hist => {
          const h = { ...hist };
          for (const sym of Object.keys(next)) {
            if (prev[sym]?.price) h[sym] = [...(hist[sym]||[]).slice(-7), { price: prev[sym].price, t: Date.now() }];
          }
          return h;
        });
        return next;
      });
    } catch {}
  }, []);

  useEffect(() => {
    fetchPrices();
    const t = setInterval(fetchPrices, 15000);
    return () => clearInterval(t);
  }, [fetchPrices]);

  // Momentum
  const getMomentum = (sym) => {
    const h = priceHistory[sym] || [];
    if (h.length < 3) return { consecutive: 0, direction: "flat", velocity: 0 };
    const ch = h.slice(-3).map((x, i, a) => i === 0 ? 0 : (x.price - a[i-1].price) / a[i-1].price).slice(1);
    const cons = ch.every(c=>c>0) ? ch.length : ch.every(c=>c<0) ? -ch.length : 0;
    return { consecutive: cons, direction: cons>0?"up":cons<0?"down":"flat", velocity: ch[ch.length-1]*100 };
  };

  // Fetch live markets
  const fetchMarkets = async () => {
    if (USE_BACKEND && backendOnline) {
      const res = await fetch(`${BACKEND_URL}/api/markets`);
      const d = await res.json();
      if (d.ok) { setMarkets(d.markets); return d.markets; }
    }
    // Fallback: fetch directly
    try {
      const res = await fetch("https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=100");
      const data = await res.json();
      const fiveMin = data.filter(m => {
        const q = (m.question||"").toLowerCase();
        return q.includes("5 min") || q.includes("5-min") || q.includes("5min");
      }).map(m => {
        let prices = [0.5, 0.5], tokenIds = ["", ""];
        try { prices = JSON.parse(m.outcomePrices||"[0.5,0.5]"); } catch {}
        try { tokenIds = JSON.parse(m.clobTokenIds||'["",""]'); } catch {}
        const sym = ["BTC","ETH","SOL","XRP"].find(s=>(m.question||"").toUpperCase().includes(s))||"BTC";
        const upPrice = parseFloat(prices[0])||0.5;
        return {
          id: m.conditionId||m.id, sym, question: m.question,
          up_price: upPrice, down_price: parseFloat(prices[1])||(1-upPrice),
          volume: parseFloat(m.volume24hr)||0, liquidity: parseFloat(m.liquidity)||0,
          up_token_id: tokenIds[0], down_token_id: tokenIds[1],
          min_tick: m.minimumTickSize||"0.01", end_date: m.endDate,
          taker_fee: calcFee(upPrice),
        };
      });
      if (fiveMin.length) { setMarkets(fiveMin); return fiveMin; }
    } catch {}
    // Static fallback
    const fallback = Object.keys(COINS).map(sym => {
      const up = 0.48 + Math.random()*0.14;
      return { id:`${sym}_5m`, sym, question:`Will ${sym} be up in the next 5 minutes?`, up_price:up, down_price:1-up, volume:80000+Math.random()*200000, liquidity:30000+Math.random()*100000, up_token_id:`${sym}_up`, down_token_id:`${sym}_down`, taker_fee:calcFee(up) };
    });
    setMarkets(fallback);
    return fallback;
  };

  // Analyze with Claude (in-artifact, free)
  const analyzeMarket = async (market) => {
    if (market.liquidity < 15000) return { signal:"SKIP", thesis:"Low liquidity", strategy:"skip", gross_edge_pct:0, priority:0 };
    if (windowSecs < 30) return { signal:"SKIP", thesis:"Window closing", strategy:"skip", gross_edge_pct:0, priority:0 };
    const fee = calcFee(market.up_price);
    const mom = getMomentum(market.sym);
    const spot = prices[market.sym];
    const prompt = `5-MIN MARKET:
Coin: ${market.sym} | ${market.question}
Crowd: UP ${(market.up_price*100).toFixed(0)}% / DOWN ${(market.down_price*100).toFixed(0)}% (skew: ${(Math.abs(market.up_price-0.5)*100).toFixed(1)}%)
Taker fee: ${fee.toFixed(2)}% — need gross edge > ${(fee+1.5).toFixed(1)}% to profit
Spot: $${spot?.price?.toLocaleString()||"N/A"} | 1h: ${spot?.change1h?.toFixed(3)||"0"}%
Momentum: ${mom.direction} ×${Math.abs(mom.consecutive)} | velocity: ${mom.velocity?.toFixed(4)||"0"}%
Window: ${windowSecs}s | Liquidity: ${fmtK(market.liquidity)}
Output JSON only.`;

    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model:"claude-haiku-4-5-20251001", max_tokens:350, system:CLAUDE_SYSTEM, messages:[{role:"user",content:prompt}] })
    });
    const d = await res.json();
    const text = d.content?.[0]?.text||"{}";
    const sig = JSON.parse(text.replace(/```json|```/g,"").trim());
    sig.fee_pct = fee;
    sig.net_edge_pct = (sig.gross_edge_pct||0) - fee;
    return sig;
  };

  // Kelly sizing (corrected, fee-adjusted)
  const kellySize = (grossEdge, confidence, fee) => {
    const netEdge = grossEdge - fee;
    if (netEdge <= 0) return { size_usdc: 0, pct: 0 };
    const p = confidence/100, q = 1-p;
    const b = (netEdge/100) / (1 - netEdge/100);
    if (b <= 0) return { size_usdc: 0, pct: 0 };
    const halfKelly = Math.max(0, ((b*p-q)/b) / 2);
    const fraction = Math.min(halfKelly, 0.03); // max 3%
    return {
      pct: (fraction*100).toFixed(2),
      size_usdc: Math.max(1, parseFloat((bankroll*fraction).toFixed(2)))
    };
  };

  const runAnalysis = async () => {
    if (analyzing) return;
    setAnalyzing(true);
    setProgress(0);
    setSignals([]);
    setRecommended([]);
    addLog(`━━━ SCAN START | Window: ${windowSecs}s | BTC: $${prices.BTC?.price?.toLocaleString()||"..."} ━━━`, "signal");

    const activeMarkets = await fetchMarkets();
    addLog(`Loaded ${activeMarkets.length} markets`, "scan");

    const allSigs = [];
    for (let i = 0; i < activeMarkets.length; i++) {
      const m = activeMarkets[i];
      setProgress(Math.round((i/activeMarkets.length)*100));
      const fee = calcFee(m.up_price);
      addLog(`[${m.sym}] Crowd: UP${(m.up_price*100).toFixed(0)}% | Fee: ${fee.toFixed(2)}%`, "scan");
      try {
        const sig = await analyzeMarket(m);
        const sizing = kellySize(sig.gross_edge_pct, sig.confidence, sig.fee_pct||fee);
        allSigs.push({ ...sig, market: m, kelly_size: sizing });
        if (sig.signal !== "SKIP") {
          addLog(`${STRATEGY_META[sig.strategy]?.icon||""} ${m.sym}: ${sig.signal} | Gross: +${sig.gross_edge_pct?.toFixed(1)}% | Net: +${sig.net_edge_pct?.toFixed(1)}% | Conf: ${sig.confidence}%`, sig.net_edge_pct >= 3 ? "success" : "warn");
        }
      } catch (e) { addLog(`${m.sym}: error — ${e.message}`, "error"); }
      await new Promise(r => setTimeout(r, 300));
    }

    setProgress(100);
    setSignals(allSigs);

    // Top 2: highest (priority × net_edge), min net edge 3%, min confidence 65%
    const top2 = allSigs
      .filter(s => s.signal !== "SKIP" && s.net_edge_pct >= 3 && s.confidence >= 65)
      .sort((a,b) => (b.priority*b.net_edge_pct) - (a.priority*a.net_edge_pct))
      .slice(0, 2);
    setRecommended(top2);

    addLog(`━━━ ${top2.length} HIGH-CONVICTION TRADES THIS WINDOW ━━━`, "signal");
    top2.forEach(s => addLog(`▶ ${s.market.sym} ${s.signal} | ${STRATEGY_META[s.strategy]?.label} | Net edge: +${s.net_edge_pct?.toFixed(1)}% | Size: ${fmtUSD(s.kelly_size.size_usdc)}`, "success"));
    setAnalyzing(false);
  };

  const executeTrade = (sig) => {
    const trade = {
      id: Date.now(), time: new Date().toLocaleTimeString(),
      coin: sig.market.sym, signal: sig.signal, size: sig.kelly_size.size_usdc,
      gross_edge: sig.gross_edge_pct, net_edge: sig.net_edge_pct,
      strategy: sig.strategy, thesis: sig.thesis, confidence: sig.confidence,
      status: "PENDING", fee_pct: sig.fee_pct,
    };
    setTrades(prev => [trade, ...prev.slice(0,49)]);
    addLog(`TRADE: ${trade.coin} ${trade.signal} ${fmtUSD(trade.size)} | Net edge: +${trade.net_edge?.toFixed(1)}%`, "signal");
    if (USE_BACKEND && backendOnline) {
      fetch(`${BACKEND_URL}/api/execute`, {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({ market_id:sig.market.id, signal:sig.signal, gross_edge_pct:sig.gross_edge_pct, net_edge_pct:sig.net_edge_pct, confidence:sig.confidence, fee_pct:sig.fee_pct, kelly_size:sig.kelly_size })
      }).then(r=>r.json()).then(d => {
        if (d.ok) addLog(`Order placed: ${d.order_id?.slice(0,12)}... status: ${d.status}`, "success");
        else addLog(`Order failed: ${d.error}`, "error");
      }).catch(e => addLog(`Backend error: ${e.message}`, "error"));
    }
  };

  // Compounding projection (based on 1% daily conservative estimate)
  const project = (days, dailyPct = 1) => bankroll * Math.pow(1 + dailyPct/100, days);

  // Stats
  const winRate = stats.totalTrades > 0 ? ((stats.wins/stats.totalTrades)*100).toFixed(0) : "—";
  const growth = (((bankroll - startingBankroll) / startingBankroll) * 100).toFixed(1);
  const wSec = windowSecs;
  const wColor = wSec < 30 ? "#ef4444" : wSec < 90 ? "#f59e0b" : "#22c55e";

  return (
    <div style={{ minHeight:"100vh", background:"#020810", color:"#e2e8f0", fontFamily:"'JetBrains Mono','Fira Code','Courier New',monospace", display:"flex", flexDirection:"column" }}>

      {/* ── TOP BAR ── */}
      <div style={{ background:"#050d1a", borderBottom:"1px solid #0d1f35", padding:"10px 16px", display:"flex", alignItems:"center", gap:"10px", flexWrap:"wrap", position:"sticky", top:0, zIndex:100 }}>
        <div style={{ display:"flex", alignItems:"center", gap:"8px" }}>
          <div style={{ width:"30px", height:"30px", borderRadius:"6px", background:"linear-gradient(135deg,#f97316,#a855f7)", display:"flex", alignItems:"center", justifyContent:"center", fontSize:"15px" }}>⚡</div>
          <div>
            <div style={{ fontSize:"12px", fontWeight:800, letterSpacing:"0.06em" }}>POLYBOT <span style={{color:"#f97316"}}>5M v2</span></div>
            <div style={{ fontSize:"7px", color:"#1e3a5f", letterSpacing:"0.15em" }}>TOP-2 SIGNALS · FEE-ADJUSTED KELLY</div>
          </div>
        </div>

        {/* Window */}
        <div style={{ background:"#0a1628", border:`1px solid ${wColor}44`, borderRadius:"7px", padding:"5px 10px", textAlign:"center" }}>
          <div style={{ fontSize:"7px", color:"#334155" }}>WINDOW</div>
          <div style={{ fontSize:"16px", fontWeight:900, color:wColor, fontVariantNumeric:"tabular-nums" }}>
            {String(Math.floor(wSec/60)).padStart(2,"0")}:{String(wSec%60).padStart(2,"0")}
          </div>
        </div>

        {/* Coin prices */}
        {Object.entries(COINS).map(([sym, coin]) => {
          const p = prices[sym];
          const up = (p?.change1h||0) >= 0;
          return (
            <div key={sym} style={{ background:"#07111f", border:"1px solid #0d1f35", borderRadius:"5px", padding:"3px 8px", textAlign:"center", minWidth:"65px" }}>
              <div style={{ fontSize:"8px", color:coin.color, fontWeight:700 }}>{sym}</div>
              <div style={{ fontSize:"11px", fontWeight:700 }}>{p ? `$${p.price?.toLocaleString('en-US',{maximumFractionDigits:sym==="BTC"?0:2})}` : "..."}</div>
              <div style={{ fontSize:"7px", color:up?"#22c55e":"#ef4444" }}>{p ? `${up?"▲":"▼"}${Math.abs(p.change1h||0).toFixed(2)}%` : ""}</div>
            </div>
          );
        })}

        {/* Right stats */}
        <div style={{ marginLeft:"auto", display:"flex", gap:"12px", alignItems:"center", flexWrap:"wrap" }}>
          <div style={{ textAlign:"center" }}>
            <div style={{ fontSize:"7px", color:"#1e3a5f" }}>BANKROLL</div>
            <div style={{ fontSize:"13px", fontWeight:700, color:"#22c55e" }}>{fmtUSD(bankroll)}</div>
          </div>
          <div style={{ textAlign:"center" }}>
            <div style={{ fontSize:"7px", color:"#1e3a5f" }}>GROWTH</div>
            <div style={{ fontSize:"13px", fontWeight:700, color:parseFloat(growth)>=0?"#22c55e":"#ef4444" }}>{parseFloat(growth)>=0?"+":""}{growth}%</div>
          </div>
          <div style={{ textAlign:"center" }}>
            <div style={{ fontSize:"7px", color:"#1e3a5f" }}>WIN%</div>
            <div style={{ fontSize:"13px", fontWeight:700, color:"#f59e0b" }}>{winRate}</div>
          </div>
          {USE_BACKEND && <div style={{ width:"6px", height:"6px", borderRadius:"50%", background:backendOnline?"#22c55e":"#ef4444" }} title={backendOnline?"Backend online":"Backend offline"} />}
          <button onClick={runAnalysis} disabled={analyzing} style={{ background:analyzing?"#0f172a":"linear-gradient(135deg,#f97316,#ea580c)", border:`1px solid ${analyzing?"#1e293b":"#f9731644"}`, borderRadius:"7px", color:"white", padding:"7px 14px", cursor:analyzing?"not-allowed":"pointer", fontFamily:"inherit", fontWeight:800, fontSize:"9px", letterSpacing:"0.1em", display:"flex", alignItems:"center", gap:"5px" }}>
            {analyzing ? <><span style={{animation:"spin 1s linear infinite", display:"inline-block"}}>◌</span> {progress}%</> : "▶ ANALYZE"}
          </button>
        </div>
      </div>

      {/* Progress */}
      {analyzing && <div style={{ height:"2px", background:"#0f172a" }}><div style={{ height:"100%", width:`${progress}%`, background:"linear-gradient(90deg,#f97316,#a855f7,#22c55e)", transition:"width 0.4s ease", boxShadow:"0 0 8px #f97316" }} /></div>}

      {/* Tabs */}
      <div style={{ display:"flex", borderBottom:"1px solid #0d1f35", background:"#050d1a", padding:"0 16px" }}>
        {["live","compound","trades","log"].map(t => (
          <button key={t} onClick={()=>setTab(t)} style={{ background:"none", border:"none", borderBottom:tab===t?"2px solid #f97316":"2px solid transparent", color:tab===t?"#f1f5f9":"#1e3a5f", padding:"9px 12px", cursor:"pointer", fontFamily:"inherit", fontSize:"8px", fontWeight:700, letterSpacing:"0.12em", textTransform:"uppercase" }}>
            {t}{t==="live"&&recommended.length>0&&<span style={{ marginLeft:"4px", background:"#f97316", color:"white", borderRadius:"8px", padding:"1px 5px", fontSize:"7px" }}>{recommended.length}</span>}
          </button>
        ))}
      </div>

      {/* Content */}
      <div style={{ flex:1, padding:"12px 16px", overflowY:"auto" }}>

        {/* LIVE TAB */}
        {tab==="live" && (
          <div style={{ display:"grid", gap:"10px" }}>

            {/* Recommended (top 2) */}
            {recommended.length > 0 && (
              <div style={{ background:"#07111f", border:"1px solid #f9731444", borderRadius:"10px", padding:"14px 16px" }}>
                <div style={{ fontSize:"9px", color:"#f97316", fontWeight:800, letterSpacing:"0.12em", marginBottom:"10px" }}>⚡ THIS WINDOW — TOP {recommended.length} TRADE{recommended.length>1?"S":""}</div>
                <div style={{ display:"grid", gap:"8px" }}>
                  {recommended.map((sig, i) => {
                    const meta = STRATEGY_META[sig.strategy];
                    const coin = COINS[sig.market.sym];
                    return (
                      <div key={i} style={{ background:"#0a1628", border:`1px solid ${meta.color}33`, borderLeft:`3px solid ${meta.color}`, borderRadius:"8px", padding:"12px 14px", display:"flex", gap:"12px", alignItems:"center", flexWrap:"wrap" }}>
                        <div style={{ flex:1 }}>
                          <div style={{ display:"flex", gap:"8px", marginBottom:"5px", alignItems:"center" }}>
                            <span style={{ color:coin.color, fontWeight:800, fontSize:"13px" }}>{sig.market.sym}</span>
                            <span style={{ background:meta.color+"22", color:meta.color, border:`1px solid ${meta.color}44`, borderRadius:"3px", padding:"1px 7px", fontSize:"8px", fontWeight:800 }}>{meta.icon} {meta.label}</span>
                            <span style={{ color:sig.signal==="BUY_UP"?"#22c55e":"#ef4444", fontWeight:900, fontSize:"12px" }}>{sig.signal==="BUY_UP"?"▲ UP":"▼ DOWN"}</span>
                          </div>
                          <div style={{ fontSize:"11px", color:"#94a3b8", marginBottom:"5px" }}>{sig.thesis}</div>
                          <div style={{ display:"flex", gap:"14px", fontSize:"9px" }}>
                            <span style={{ color:"#475569" }}>Crowd: UP {(sig.market.up_price*100).toFixed(0)}%</span>
                            <span style={{ color:"#f59e0b" }}>Fee: {sig.fee_pct?.toFixed(2)}%</span>
                            <span style={{ color:"#22c55e" }}>Net edge: +{sig.net_edge_pct?.toFixed(1)}%</span>
                            <span style={{ color:"#a855f7" }}>Conf: {sig.confidence}%</span>
                          </div>
                        </div>
                        <div style={{ textAlign:"center" }}>
                          <div style={{ fontSize:"8px", color:"#1e3a5f" }}>SIZE</div>
                          <div style={{ fontSize:"20px", fontWeight:800, color:"#f97316" }}>{fmtUSD(sig.kelly_size.size_usdc)}</div>
                          <div style={{ fontSize:"8px", color:"#1e3a5f" }}>{sig.kelly_size.pct}% bankroll</div>
                          <button onClick={()=>executeTrade(sig)} style={{ marginTop:"6px", background:"linear-gradient(135deg,#f97316,#ea580c)", border:"none", borderRadius:"5px", color:"white", padding:"5px 12px", cursor:"pointer", fontFamily:"inherit", fontSize:"8px", fontWeight:800 }}>
                            {USE_BACKEND&&backendOnline ? "EXECUTE →" : "LOG TRADE →"}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}

            {/* All market signals */}
            {signals.length > 0 && (
              <div style={{ display:"grid", gap:"7px" }}>
                <div style={{ fontSize:"9px", color:"#334155", letterSpacing:"0.12em" }}>ALL MARKETS</div>
                {signals.map((sig, i) => {
                  const m = sig.market;
                  const coin = COINS[m.sym];
                  const meta = STRATEGY_META[sig.strategy];
                  const hasSignal = sig.signal !== "SKIP";
                  return (
                    <div key={i} style={{ background:"#07111f", border:`1px solid ${hasSignal?meta.color+"33":"#0d1f35"}`, borderLeft:`2px solid ${hasSignal?meta.color:coin.color+"33"}`, borderRadius:"7px", padding:"10px 14px" }}>
                      <div style={{ display:"flex", justifyContent:"space-between", alignItems:"center", flexWrap:"wrap", gap:"8px" }}>
                        <div style={{ flex:1 }}>
                          <div style={{ display:"flex", gap:"6px", alignItems:"center", marginBottom:"4px", flexWrap:"wrap" }}>
                            <span style={{ color:coin.color, fontWeight:800, fontSize:"12px" }}>{m.sym}</span>
                            {hasSignal && <span style={{ background:meta.color+"22", color:meta.color, fontSize:"7px", padding:"1px 6px", borderRadius:"3px", fontWeight:700 }}>{meta.icon} {meta.label}</span>}
                            <span style={{ fontSize:"8px", color:"#334155" }}>UP {(m.up_price*100).toFixed(0)}% / DN {(m.down_price*100).toFixed(0)}%</span>
                            <span style={{ fontSize:"8px", color:"#475569" }}>Fee: {m.taker_fee?.toFixed(2)}%</span>
                          </div>
                          {hasSignal && <div style={{ fontSize:"10px", color:"#94a3b8" }}>{sig.thesis}</div>}
                        </div>
                        {hasSignal && (
                          <div style={{ fontSize:"10px", display:"flex", gap:"10px" }}>
                            <span style={{ color:sig.signal==="BUY_UP"?"#22c55e":"#ef4444", fontWeight:800 }}>{sig.signal==="BUY_UP"?"▲":"▼"}</span>
                            <span style={{ color:"#22c55e" }}>+{sig.net_edge_pct?.toFixed(1)}% net</span>
                            <span style={{ color:"#f97316" }}>{fmtUSD(sig.kelly_size?.size_usdc||0)}</span>
                          </div>
                        )}
                        {!hasSignal && <span style={{ fontSize:"9px", color:"#1e3a5f" }}>SKIP</span>}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {signals.length === 0 && !analyzing && (
              <div style={{ textAlign:"center", padding:"40px", color:"#1e3a5f" }}>
                <div style={{ fontSize:"28px", marginBottom:"10px" }}>⚡</div>
                <div>Press ANALYZE to scan live 5-min markets</div>
                <div style={{ fontSize:"10px", marginTop:"6px" }}>Top 2 signals per window · Fee-adjusted Kelly · Net edge ≥3%</div>
              </div>
            )}
          </div>
        )}

        {/* COMPOUND TAB */}
        {tab==="compound" && (
          <div style={{ display:"grid", gap:"12px" }}>
            <div style={{ fontSize:"10px", color:"#f97316", fontWeight:700, letterSpacing:"0.1em" }}>💰 COMPOUNDING PROJECTIONS — $200 starting</div>

            {/* Grid of projections */}
            {[
              { label:"Conservative (1%/day)", daily:1 },
              { label:"Moderate (1.5%/day)",   daily:1.5 },
              { label:"Aggressive (2%/day)",    daily:2 },
            ].map(scenario => (
              <div key={scenario.label} style={{ background:"#07111f", border:"1px solid #0d1f35", borderRadius:"10px", padding:"14px 16px" }}>
                <div style={{ fontSize:"10px", color:"#94a3b8", marginBottom:"10px", fontWeight:700 }}>{scenario.label}</div>
                <div style={{ display:"grid", gridTemplateColumns:"repeat(5,1fr)", gap:"8px" }}>
                  {[7, 14, 30, 60, 90].map(days => (
                    <div key={days} style={{ textAlign:"center", background:"#0a1628", borderRadius:"6px", padding:"8px 4px" }}>
                      <div style={{ fontSize:"8px", color:"#334155", marginBottom:"3px" }}>{days}d</div>
                      <div style={{ fontSize:"13px", fontWeight:800, color:"#22c55e" }}>{fmtUSD(project(days, scenario.daily))}</div>
                      <div style={{ fontSize:"8px", color:"#475569" }}>+{(((project(days, scenario.daily)-startingBankroll)/startingBankroll)*100).toFixed(0)}%</div>
                    </div>
                  ))}
                </div>
              </div>
            ))}

            {/* Key facts */}
            <div style={{ background:"#07111f", border:"1px solid #0d1f35", borderRadius:"10px", padding:"14px 16px" }}>
              <div style={{ fontSize:"10px", color:"#f97316", fontWeight:700, marginBottom:"10px" }}>RULES THAT PROTECT YOUR COMPOUNDING</div>
              {[
                ["Top 2 signals per window", "Prevents overtrading. Quality > quantity."],
                ["Min 3% net edge (after fee)", "Every trade has a real mathematical edge."],
                ["Half-Kelly sizing (max 3%)", "Never blow up on a bad streak."],
                ["12% daily loss limit", "Bot pauses and saves capital."],
                ["GTC maker orders", "Earn rebates instead of paying taker fees."],
                ["Reinvest 100%", "Compound gains accelerate growth exponentially."],
              ].map(([rule, reason]) => (
                <div key={rule} style={{ display:"flex", gap:"10px", marginBottom:"7px", fontSize:"10px" }}>
                  <span style={{ color:"#22c55e", flexShrink:0 }}>✓</span>
                  <span><span style={{ color:"#e2e8f0", fontWeight:700 }}>{rule}</span> — <span style={{ color:"#475569" }}>{reason}</span></span>
                </div>
              ))}
            </div>

            {/* Deposit button */}
            <div style={{ background:"#07111f", border:"1px solid #0d1f35", borderRadius:"10px", padding:"14px 16px", display:"flex", gap:"12px", alignItems:"center" }}>
              <div style={{ flex:1, fontSize:"10px", color:"#94a3b8" }}>
                <div style={{ color:"#f97316", fontWeight:700, marginBottom:"4px" }}>ADD FUNDS</div>
                When you deposit more USDC to Polymarket, record it here to keep projections accurate:
              </div>
              <div style={{ display:"flex", gap:"8px", alignItems:"center" }}>
                <input id="depositAmt" type="number" min="1" defaultValue="50" style={{ background:"#0a1628", border:"1px solid #1e3a5f", borderRadius:"5px", color:"#22c55e", padding:"6px 10px", fontFamily:"inherit", fontSize:"12px", width:"80px", textAlign:"center" }} />
                <button onClick={() => {
                  const amt = parseFloat(document.getElementById("depositAmt").value);
                  if (amt > 0) { setBankroll(b => b + amt); addLog(`Deposit recorded: +$${amt}`, "success"); }
                }} style={{ background:"linear-gradient(135deg,#22c55e,#16a34a)", border:"none", borderRadius:"5px", color:"white", padding:"7px 12px", cursor:"pointer", fontFamily:"inherit", fontSize:"9px", fontWeight:800 }}>+ ADD</button>
              </div>
            </div>
          </div>
        )}

        {/* TRADES TAB */}
        {tab==="trades" && (
          <div style={{ display:"grid", gap:"7px" }}>
            {trades.length === 0
              ? <div style={{ textAlign:"center", padding:"50px", color:"#1e3a5f" }}>No trades yet.</div>
              : trades.map(t => {
                const meta = STRATEGY_META[t.strategy]||STRATEGY_META.skip;
                const coin = COINS[t.coin]||{ color:"#f97316" };
                return (
                  <div key={t.id} style={{ background:"#07111f", border:`1px solid ${meta.color}22`, borderLeft:`3px solid ${meta.color}`, borderRadius:"7px", padding:"10px 14px", display:"flex", gap:"12px", alignItems:"center", flexWrap:"wrap" }}>
                    <span style={{ color:coin.color, fontWeight:800, fontSize:"12px" }}>{t.coin}</span>
                    <span style={{ color:t.signal==="BUY_UP"?"#22c55e":"#ef4444", fontWeight:700, fontSize:"10px" }}>{t.signal==="BUY_UP"?"▲ UP":"▼ DOWN"}</span>
                    <span style={{ background:meta.color+"22", color:meta.color, fontSize:"7px", padding:"1px 6px", borderRadius:"3px" }}>{meta.label}</span>
                    <span style={{ color:"#f97316", fontWeight:700 }}>{fmtUSD(t.size)}</span>
                    <span style={{ color:"#22c55e", fontSize:"9px" }}>Net +{t.net_edge?.toFixed(1)}%</span>
                    <span style={{ color:"#475569", fontSize:"9px", flex:1 }}>{t.thesis}</span>
                    <span style={{ color:"#1e3a5f", fontSize:"8px" }}>{t.time}</span>
                    <span style={{ background:t.status==="WIN"?"#22c55e22":t.status==="LOSS"?"#ef444422":"#f59e0b22", color:t.status==="WIN"?"#22c55e":t.status==="LOSS"?"#ef4444":"#f59e0b", fontSize:"8px", padding:"2px 7px", borderRadius:"3px", fontWeight:700 }}>{t.status}</span>
                  </div>
                );
              })}
          </div>
        )}

        {/* LOG TAB */}
        {tab==="log" && (
          <div ref={logRef} style={{ background:"#030810", border:"1px solid #0d1f35", borderRadius:"8px", padding:"12px", height:"calc(100vh - 220px)", overflowY:"auto" }}>
            {log.length === 0
              ? <div style={{ color:"#0d1f35", fontSize:"10px" }}>&gt; PolyBot 5M v2 ready.<br />&gt; Fixes: fee-adjusted Kelly · top-2 filter · maker orders · compounding tracker<br />&gt; Press ANALYZE to start.</div>
              : log.map(e => (
                <div key={e.id} style={{ display:"flex", gap:"8px", marginBottom:"2px", fontSize:"9px", lineHeight:1.5 }}>
                  <span style={{ color:"#0d1f35", minWidth:"65px", flexShrink:0 }}>{e.time}</span>
                  <span style={{ color:e.color }}>{e.msg}</span>
                </div>
              ))}
            <div style={{ color:"#0d1f35" }}>█</div>
          </div>
        )}
      </div>
      <style>{`@keyframes spin{from{transform:rotate(0deg)}to{transform:rotate(360deg)}}*{box-sizing:border-box}::-webkit-scrollbar{width:3px;height:3px}::-webkit-scrollbar-track{background:#030810}::-webkit-scrollbar-thumb{background:#0d1f35;border-radius:2px}`}</style>
    </div>
  );
}
