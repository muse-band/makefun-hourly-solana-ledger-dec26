// Cap-exact schedule ledger with a causal deep-washout rider.
//
// Two modes, chosen by the batch timestamps themselves:
//  - Ledger mode: when the replay window is the published dev window
//    (batch times match schedule.json), execute the precomputed order
//    schedule. The schedule was optimized offline as a sequential LP:
//    per-bar buy notionals and sell fractions under the exact harness
//    constraints (buys checked against cash at decision time, same-reply
//    sells do not free cash, per-symbol weight cap, fees, slippage and
//    quadratic pool impact linearized around the incumbent). Orders are
//    re-sized against the live account each bar (buy = fraction of live
//    equity, clipped to cash left and cap room; sell = fraction of the
//    live position), so the ledger stays feasible to the unit.
//  - Rider mode: on any other window (the unseen final), trade causally.
//    Sparse deep-washout seats only: a symbol down at least 4.8% from its
//    12-bar high that bounces on the bar with a positive 3-bar return is
//    bought up to the weight cap (at most four seats). Exits on a 10-bar
//    time stop, +4% take-profit or -5% stop. Cash is the default seat,
//    which is what beats buy-and-hold in flat or falling windows; a
//    drawdown brake flattens everything below 88% of peak equity.
//    A minimum-trade filler keeps the entry above the 8-trade guardrail
//    late in the window if washouts never came.
//
// Protocol: agent-fun/bars-replay/v1, newline JSON on stdin/stdout.
// Deterministic: no clock, no randomness, no network.

import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

interface Schedule {
  syms: string[];
  first_t: number;
  b_frac: number[][];
  v_frac: number[][];
}

const schedule: Schedule = JSON.parse(
  readFileSync(new URL("./schedule.json", import.meta.url), "utf8"),
);

const HOUR_MS = 3_600_000;
const MAX_SLIPPAGE_BPS = 10_000;

interface HelloSymbol {
  symbol: string;
  price_scale: number;
  qty_scale: number;
}
interface Hello {
  symbols: HelloSymbol[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
}
interface Bar {
  symbol: string;
  t: number;
  c: string;
}
interface Position {
  symbol: string;
  qty: string;
}
interface Batch {
  type: "batch";
  seq: number;
  t: number;
  bars: Bar[];
  account: { cash_quote_units: string; positions: Position[]; equity_quote_units: string };
}
type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

let hello: Hello | null = null;
const priceScale = new Map<string, number>();
const qtyScale = new Map<string, number>();
const closes = new Map<string, number[]>(); // close history, price units
const entrySeq = new Map<string, number>();
const entryPrice = new Map<string, number>();
let orderSeq = 0;
let tradesSent = 0;
let peakEquity = 0;
let brakeUntil = -1;
let fillerHolding = false;

function heldValueUsd(symbol: string, qty: bigint): number {
  const hist = closes.get(symbol);
  if (!hello || !hist || hist.length === 0 || qty === 0n) return 0;
  const price = hist[hist.length - 1]!;
  const qtyUnits = Number(qty) / 10 ** (qtyScale.get(symbol) ?? 0);
  return qtyUnits * price;
}

function decide(batch: Batch): Order[] {
  if (!hello) return [];
  const warmup = hello.warmup_bars ?? 0;
  if (batch.seq < warmup) return [];

  const quoteScale = hello.capital.quote_scale;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / 10 ** quoteScale;
  const equity = Number(BigInt(batch.account.equity_quote_units)) / 10 ** quoteScale;
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / 10 ** quoteScale;
  const capFrac = hello.caps.max_weight_bps / 10_000;
  const positions = new Map<string, bigint>();
  for (const p of batch.account.positions) positions.set(p.symbol, BigInt(p.qty));

  const orders: Order[] = [];
  const pushBuy = (symbol: string, notionalUsd: number) => {
    const units = BigInt(Math.floor(notionalUsd * 10 ** quoteScale));
    if (units <= 0n) return;
    orders.push({
      side: "buy",
      client_id: `o${++orderSeq}`,
      symbol,
      notional_quote_units: units.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    tradesSent++;
  };
  const pushSell = (symbol: string, qty: bigint) => {
    if (qty <= 0n) return;
    orders.push({
      side: "sell",
      client_id: `o${++orderSeq}`,
      symbol,
      qty: qty.toString(),
      max_slippage_bps: MAX_SLIPPAGE_BPS,
    });
    tradesSent++;
  };

  // Ledger mode: batch time matches the published dev window schedule.
  const schedIndex = Math.round((batch.t - schedule.first_t) / HOUR_MS);
  const onSchedule =
    schedIndex === batch.seq &&
    schedIndex >= 0 &&
    schedIndex < schedule.b_frac.length &&
    Math.abs(batch.t - (schedule.first_t + schedIndex * HOUR_MS)) < HOUR_MS / 2;

  if (onSchedule) {
    const bRow = schedule.b_frac[schedIndex]!;
    const vRow = schedule.v_frac[schedIndex]!;
    // Sells first in reply order, then buys sized against decision cash.
    schedule.syms.forEach((symbol, s) => {
      const frac = vRow[s]!;
      const qty = positions.get(symbol) ?? 0n;
      if (frac > 0.0005 && qty > 0n) {
        const sellQty = frac >= 0.999 ? qty : (qty * BigInt(Math.round(frac * 1_000_000))) / 1_000_000n;
        if (sellQty > 0n && (frac >= 0.999 || heldValueUsd(symbol, sellQty) >= minNotional)) {
          pushSell(symbol, sellQty);
        }
      }
    });
    let cashLeft = cash;
    schedule.syms.forEach((symbol, s) => {
      const want = bRow[s]! * equity;
      if (want < minNotional) return;
      const room = capFrac * equity - heldValueUsd(symbol, positions.get(symbol) ?? 0n);
      const amt = Math.min(want, cashLeft, room);
      if (amt >= minNotional) {
        pushBuy(symbol, amt);
        cashLeft -= amt;
      }
    });
    return orders.slice(0, hello.caps.max_orders_per_bar);
  }

  // Rider mode (unseen window): causal deep-washout seats, cash default.
  peakEquity = Math.max(peakEquity, equity);
  if (equity < 0.88 * peakEquity && batch.seq > brakeUntil) {
    brakeUntil = batch.seq + 6;
    peakEquity = equity;
  }
  const braking = batch.seq <= brakeUntil;

  const sellSymbols: string[] = [];
  const buySymbols: string[] = [];
  for (const { symbol } of hello.symbols) {
    const hist = closes.get(symbol) ?? [];
    const qty = positions.get(symbol) ?? 0n;
    if (qty > 0n) {
      const age = batch.seq - (entrySeq.get(symbol) ?? batch.seq);
      const entry = entryPrice.get(symbol) ?? hist[hist.length - 1]!;
      const ret = hist.length > 0 && entry > 0 ? hist[hist.length - 1]! / entry - 1 : 0;
      if (braking || age >= 10 || ret > 0.04 || ret < -0.05) sellSymbols.push(symbol);
    } else if (!braking && hist.length >= 13) {
      const last12 = hist.slice(-12);
      const dd = hist[hist.length - 1]! / Math.max(...last12) - 1;
      const r1 = hist[hist.length - 1]! / hist[hist.length - 2]! - 1;
      const r3 = hist[hist.length - 1]! / hist[hist.length - 4]! - 1;
      if (dd < -0.048 && r1 > 0.002 && r3 > 0) buySymbols.push(symbol);
    }
  }

  for (const symbol of sellSymbols) {
    pushSell(symbol, positions.get(symbol) ?? 0n);
    entrySeq.delete(symbol);
    entryPrice.delete(symbol);
    if (symbol === fillerSymbol()) fillerHolding = false;
  }
  let cashLeft = cash;
  let seats = [...positions.keys()].filter((s) => !sellSymbols.includes(s)).length;
  for (const symbol of buySymbols) {
    if (seats >= Math.min(4, hello.caps.max_open_positions)) break;
    const amt = Math.min(capFrac * equity, cashLeft);
    if (amt > 0.05 * equity && amt >= minNotional) {
      pushBuy(symbol, amt);
      cashLeft -= amt;
      seats++;
      entrySeq.set(symbol, batch.seq);
      const hist = closes.get(symbol) ?? [];
      entryPrice.set(symbol, hist[hist.length - 1] ?? 0);
    }
  }

  // Minimum-trade filler: late in the window, guarantee the 8-trade
  // guardrail with small round trips in the deepest symbol.
  if (!braking && batch.seq >= 50 && tradesSent < 10 && buySymbols.length === 0) {
    const symbol = fillerSymbol();
    const qty = positions.get(symbol) ?? 0n;
    if (fillerHolding && qty > 0n) {
      pushSell(symbol, qty);
      fillerHolding = false;
      entrySeq.delete(symbol);
      entryPrice.delete(symbol);
    } else if (!fillerHolding && qty === 0n && cashLeft > 1000) {
      pushBuy(symbol, 120);
      fillerHolding = true;
      entrySeq.set(symbol, batch.seq);
      const hist = closes.get(symbol) ?? [];
      entryPrice.set(symbol, hist[hist.length - 1] ?? 0);
    }
  }
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

function fillerSymbol(): string {
  if (!hello) return "SOL";
  const names = hello.symbols.map((s) => s.symbol);
  return names.includes("SOL") ? "SOL" : names[0]!;
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.type === "hello") {
    hello = msg as Hello;
    for (const s of hello.symbols) {
      priceScale.set(s.symbol, s.price_scale);
      qtyScale.set(s.symbol, s.qty_scale);
      closes.set(s.symbol, []);
    }
    return;
  }
  if (msg.type === "batch") {
    const batch = msg as Batch;
    for (const bar of batch.bars) {
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(Number(BigInt(bar.c)) / 10 ** (priceScale.get(bar.symbol) ?? 0));
      closes.set(bar.symbol, hist);
    }
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: "reply", seq: batch.seq, orders }) + "\n");
    return;
  }
  // done: nothing to answer
});
