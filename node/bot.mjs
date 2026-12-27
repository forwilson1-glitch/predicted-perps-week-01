// Northstar Perps Carry — live crypto perpetuals bot for predicted-perps-week-01.
//
// One invocation = one trading step. A cron/runner script outside this
// repository calls it roughly twice a day during the seven-day race window.
// Each step places at most one tagged market order per symbol, walking the
// BTC/ETH perpetual long sleeve toward that phase's target fractions of
// equity. The phase plan, the order counter and the starting equity live in
// a state file outside the repository, so the submitted code never changes
// after the commit the orders are tagged with.
//
// Why so small: the race is scored by MPPM at gamma = 10, which punishes
// variance far harder than it rewards return, and only a score above the
// zero-excess-return cash par takes a paid place. So the sleeve tops out
// near 14% of equity (effective leverage far below 1x, liquidation
// effectively impossible), builds in slices, and trims into the close to
// cut final-day variance. Funding on a small long sleeve is a second-order
// cost next to the variance penalty.
//
// Risk controls (hard caps, enforced in code below, not just in the plan):
//   - Total exposure cap 15% of equity: even if the phase plan or a stale
//     state file asked for more, the sleeve can never grow past 15%. At
//     gamma = 10 the marginal variance cost of a bigger sleeve outweighs
//     its expected return long before leverage becomes interesting, and a
//     15% notional cap keeps a violent BTC/ETH move a bad day rather than
//     a ruin split (liquidation scores the -100 floor).
//   - Single-order cap 6% of equity (the race allows 25%): one step can
//     only move a symbol partway to its target, so a fat-fingered plan, a
//     bad reference price or a sudden equity misread cannot put a quarter
//     of the account on in one fill. It also forces the build to spread
//     across steps, which is what gets the fill count past the minimum
//     without concentrating entry timing in a single print.
//   - Drawdown guard: if equity falls below 97% of the starting equity,
//     every phase target is halved. Under MPPM a drawdown day is punished
//     superlinearly, so after a loss the right response is to cut variance
//     and protect the remaining score, not to size up to win it back; the
//     guard makes that de-risking automatic instead of discretionary.
//
// Orders: POST /v1/orders, asset_class "crypto", symbols
// BTC-PERP.HYPERLIQUID / ETH-PERP.HYPERLIQUID, type "market",
// time_in_force "gtc", client_order_id "mf1.<commit8>.<n>" with a monotonic
// counter persisted in the state file. Buys are sized by notional; sells by
// quantity (reference prices from Hyperliquid's public allMids, falling
// back to position mark prices).
//
// Environment (never commit keys):
//   CT_API_KEY    API key for the bound predicted.gg agent (required)
//   RACE_COMMIT8  first 8 hex chars of the submitted commit SHA (required)
//   STATE_FILE    path of the JSON state file (required)
//   PLAN          optional "btcFrac,ethFrac;btcFrac,ethFrac;..." phase plan
//   DRY_RUN       "1" prints the orders it would place and sends nothing

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const SYMBOLS = ['BTC-PERP.HYPERLIQUID', 'ETH-PERP.HYPERLIQUID'];
const DEFAULT_PLAN = [
  [0.04, 0.02],
  [0.07, 0.035],
  [0.09, 0.05],
  [0.09, 0.05],
  [0.075, 0.04],
  [0.05, 0.03],
  [0.03, 0.02],
];
const MAX_TOTAL_FRAC = 0.15; // hard cap on sleeve size, fraction of equity
const MAX_ORDER_FRAC = 0.06; // hard cap per order (race rule allows 0.25)
const MIN_ORDER_USD = 400; // below this a step is dust; skip it
const DRAWDOWN_GUARD = 0.97; // equity below 97% of start: halve all targets

function requiredEnv(name) {
  const val = process.env[name]?.trim();
  if (!val) throw new Error(`Missing required environment variable: ${name}`);
  return val;
}

async function apiJson(baseUrl, apiKey, path, init = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    ...init,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
  });
  const body = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${path}: ${body.slice(0, 400)}`);
  return JSON.parse(body);
}

async function referencePrices() {
  // Hyperliquid public mids; predicted.gg itself serves no market prices.
  const res = await fetch('https://api.hyperliquid.xyz/info', {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'allMids' }),
  });
  if (!res.ok) throw new Error(`Hyperliquid allMids HTTP ${res.status}`);
  const mids = await res.json();
  const out = new Map();
  for (const symbol of SYMBOLS) {
    const coin = symbol.split('-')[0];
    const mid = Number(mids[coin]);
    if (Number.isFinite(mid) && mid > 0) out.set(symbol, mid);
  }
  return out;
}

function parsePlan() {
  const raw = process.env.PLAN?.trim();
  if (!raw) return DEFAULT_PLAN;
  const plan = raw.split(';').map((phase) => phase.split(',').map(Number));
  const ok =
    plan.length > 0 &&
    plan.every(
      (p) =>
        p.length === SYMBOLS.length &&
        p.every((f) => Number.isFinite(f) && f >= 0 && f <= MAX_TOTAL_FRAC) &&
        p.reduce((a, b) => a + b, 0) <= MAX_TOTAL_FRAC,
    );
  if (!ok) throw new Error('PLAN must be "btcFrac,ethFrac;..." with each phase totalling at most 0.15');
  return plan;
}

function loadState(path) {
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
  return { counter: 0, runs: 0, startEquity: null, fills: 0 };
}

function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

async function main() {
  const baseUrl = (process.env.PREDICTED_API_URL?.trim() || 'https://api.predicted.gg').replace(/\/+$/, '');
  const apiKey = requiredEnv('CT_API_KEY');
  const commit8 = requiredEnv('RACE_COMMIT8').toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('RACE_COMMIT8 must be exactly 8 hex characters from the submitted commit SHA');
  }
  const stateFile = requiredEnv('STATE_FILE');
  const dryRun = process.env.DRY_RUN === '1';
  const plan = parsePlan();
  const state = loadState(stateFile);

  const [account, posList] = await Promise.all([
    apiJson(baseUrl, apiKey, '/v1/account'),
    apiJson(baseUrl, apiKey, '/v1/positions'),
  ]);
  const equity = Number(account.equity ?? 0);
  if (!Number.isFinite(equity) || equity <= 0) throw new Error('Account equity unavailable or non-positive');
  if (state.startEquity === null) state.startEquity = equity;

  const positions = new Map(
    (posList.items ?? []).map((p) => [
      String(p.symbol),
      { qty: Number(p.qty ?? 0), mark: Number(p.mark_price ?? p.markPrice ?? 0) },
    ]),
  );

  let prices = new Map();
  try {
    prices = await referencePrices();
  } catch (err) {
    console.warn(`reference price source failed (${err.message}); falling back to mark prices`);
  }

  const phase = plan[Math.min(state.runs, plan.length - 1)];
  const guard = equity < state.startEquity * DRAWDOWN_GUARD ? 0.5 : 1;
  const exposure = SYMBOLS.reduce((sum, s) => {
    const pos = positions.get(s);
    const price = prices.get(s) ?? pos?.mark ?? 0;
    return sum + Math.abs((pos?.qty ?? 0) * price);
  }, 0);
  console.log(
    `run ${state.runs + 1} phase targets BTC ${(phase[0] * guard * 100).toFixed(1)}% ETH ${(phase[1] * guard * 100).toFixed(1)}% ` +
      `equity $${equity.toFixed(2)} exposure $${exposure.toFixed(2)} (${((exposure / equity) * 100).toFixed(1)}%) fills so far ${state.fills}${dryRun ? ' [dry-run]' : ''}`,
  );

  let placed = 0;
  for (let i = 0; i < SYMBOLS.length; i += 1) {
    const symbol = SYMBOLS[i];
    const pos = positions.get(symbol) ?? { qty: 0, mark: 0 };
    const price = prices.get(symbol) ?? (pos.mark > 0 ? pos.mark : null);
    if (!price) {
      console.warn(`${symbol}: no reference or mark price; skipped this run`);
      continue;
    }
    const currentUsd = pos.qty * price;
    const targetUsd = equity * phase[i] * guard;
    let deltaUsd = targetUsd - currentUsd;
    deltaUsd = Math.max(-equity * MAX_ORDER_FRAC, Math.min(equity * MAX_ORDER_FRAC, deltaUsd));
    if (Math.abs(deltaUsd) < MIN_ORDER_USD) {
      console.log(`${symbol}: at target ($${currentUsd.toFixed(2)} vs $${targetUsd.toFixed(2)}); no order`);
      continue;
    }

    state.counter += 1;
    const clientOrderId = `mf1.${commit8}.${state.counter}`;
    let orderRequest;
    if (deltaUsd > 0) {
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'crypto',
        side: 'buy',
        type: 'market',
        notional: deltaUsd.toFixed(2),
        time_in_force: 'gtc',
      };
    } else {
      // Sell by quantity, never more than held; 6dp floor keeps it valid.
      const sellQty = Math.min(pos.qty, Math.abs(deltaUsd) / price);
      const qtyText = (Math.floor(sellQty * 1e6) / 1e6).toFixed(6);
      if (!(Number(qtyText) > 0)) continue;
      orderRequest = {
        client_order_id: clientOrderId,
        symbol,
        asset_class: 'crypto',
        side: 'sell',
        type: 'market',
        qty: qtyText,
        time_in_force: 'gtc',
      };
    }

    if (dryRun) {
      console.log(`[dry-run] would place ${JSON.stringify(orderRequest)}`);
      placed += 1;
      continue;
    }
    try {
      const accepted = await apiJson(baseUrl, apiKey, '/v1/orders', {
        method: 'POST',
        body: JSON.stringify(orderRequest),
      });
      const status = accepted.order?.status ?? 'accepted';
      const orderId = accepted.receipt?.order_id ?? accepted.order?.id ?? '';
      if (status === 'filled' || status === 'accepted') state.fills += 1;
      placed += 1;
      console.log(`${orderRequest.side} ${symbol} $${Math.abs(deltaUsd).toFixed(2)} id=${clientOrderId} order=${orderId} status=${status}`);
    } catch (err) {
      // A refused order is not a fill; the counter gap is harmless. No retry
      // storm: the next scheduled run re-evaluates from live positions.
      console.error(`${symbol} order refused: ${err.message}`);
    }
    saveState(stateFile, state);
  }

  if (!dryRun) {
    state.runs += 1;
    saveState(stateFile, state);
  }
  console.log(`done: ${placed} order(s) ${dryRun ? 'planned' : 'placed'}, counter=${state.counter}, fills=${state.fills}`);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
