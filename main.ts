// BTC Ledger bot: regime-adaptive dip-buy + breakout, laggard selection, trailing stops.
//
// Objective: score = final BTC x (1 - worst peak-to-trough drawdown), so every rule below trades
// a little upside for a shallower equity path (rare trades, regime-width trailing stops).
//
// Strategy (see STRATEGY.md): one position at a time across ETH/SOL/RAY (BTC-quoted 15m candles).
// Entry: a z-score dip below the 32-candle mean, or a 32-candle breakout above the slow EMA, gated by
// relative weakness (the asset's 96-candle return must be the lowest of the three: buy the laggard's dip,
// not the leader's). Size 60% of holdings, plus a 40% add once the position confirms (+1% or a new
// 32-candle high). Exit: trailing stop from the peak close since entry, width by regime (up 5%, chop 4%,
// down 2.2%); in a downtrend, deep dips only (z >= 2.5), 30% size, at most 3 tries, exit at the mean.
// Two losing exits in a row trigger a 32-step cooldown and a deeper entry requirement. No entries after
// step 276 of 288. Deterministic: no randomness, no clock, no I/O beyond stdin/stdout.
//
// Ledger: the bot mirrors the replay's accounting exactly (BigInt pBTC): orders fill at the next
// candle's open when that candle is exactly one step later, else they are rejected; fees 0.3%.
// At every buy decision its books match the replay's (it never buys while an order is unresolved),
// so its spend computation floor(E * pct / 100) is the replay's.

const STEP_MS = 900_000;
const PBTC = 1_000_000_000_000n;
const QTY = 1_000_000_000_000n;

// Parameters (fixed; tuned on the practice window with regime-stress checks, see STRATEGY.md).
const N_MEAN = 32;
const Z_ENTRY = 1.4;
const Z_DOWN = 2.5;
const TS_UP = 0.05;
const TS_CHOP = 0.04;
const TS_DOWN = 0.022;
const SIZE = 60;
const SIZE_DOWN = 30;
const BRK_SIZE = 60;
const ADD_TRIG = 0.01;
const ADD_PCT = 40;
const WARMUP = 12;
const LAST_ENTRY = 276;
const COOLDOWN = 10;
const MAX_DOWN_TRADES = 3;
const SLOW = 96;
const RS_N = 96;
const SLOPE_MIN = 0.002; // regime slope threshold (32-step EMA96 change)
const LOSS_COOLDOWN = 32; // steps after two straight losing exits
const Z_BREAKER = 2.0; // dip requirement while the loss breaker is on
const BRK_TOL = 0.999; // breakout counts at 99.9% of the 32-candle high
const ASSETS = ["ETH", "SOL", "RAY"];

const HOLD = '{"action":"hold"}';

interface Pos {
  px: number;
  peak: number;
  added: boolean;
}

let btc = PBTC;
const qty = new Map<string, bigint>();
const latest = new Map<string, bigint>();
const closes = new Map<string, number[]>();
const ema = new Map<string, number>();
const emaHist = new Map<string, number[]>();
const pend = new Map<string, { side: "buy" | "sell"; t: number; amount: bigint }>();
const pos = new Map<string, Pos>();
const cool = new Map<string, number>();
let consecLosses = 0;
let downTrades = 0;
let firstT: number | null = null;

const value = (q: bigint, p: bigint): bigint => (q * p) / QTY;
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;

function equity(): bigint {
  let e = btc;
  for (const [a, q] of qty) if (q > 0n) e += value(q, latest.get(a)!);
  return e;
}

function zscore(a: string): number {
  const cs = closes.get(a)!;
  const w = cs.slice(-N_MEAN);
  const m = w.reduce((s, x) => s + x, 0) / w.length;
  if (w.length <= 1) return 0;
  const sd = Math.sqrt(w.reduce((s, x) => s + (x - m) * (x - m), 0) / w.length);
  return sd > 0 ? (m - w[w.length - 1]!) / sd : 0;
}

function rmax32(a: string): number {
  return Math.max(...closes.get(a)!.slice(-N_MEAN));
}

function tret(a: string, n: number): number {
  const cs = closes.get(a);
  if (cs === undefined || cs.length <= n) return 0;
  return cs[cs.length - 1]! / cs[cs.length - 1 - n]! - 1;
}

function mode(a: string, k: number): "up" | "chop" | "down" {
  if (k < N_MEAN) return "chop";
  const eh = emaHist.get(a)!;
  if (eh.length <= N_MEAN) return "chop";
  const slope = eh[eh.length - 1]! / eh[eh.length - 1 - N_MEAN]! - 1;
  const c = closes.get(a)!.at(-1)!;
  if (slope > SLOPE_MIN && c > eh[eh.length - 1]!) return "up";
  if (slope < -SLOPE_MIN && c < eh[eh.length - 1]!) return "down";
  return "chop";
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== "object") return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== "string" || !Number.isSafeInteger(t) || typeof open !== "string" || typeof close !== "string" || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const a = asset;
  const tt = t as number;
  const o = BigInt(open);
  const cl = BigInt(close);
  if (firstT === null) firstT = tt;
  const k = Math.round((tt - firstT) / STEP_MS);

  // Resolve this asset's pending order: it filled at this candle's open iff this is the next step.
  const p = pend.get(a);
  if (p !== undefined) {
    pend.delete(a);
    if (tt === p.t + STEP_MS) {
      if (p.side === "buy") {
        const q = (afterFee(p.amount) * QTY) / o;
        if (q > 0n) {
          btc -= p.amount;
          qty.set(a, (qty.get(a) ?? 0n) + q);
        }
      } else {
        btc += afterFee(value(p.amount, o));
        qty.set(a, (qty.get(a) ?? 0n) - p.amount);
      }
    }
  }

  // Record the candle.
  const cf = Number(cl) / 1e12;
  if (!closes.has(a)) closes.set(a, []);
  closes.get(a)!.push(cf);
  latest.set(a, cl);
  const alpha = 2 / (SLOW + 1);
  const prevEma = ema.get(a);
  const newEma = prevEma === undefined ? cf : alpha * cf + (1 - alpha) * prevEma;
  ema.set(a, newEma);
  if (!emaHist.has(a)) emaHist.set(a, []);
  emaHist.get(a)!.push(newEma);

  const m = mode(a, k);
  const holding = (qty.get(a) ?? 0n) > 0n;
  if (holding && !pos.has(a)) pos.set(a, { px: cf, peak: cf, added: false });
  if (!holding) pos.delete(a);

  if (holding) {
    const pr = pos.get(a)!;
    if (cf > pr.peak) pr.peak = cf;
    const ts = m === "up" ? TS_UP : m === "down" ? TS_DOWN : TS_CHOP;
    if (cf <= pr.peak * (1 - ts)) {
      consecLosses = cf < pr.px ? consecLosses + 1 : 0;
      cool.set(a, k + (consecLosses >= 2 ? LOSS_COOLDOWN : COOLDOWN));
      pend.set(a, { side: "sell", t: tt, amount: qty.get(a)! });
      return '{"action":"sell","pct":100}';
    }
    if (m === "down" && zscore(a) <= 0 && cf > pr.px) {
      consecLosses = 0;
      cool.set(a, k + COOLDOWN);
      pend.set(a, { side: "sell", t: tt, amount: qty.get(a)! });
      return '{"action":"sell","pct":100}';
    }
    if (!pr.added && m !== "down") {
      if (cf >= pr.px * (1 + ADD_TRIG) || cf >= rmax32(a)) {
        pr.added = true;
        const want = (equity() * BigInt(ADD_PCT)) / 100n;
        if (want <= btc && want > 0n) {
          pend.set(a, { side: "buy", t: tt, amount: want });
          return `{"action":"buy","pct":${ADD_PCT}}`;
        }
        return HOLD;
      }
    }
    return HOLD;
  }

  // Entry.
  if (k < WARMUP || k > LAST_ENTRY) return HOLD;
  if (k < (cool.get(a) ?? -1)) return HOLD;
  let npos = 0;
  for (const x of ASSETS) {
    if ((qty.get(x) ?? 0n) > 0n || pend.get(x)?.side === "buy") npos++;
  }
  if (npos >= 1) return HOLD;

  if (m === "down") {
    if (downTrades >= MAX_DOWN_TRADES) return HOLD;
    if (zscore(a) >= Z_DOWN) {
      downTrades++;
      const want = (equity() * BigInt(SIZE_DOWN)) / 100n;
      pend.set(a, { side: "buy", t: tt, amount: want });
      return `{"action":"buy","pct":${SIZE_DOWN}}`;
    }
    return HOLD;
  }

  const zreq = consecLosses < 2 ? Z_ENTRY : Math.max(Z_ENTRY, Z_BREAKER);
  const dipOk = zscore(a) >= zreq;
  const brkOk = cf >= rmax32(a) * BRK_TOL && cf > newEma;
  if (!dipOk && !brkOk) return HOLD;
  // Laggard gate: this asset's 96-candle return must be the lowest of the three.
  const mine = tret(a, RS_N);
  for (const b of ASSETS) {
    if (b !== a && mine > tret(b, RS_N)) return HOLD;
  }
  const pct = dipOk ? SIZE : BRK_SIZE;
  const want = (equity() * BigInt(pct)) / 100n;
  pend.set(a, { side: "buy", t: tt, amount: want });
  return `{"action":"buy","pct":${pct}}`;
}

async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString("utf8");
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString("utf8");
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${decide(line)}\n`)) await new Promise<void>((resolve) => process.stdout.once("drain", resolve));
}
