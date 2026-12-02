'use strict';
/**
 * Continuous double-auction market engine.
 *
 * - A limit order book holds resting bids and asks with price-time priority.
 * - Every incoming order is matched immediately against the opposite side;
 *   trades print at the resting order's price.
 * - Once per tick (1s by default) a hidden "fundamental" value moves by a
 *   random walk, and simulated traders post orders around it. Their orders
 *   trade against stale quotes, which is what moves the market price.
 * - The single human user ("user") trades in the same book, so their orders
 *   execute exactly when the market reaches their price.
 *
 * All prices are stored as integer cents to avoid floating point drift.
 */

const EventEmitter = require('events');

const DEFAULTS = {
  startPrice: 10000, // $100.00 in cents
  startCash: 10000000, // $100,000.00 in cents
  startShares: 100,
  tickMs: 1000,
  volatility: 0.002, // per-tick std-dev of the fundamental's log return
  botOrdersPerTick: [4, 9],
  minDepth: 12, // resting bot orders kept on each side
  botTtl: [10, 40], // ticks a bot order stays before expiring
  maxCandles: 300,
  maxTrades: 200,
};

function randInt(lo, hi) {
  return lo + Math.floor(Math.random() * (hi - lo + 1));
}

// Standard normal via Box-Muller.
function gauss() {
  let u = 0;
  let v = 0;
  while (u === 0) u = Math.random();
  while (v === 0) v = Math.random();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

class Market extends EventEmitter {
  constructor(options = {}) {
    super();
    this.config = { ...DEFAULTS, ...options };
    this.timer = null;
    this.reset();
  }

  // ---------------------------------------------------------------- lifecycle

  reset() {
    const c = this.config;
    this.tick = 0;
    this.seq = 0;
    this.nextOrderId = 1;
    this.fundamental = c.startPrice;
    this.lastPrice = c.startPrice;
    this.openPrice = c.startPrice;
    this.bids = []; // sorted best (highest) first
    this.asks = []; // sorted best (lowest) first
    this.orders = new Map(); // user orders by id (all statuses)
    this.trades = [];
    this.userFills = [];
    this.pendingEvents = [];
    this.candles = [];
    this.current = this._newCandle(c.startPrice);
    this.account = {
      cash: c.startCash,
      shares: c.startShares,
      reservedCash: 0,
      reservedShares: 0,
      avgCost: c.startPrice,
      realized: 0,
    };
    // Seed the book so there is liquidity from the first second.
    for (let i = 0; i < c.minDepth; i++) {
      this._postPassiveBot('buy');
      this._postPassiveBot('sell');
    }
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => this.step(), this.config.tickMs);
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  get running() {
    return this.timer !== null;
  }

  setVolatility(v) {
    const n = Number(v);
    if (Number.isFinite(n) && n >= 0 && n <= 0.05) this.config.volatility = n;
  }

  // ------------------------------------------------------------- simulation

  /** Advance the simulation by one tick. */
  step() {
    const c = this.config;
    this.tick += 1;

    // 1. Random walk of the fundamental value (geometric Brownian motion).
    const sigma = c.volatility;
    this.fundamental = Math.max(
      100,
      Math.round(this.fundamental * Math.exp(sigma * gauss() - 0.5 * sigma * sigma)),
    );

    // 2. Drop expired bot orders and ones far from the fundamental.
    this._pruneBots();

    // 3. Simulated traders post orders around the fundamental. Orders priced
    //    through the opposite best quote trade immediately.
    const n = randInt(c.botOrdersPerTick[0], c.botOrdersPerTick[1]);
    for (let i = 0; i < n; i++) this._postNoiseBot();

    // 4. Keep minimum depth on both sides.
    while (this.bids.length < c.minDepth) this._postPassiveBot('buy');
    while (this.asks.length < c.minDepth) this._postPassiveBot('sell');

    // 5. Close this tick's candle.
    this.candles.push(this.current);
    if (this.candles.length > c.maxCandles) this.candles.shift();
    this.current = this._newCandle(this.lastPrice);

    this.emit('tick');
  }

  _newCandle(price) {
    return { t: Date.now(), o: price, h: price, l: price, c: price, v: 0 };
  }

  _botOrder(side, price, qty) {
    const [lo, hi] = this.config.botTtl;
    return {
      id: 'b' + this.nextOrderId++,
      owner: 'bot',
      side,
      type: 'limit',
      price: Math.max(1, price),
      qty,
      filled: 0,
      expires: this.tick + randInt(lo, hi),
    };
  }

  _postNoiseBot() {
    const side = Math.random() < 0.5 ? 'buy' : 'sell';
    // Price scattered around fundamental: some cross the spread, most rest.
    const price = Math.round(this.fundamental * (1 + gauss() * 0.0025));
    const qty = randInt(1, 10) * randInt(1, 6);
    this._submit(this._botOrder(side, price, qty));
  }

  _postPassiveBot(side) {
    const offset = 0.0005 + Math.abs(gauss()) * 0.004;
    const dir = side === 'buy' ? -1 : 1;
    const price = Math.round(this.fundamental * (1 + dir * offset));
    const qty = randInt(5, 60);
    this._submit(this._botOrder(side, price, qty));
  }

  _pruneBots() {
    const far = (o) => Math.abs(o.price - this.fundamental) / this.fundamental > 0.03;
    const keep = (o) => o.owner === 'user' || (o.expires > this.tick && !far(o));
    this.bids = this.bids.filter(keep);
    this.asks = this.asks.filter(keep);
  }

  // --------------------------------------------------------------- matching

  /** Match an order against the book, then rest any limit remainder. */
  _submit(order) {
    order.seq = this.seq++;
    const book = order.side === 'buy' ? this.asks : this.bids;

    while (order.filled < order.qty && book.length > 0) {
      const best = book[0];
      if (order.type === 'limit') {
        if (order.side === 'buy' && best.price > order.price) break;
        if (order.side === 'sell' && best.price < order.price) break;
      }
      // Self-trade prevention: the user never trades with their own order.
      if (order.owner === 'user' && best.owner === 'user') break;

      let qty = Math.min(order.qty - order.filled, best.qty - best.filled);
      // A user market buy can only spend the cash it actually has.
      if (order.owner === 'user' && order.side === 'buy' && order.type === 'market') {
        const available = this.account.cash - this.account.reservedCash;
        qty = Math.min(qty, Math.floor(available / best.price));
        if (qty <= 0) break;
      }

      this._execute(order, best, qty, best.price);
      if (best.filled >= best.qty) book.shift();
    }

    if (order.filled < order.qty) {
      if (order.type === 'limit') {
        this._rest(order);
      } else if (order.owner === 'user') {
        // Unfilled market remainder is cancelled (immediate-or-cancel).
        order.status = order.filled > 0 ? 'partial-cancelled' : 'cancelled';
        if (order.filled === 0) order.note = 'No liquidity / insufficient funds';
      }
    }
    return order;
  }

  _rest(order) {
    const book = order.side === 'buy' ? this.bids : this.asks;
    const better =
      order.side === 'buy'
        ? (o) => order.price > o.price
        : (o) => order.price < o.price;
    const idx = book.findIndex(better); // ties keep time priority (go after)
    if (idx === -1) book.push(order);
    else book.splice(idx, 0, order);
  }

  _execute(taker, maker, qty, price) {
    taker.filled += qty;
    maker.filled += qty;

    const trade = {
      id: this.trades.length ? this.trades[this.trades.length - 1].id + 1 : 1,
      t: Date.now(),
      price,
      qty,
      side: taker.side, // aggressor side
      user: taker.owner === 'user' ? taker.side : maker.owner === 'user' ? maker.side : null,
    };
    this.trades.push(trade);
    if (this.trades.length > this.config.maxTrades) this.trades.shift();

    this.lastPrice = price;
    const k = this.current;
    k.h = Math.max(k.h, price);
    k.l = Math.min(k.l, price);
    k.c = price;
    k.v += qty;

    for (const o of [taker, maker]) {
      if (o.owner !== 'user') continue;
      this._settleUser(o, qty, price);
      o.status = o.filled >= o.qty ? 'filled' : 'partial';
      const fill = {
        t: trade.t,
        orderId: o.id,
        side: o.side,
        price,
        qty,
        role: o === taker ? 'taker' : 'maker',
      };
      this.userFills.push(fill);
      if (this.userFills.length > 200) this.userFills.shift();
      this.pendingEvents.push(fill);
    }
  }

  _settleUser(order, qty, price) {
    const a = this.account;
    if (order.side === 'buy') {
      if (order.type === 'limit') a.reservedCash -= order.price * qty;
      a.avgCost = (a.avgCost * a.shares + price * qty) / (a.shares + qty);
      a.shares += qty;
      a.cash -= price * qty;
    } else {
      if (order.type === 'limit') a.reservedShares -= qty;
      a.realized += (price - a.avgCost) * qty;
      a.shares -= qty;
      a.cash += price * qty;
      if (a.shares === 0) a.avgCost = 0;
    }
  }

  // ---------------------------------------------------------- user actions

  /**
   * Place a user order. `price` is in dollars (limit only), `qty` in shares.
   * Returns { ok, order } or { ok: false, error }.
   */
  placeOrder({ side, type, price, qty }) {
    side = String(side || '').toLowerCase();
    type = String(type || 'limit').toLowerCase();
    qty = Number(qty);

    if (side !== 'buy' && side !== 'sell') return { ok: false, error: 'Side must be buy or sell' };
    if (type !== 'limit' && type !== 'market') return { ok: false, error: 'Type must be limit or market' };
    if (!Number.isInteger(qty) || qty <= 0) return { ok: false, error: 'Quantity must be a positive whole number' };

    let cents = null;
    if (type === 'limit') {
      cents = Math.round(Number(price) * 100);
      if (!Number.isFinite(cents) || cents <= 0) return { ok: false, error: 'Limit price must be greater than 0' };
    }

    const a = this.account;
    const freeCash = a.cash - a.reservedCash;
    const freeShares = a.shares - a.reservedShares;

    if (side === 'sell' && qty > freeShares) {
      return { ok: false, error: `Only ${freeShares} shares available to sell (short selling is off)` };
    }
    if (side === 'buy' && type === 'limit' && cents * qty > freeCash) {
      return { ok: false, error: `Not enough cash: need $${fmt(cents * qty)}, have $${fmt(freeCash)}` };
    }
    if (side === 'buy' && type === 'market' && freeCash < (this.asks[0]?.price ?? Infinity)) {
      return { ok: false, error: 'Not enough cash for even one share' };
    }

    // Reject orders that would cross the user's own resting order.
    if (type === 'limit') {
      const ownOpp = (side === 'buy' ? this.asks : this.bids).filter((o) => o.owner === 'user');
      const crosses = ownOpp.some((o) => (side === 'buy' ? cents >= o.price : cents <= o.price));
      if (crosses) return { ok: false, error: 'Order would trade against your own resting order' };
    }

    const order = {
      id: this.nextOrderId++,
      owner: 'user',
      side,
      type,
      price: cents,
      qty,
      filled: 0,
      status: 'open',
      t: Date.now(),
    };

    if (type === 'limit') {
      if (side === 'buy') a.reservedCash += cents * qty;
      else a.reservedShares += qty;
    }

    this.orders.set(order.id, order);
    this._submit(order);
    this.emit('change');
    return { ok: true, order: this._publicOrder(order) };
  }

  cancelOrder(id) {
    const order = this.orders.get(Number(id));
    if (!order) return { ok: false, error: 'Order not found' };
    if (order.status !== 'open' && order.status !== 'partial') {
      return { ok: false, error: `Order is already ${order.status}` };
    }
    const book = order.side === 'buy' ? this.bids : this.asks;
    const idx = book.indexOf(order);
    if (idx !== -1) book.splice(idx, 1);

    const remaining = order.qty - order.filled;
    if (order.side === 'buy') this.account.reservedCash -= order.price * remaining;
    else this.account.reservedShares -= remaining;
    order.status = order.filled > 0 ? 'partial-cancelled' : 'cancelled';
    this.emit('change');
    return { ok: true, order: this._publicOrder(order) };
  }

  cancelAll() {
    let n = 0;
    for (const o of this.orders.values()) {
      if (o.status === 'open' || o.status === 'partial') {
        this.cancelOrder(o.id);
        n++;
      }
    }
    return { ok: true, cancelled: n };
  }

  // -------------------------------------------------------------- snapshot

  _publicOrder(o) {
    return {
      id: o.id,
      side: o.side,
      type: o.type,
      price: o.price == null ? null : o.price / 100,
      qty: o.qty,
      filled: o.filled,
      status: o.status,
      note: o.note,
      t: o.t,
    };
  }

  _depth(book, levels) {
    const out = [];
    for (const o of book) {
      const rem = o.qty - o.filled;
      let lvl = out[out.length - 1];
      if (!lvl || lvl.price !== o.price) {
        if (out.length === levels) break;
        lvl = { price: o.price, qty: 0, user: 0, orders: 0 };
        out.push(lvl);
      }
      lvl.qty += rem;
      lvl.orders += 1;
      if (o.owner === 'user') lvl.user += rem;
    }
    return out.map((l) => ({ ...l, price: l.price / 100 }));
  }

  /** Full public state; `events` drains fills since the last snapshot. */
  snapshot({ drainEvents = true } = {}) {
    const a = this.account;
    const price = this.lastPrice;
    const unrealized = a.shares * (price - a.avgCost);
    const equity = a.cash + a.shares * price;
    const startEquity = this.config.startCash + this.config.startShares * this.config.startPrice;
    const bestBid = this.bids[0]?.price ?? null;
    const bestAsk = this.asks[0]?.price ?? null;

    const all = [...this.orders.values()];
    const events = drainEvents ? this.pendingEvents.splice(0) : [];

    return {
      tick: this.tick,
      running: this.running,
      volatility: this.config.volatility,
      price: price / 100,
      openPrice: this.openPrice / 100,
      bestBid: bestBid == null ? null : bestBid / 100,
      bestAsk: bestAsk == null ? null : bestAsk / 100,
      book: { bids: this._depth(this.bids, 14), asks: this._depth(this.asks, 14) },
      trades: this.trades.slice(-40).reverse().map((t) => ({ ...t, price: t.price / 100 })),
      candles: [...this.candles.slice(-150), this.current].map((k) => ({
        t: k.t, o: k.o / 100, h: k.h / 100, l: k.l / 100, c: k.c / 100, v: k.v,
      })),
      account: {
        cash: a.cash / 100,
        freeCash: (a.cash - a.reservedCash) / 100,
        shares: a.shares,
        freeShares: a.shares - a.reservedShares,
        avgCost: a.avgCost / 100,
        realized: a.realized / 100,
        unrealized: unrealized / 100,
        equity: equity / 100,
        pnl: (equity - startEquity) / 100,
      },
      openOrders: all
        .filter((o) => o.status === 'open' || o.status === 'partial')
        .reverse()
        .map((o) => this._publicOrder(o)),
      orderHistory: all
        .filter((o) => o.status !== 'open' && o.status !== 'partial')
        .slice(-50)
        .reverse()
        .map((o) => this._publicOrder(o)),
      fills: this.userFills.slice(-50).reverse().map((f) => ({ ...f, price: f.price / 100 })),
      events: events.map((f) => ({ ...f, price: f.price / 100 })),
    };
  }
}

function fmt(cents) {
  return (cents / 100).toFixed(2);
}

module.exports = { Market };
