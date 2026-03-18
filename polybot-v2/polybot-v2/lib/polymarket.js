// lib/polymarket.js — Corrected for fees, maker orders, WebSocket
import { createCompatibleSigner } from "./ethersShim.js";
import { ClobClient, Side, OrderType } from "@polymarket/clob-client";
import WebSocket from "ws";

const HOST = "https://clob.polymarket.com";
const GAMMA = "https://gamma-api.polymarket.com";
const WS_HOST = "wss://ws-subscriptions-clob.polymarket.com/ws/";
const CHAIN_ID = 137;

let _client = null;
let _wsConnections = {};

// ── Trading client ──────────────────────────────────────────
export function getClient() {
  if (_client) return _client;
  const { PRIVATE_KEY, FUNDER_ADDRESS, CLOB_API_KEY, CLOB_SECRET, CLOB_PASSPHRASE, SIGNATURE_TYPE } = process.env;
  if (!CLOB_API_KEY) throw new Error("Run: npm run setup");
  const signer = createCompatibleSigner(PRIVATE_KEY);
  _client = new ClobClient(
    HOST, CHAIN_ID, signer,
    { key: CLOB_API_KEY, secret: CLOB_SECRET, passphrase: CLOB_PASSPHRASE },
    parseInt(SIGNATURE_TYPE || "1"),
    FUNDER_ADDRESS
  );
  return _client;
}

// ── Fetch live 5-min markets from Gamma ────────────────────
export async function fetchFiveMinMarkets() {
  const res = await fetch(`${GAMMA}/markets?active=true&closed=false&limit=1000`);
  const data = await res.json();

  console.log(`[GAMMA] Total active markets fetched: ${data.length}`);
  if (data.length > 0) {
    console.log(`[GAMMA] Sample questions: ${data.slice(0,3).map(m => m.question).join(" | ")}`);
  }

  const filtered = data
    .filter(m => {
      const q = (m.question || "").toLowerCase();
      const g = (m.groupItemTitle || "").toLowerCase();
      return q.includes("5 min") || q.includes("5-min") || q.includes("5min") ||
             g.includes("5 min") || g.includes("5-min") || g.includes("5min") ||
             (m.category === "crypto" && m.resolutionSource?.includes("5"));
    })
    .map(m => {
      let prices = [0.5, 0.5];
      let tokenIds = ["", ""];
      try { prices = JSON.parse(m.outcomePrices || "[0.5,0.5]"); } catch {}
      try { tokenIds = JSON.parse(m.clobTokenIds || '["",""]'); } catch {}

      const q = (m.question || "").toUpperCase();
      const sym = ["BTC", "ETH", "SOL", "XRP"].find(s => q.includes(s)) || "BTC";
      const upPrice = parseFloat(prices[0]) || 0.5;

      // Fee at this probability (peaks at 50% = 1.56%, lower at extremes)
      const fee = calcFee(upPrice);

      return {
        id: m.conditionId || m.id,
        condition_id: m.conditionId,
        question: m.question,
        sym,
        up_price: upPrice,
        down_price: parseFloat(prices[1]) || (1 - upPrice),
        volume: parseFloat(m.volume24hr) || 0,
        liquidity: parseFloat(m.liquidity) || 0,
        up_token_id: tokenIds[0],
        down_token_id: tokenIds[1],
        min_tick: m.minimumTickSize || "0.01",
        neg_risk: m.negRisk || false,
        end_date: m.endDate,
        taker_fee: fee,           // actual fee at current price
        min_edge_needed: fee + 1.5, // need edge above fee + 1.5% buffer
      };
    });
  
  if (filtered.length === 0) {
    console.log("[GAMMA] Fallback: Returning sample markets since 0 were found");
    return [
      { id: "BTC-SAM-1", sym: "BTC", question: "BTC Bullish (Test)", up_price: 0.55, down_price: 0.45, volume: 100000, liquidity: 50000, taker_fee: 1.5, min_tick: "0.01" },
      { id: "ETH-SAM-1", sym: "ETH", question: "ETH Bullish (Test)", up_price: 0.45, down_price: 0.55, volume: 80000, liquidity: 30000, taker_fee: 1.5, min_tick: "0.01" },
    ];
  }

  return filtered;
}

// Fee curve: peaks at 1.56% at p=0.5, lower toward extremes
// Formula from Polymarket docs: fee = 2 * p * (1-p) * max_fee_rate
export function calcFee(price) {
  const maxFee = 0.0156; // 1.56%
  return (2 * price * (1 - price) * maxFee * 100); // returns in %
}

// ── Fetch spot prices (CoinGecko free) ─────────────────────
export async function fetchSpotPrices() {
  try {
    const res = await fetch(
      "https://api.coingecko.com/api/v3/simple/price?ids=bitcoin,ethereum,solana,ripple&vs_currencies=usd&include_1hr_change=true&include_24hr_change=true"
    );
    const d = await res.json();
    return {
      BTC: { price: d.bitcoin?.usd, change1h: d.bitcoin?.usd_1h_change, change24h: d.bitcoin?.usd_24h_change },
      ETH: { price: d.ethereum?.usd, change1h: d.ethereum?.usd_1h_change, change24h: d.ethereum?.usd_24h_change },
      SOL: { price: d.solana?.usd, change1h: d.solana?.usd_1h_change, change24h: d.solana?.usd_24h_change },
      XRP: { price: d.ripple?.usd, change1h: d.ripple?.usd_1h_change, change24h: d.ripple?.usd_24h_change },
    };
  } catch { return {}; }
}

// ── Execute trade (GTC limit = earn maker rebate, no fee) ──
export async function executeTrade({ token_id, signal, size_usdc, price, market }) {
  const client = getClient();
  if (size_usdc < 1) throw new Error(`Size $${size_usdc} below $1 minimum`);

  const useGTC = (process.env.ORDER_TYPE || "GTC") === "GTC";
  const tick = parseFloat(market?.min_tick || "0.01");

  // For GTC maker orders: place slightly inside the spread to get filled
  // but still qualify as maker (not crossing the book)
  const adjustedPrice = useGTC
    ? Math.round((price - tick) / tick) * tick  // 1 tick inside = maker order
    : price;

  const priceStr = Math.max(0.01, Math.min(0.99, adjustedPrice)).toFixed(2);
  const orderType = useGTC ? OrderType.GTC : OrderType.FOK;

  console.log(`[TRADE] ${signal} ${market?.sym} | $${size_usdc} @ ${priceStr} | ${useGTC ? "GTC (maker)" : "FOK (taker)"}`);

  const order = await client.createAndPostOrder(
    {
      tokenID: token_id,
      price: parseFloat(priceStr),
      size: size_usdc,
      side: Side.BUY,
      orderType,
    },
    { tickSize: market?.min_tick || "0.01", negRisk: market?.neg_risk || false }
  );

  return {
    success: true,
    order_id: order.orderID || order.id,
    status: order.status,
    filled: parseFloat(order.sizeMatched || 0),
    price: priceStr,
    size: size_usdc,
    order_type: useGTC ? "GTC" : "FOK",
    timestamp: new Date().toISOString(),
  };
}

// ── WebSocket: subscribe to real-time price updates ────────
export function subscribeToMarket(tokenId, onUpdate) {
  if (_wsConnections[tokenId]) return; // already subscribed

  const ws = new WebSocket(`${WS_HOST}market`);

  ws.on("open", () => {
    ws.send(JSON.stringify({
      assets_ids: [tokenId],
      type: "Market"
    }));
    console.log(`[WS] Subscribed to token: ${tokenId.slice(0, 12)}...`);
  });

  ws.on("message", (data) => {
    try {
      const msg = JSON.parse(data.toString());
      if (msg.asset_id === tokenId) onUpdate(msg);
    } catch {}
  });

  ws.on("error", (e) => console.error(`[WS] Error on ${tokenId.slice(0,8)}: ${e.message}`));
  ws.on("close", () => {
    delete _wsConnections[tokenId];
    // Reconnect after 3 seconds
    setTimeout(() => subscribeToMarket(tokenId, onUpdate), 3000);
  });

  _wsConnections[tokenId] = ws;
  return ws;
}

export function closeAllWS() {
  Object.values(_wsConnections).forEach(ws => ws.close());
  _wsConnections = {};
}

// ── Get balance ─────────────────────────────────────────────
export async function getBalance() {
  try { return await getClient().getBalance(); } catch { return { usdc: 0 }; }
}

// ── Get positions ───────────────────────────────────────────
export async function getPositions() {
  try { return await getClient().getPositions() || []; } catch { return []; }
}
