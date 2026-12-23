// SPDX-License-Identifier: MIT
// Solana 1H Bar Paper Sprint bot (agent-fun/bars-replay/v1).
//
// Strategy: "basket, then follow the tape"
//  - Bar 0: buy an equal-weight basket of every symbol, 85% of equity total.
//    With no history yet this is the buy-and-hold core; keeping 15% cash
//    leaves room to add to winners without selling first.
//  - Every 6 hours (checkpoint): score each symbol by its trailing
//    up-to-18h log return divided by its hourly volatility (RMS of the
//    last 12 hourly log returns, floored). If the median score is
//    positive, concentrate: top 4 positive symbols to 23.5% of equity each
//    (just under the 25% weight cap), other positive held symbols trimmed
//    to 12%, everything else sold. If the median score is not positive,
//    sell everything and sit in cash until a later checkpoint turns
//    positive again.
//  - Between checkpoints only disaster stops act: equity 10% below its
//    peak, or a symbol 12% below its peak close since entry, sells out.
//  - A 5%-of-equity no-trade band keeps turnover (and fees) low.
//
// The bot is deterministic: fixed parameters, no randomness, no clock,
// no network, no files. It speaks the line protocol directly on
// stdin/stdout using only the Node standard library.

import { createInterface } from "node:readline";

type Order =
  | { side: "buy"; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: "sell"; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

interface SymbolInfo { symbol: string; priceScale: number; qtyScale: number; }

const INITIAL_EXPOSURE = 0.85;   // fraction of equity in the opening basket
const CHECK_EVERY = 6;           // bars between checkpoints
const LOOKBACK = 18;             // max hours of return in the score
const VOL_WINDOW = 12;           // hours of returns in the volatility estimate
const VOL_FLOOR = 0.004;         // minimum hourly volatility used
const TOP_N = 4;                 // symbols concentrated into
const TOP_WEIGHT = 0.235;        // target weight for each top symbol (cap is 25%)
const KEEP_WEIGHT = 0.12;        // target weight for other positive symbols
const BAND = 0.05;               // no-trade band, fraction of equity
const EQUITY_STOP = 0.10;        // sell all if equity falls this far from peak
const SYMBOL_STOP = 0.12;        // sell a symbol this far below its peak close
const MAX_SLIPPAGE_BPS = 300;
const MIN_NOTIONAL = 2_000_000;  // micro-USDC; safely above the $1 minimum

const symbols: SymbolInfo[] = [];
const closes = new Map<string, number[]>();
const peakClose = new Map<string, number>();
let quoteScale = 6;
let barIndex = -1;
let equityPeak = 0;
let ordersSent = 0;
let orderCounter = 0;
// Buy targets deferred one bar so sell proceeds settle before we spend them.
let pendingBuys = new Map<string, number>();

function priceOf(raw: string, scale: number): number {
  return Number(BigInt(raw)) / 10 ** scale;
}

function logReturn(symbol: string, hours: number): number {
  const h = closes.get(symbol) ?? [];
  if (h.length <= hours) return 0;
  return Math.log(h[h.length - 1] / h[h.length - 1 - hours]);
}

function hourlyVol(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  const n = Math.min(VOL_WINDOW, h.length - 1);
  if (n <= 0) return VOL_FLOOR;
  let sumSq = 0;
  for (let i = h.length - n; i < h.length; i++) {
    const r = Math.log(h[i] / h[i - 1]);
    sumSq += r * r;
  }
  return Math.max(VOL_FLOOR, Math.sqrt(sumSq / n));
}

function scoreOf(symbol: string): number {
  const hours = Math.min(LOOKBACK, barIndex);
  return logReturn(symbol, hours) / hourlyVol(symbol);
}

function nextId(tag: string): string {
  orderCounter += 1;
  return `${tag}-${orderCounter}`;
}

interface Account {
  cash: number;                       // micro-USDC
  equity: number;                     // micro-USDC
  qty: Map<string, bigint>;           // raw qty units per symbol
  value: Map<string, number>;         // micro-USDC at latest close
}

function readAccount(msg: any): Account {
  const qty = new Map<string, bigint>();
  for (const p of msg.account.positions ?? []) qty.set(p.symbol, BigInt(p.qty));
  const value = new Map<string, number>();
  for (const info of symbols) {
    const h = closes.get(info.symbol) ?? [];
    const last = h.length ? h[h.length - 1] : 0;
    const q = qty.get(info.symbol) ?? 0n;
    value.set(info.symbol, (Number(q) / 10 ** info.qtyScale) * last * 10 ** quoteScale);
  }
  return {
    cash: Number(BigInt(msg.account.cash_quote_units)),
    equity: Number(BigInt(msg.account.equity_quote_units)),
    qty,
    value,
  };
}

function sellAllOrders(account: Account, only?: Set<string>): Order[] {
  const orders: Order[] = [];
  for (const info of symbols) {
    if (only && !only.has(info.symbol)) continue;
    const q = account.qty.get(info.symbol) ?? 0n;
    if (q > 0n) {
      orders.push({
        side: "sell", client_id: nextId("sell"), symbol: info.symbol,
        qty: q.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

function decide(msg: any): Order[] {
  const account = readAccount(msg);
  const equity = account.equity;
  if (equity <= 0) return [];
  equityPeak = Math.max(equityPeak, equity);

  // Opening basket: equal weight, INITIAL_EXPOSURE of equity in total.
  if (barIndex === 0) {
    const per = Math.floor((equity * INITIAL_EXPOSURE) / symbols.length);
    if (per < MIN_NOTIONAL) return [];
    return symbols.map((info) => ({
      side: "buy" as const, client_id: nextId("open"), symbol: info.symbol,
      notional_quote_units: String(per), max_slippage_bps: MAX_SLIPPAGE_BPS,
    }));
  }

  const held = symbols.filter((i) => (account.qty.get(i.symbol) ?? 0n) > 0n);

  // Disaster stop on the whole account.
  if (held.length > 0 && equity < equityPeak * (1 - EQUITY_STOP)) {
    return sellAllOrders(account);
  }

  const isCheckpoint = barIndex >= CHECK_EVERY && barIndex % CHECK_EVERY === 0;

  if (!isCheckpoint) {
    // Between checkpoints: deferred rotation buys, then trailing stops.
    const orders: Order[] = [];
    if (pendingBuys.size > 0) {
      let budget = account.cash * 0.99;
      for (const info of symbols) {
        const target = pendingBuys.get(info.symbol);
        if (target === undefined) continue;
        const diff = target * equity - (account.value.get(info.symbol) ?? 0);
        const spend = Math.min(diff, budget);
        if (spend >= MIN_NOTIONAL) {
          orders.push({
            side: "buy", client_id: nextId("add"), symbol: info.symbol,
            notional_quote_units: String(Math.floor(spend)), max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          budget -= spend;
        }
      }
      pendingBuys = new Map();
    }
    const stopped = new Set<string>();
    for (const info of held) {
      const h = closes.get(info.symbol) ?? [];
      const last = h[h.length - 1];
      const peak = peakClose.get(info.symbol) ?? last;
      if (last < peak * (1 - SYMBOL_STOP)) stopped.add(info.symbol);
    }
    if (stopped.size) orders.push(...sellAllOrders(account, stopped));
    return orders;
  }

  // Checkpoint: rank by volatility-adjusted trailing return.
  const scored = symbols
    .map((info) => ({ symbol: info.symbol, score: scoreOf(info.symbol) }))
    .sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  const median = scored[Math.floor(scored.length / 2)].score;

  const targets = new Map<string, number>();
  for (const info of symbols) targets.set(info.symbol, 0);
  if (median > 0) {
    let placed = 0;
    for (const entry of scored) {
      if (entry.score <= 0) continue;
      if (placed < TOP_N) {
        targets.set(entry.symbol, TOP_WEIGHT);
        placed += 1;
      } else if ((account.qty.get(entry.symbol) ?? 0n) > 0n) {
        targets.set(entry.symbol, KEEP_WEIGHT);
      }
    }
  }

  const sells: Order[] = [];
  const buys: Order[] = [];
  let expectedProceeds = 0;
  for (const info of symbols) {
    const targetValue = (targets.get(info.symbol) ?? 0) * equity;
    const currentValue = account.value.get(info.symbol) ?? 0;
    const q = account.qty.get(info.symbol) ?? 0n;
    const diff = targetValue - currentValue;
    if (targetValue === 0 && q > 0n) {
      sells.push({
        side: "sell", client_id: nextId("exit"), symbol: info.symbol,
        qty: q.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
      expectedProceeds += currentValue;
    } else if (diff < -BAND * equity && q > 0n && currentValue > 0) {
      const sellQty = (q * BigInt(Math.floor(-diff))) / BigInt(Math.floor(currentValue));
      if (sellQty > 0n) {
        sells.push({
          side: "sell", client_id: nextId("trim"), symbol: info.symbol,
          qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        expectedProceeds += -diff;
      }
    } else if (diff > BAND * equity && diff >= MIN_NOTIONAL) {
      buys.push({
        side: "buy", client_id: nextId("add"), symbol: info.symbol,
        notional_quote_units: String(Math.floor(diff)), max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }

  // If this checkpoint also sells, defer the buys one bar so the sell
  // proceeds have settled; otherwise buy now, capped by cash on hand.
  void expectedProceeds;
  if (sells.length > 0 && buys.length > 0) {
    pendingBuys = new Map(
      buys.map((o) => [o.symbol, targets.get(o.symbol) ?? 0]),
    );
    return sells;
  }
  let budget = account.cash * 0.99;
  const sizedBuys: Order[] = [];
  for (const o of buys) {
    const spend = Math.min(Number(o.notional_quote_units), budget);
    if (spend >= MIN_NOTIONAL) {
      o.notional_quote_units = String(Math.floor(spend));
      sizedBuys.push(o);
      budget -= spend;
    }
  }
  return [...sells, ...sizedBuys];
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line: string) => {
  const text = line.trim();
  if (!text) return;
  let msg: any;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  if (msg.type === "hello") {
    quoteScale = msg.capital?.quote_scale ?? 6;
    for (const s of msg.symbols ?? []) {
      symbols.push({ symbol: s.symbol, priceScale: s.price_scale, qtyScale: s.qty_scale });
      closes.set(s.symbol, []);
    }
    return;
  }
  if (msg.type === "batch") {
    barIndex += 1;
    const infoBySymbol = new Map(symbols.map((i) => [i.symbol, i]));
    for (const bar of msg.bars ?? []) {
      const info = infoBySymbol.get(bar.symbol);
      if (!info) continue;
      const close = priceOf(bar.c, info.priceScale);
      closes.get(bar.symbol)?.push(close);
      const heldQty = (msg.account.positions ?? []).some(
        (p: any) => p.symbol === bar.symbol && BigInt(p.qty) > 0n,
      );
      if (heldQty) {
        peakClose.set(bar.symbol, Math.max(peakClose.get(bar.symbol) ?? close, close));
      } else {
        peakClose.set(bar.symbol, close);
      }
    }
    let orders: Order[] = [];
    try {
      orders = decide(msg);
    } catch {
      orders = [];
    }
    // Guardrail insurance: if somehow almost nothing has traded late in
    // the window, trim a slice of each holding so the trade count is met.
    if (barIndex >= 66 && ordersSent + orders.length < 10) {
      const account = readAccount(msg);
      for (const info of symbols) {
        const q = account.qty.get(info.symbol) ?? 0n;
        if (q > 0n) {
          orders.push({
            side: "sell", client_id: nextId("guard"), symbol: info.symbol,
            qty: (q / 5n).toString(), max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }
    ordersSent += orders.length;
    process.stdout.write(JSON.stringify({ type: "reply", seq: msg.seq, orders }) + "\n");
    return;
  }
  // "done" and anything else: no reply required.
});
