'use strict';
// Minimal tests for the matching engine: run with `npm test`.
const assert = require('assert');
const { Market } = require('../src/engine');

function emptyMarket() {
  const m = new Market();
  m.bids = [];
  m.asks = [];
  return m;
}

function bot(m, side, dollars, qty) {
  return m._submit(m._botOrder(side, Math.round(dollars * 100), qty));
}

const tests = {
  'limit buy rests when below best ask, fills when market reaches it'() {
    const m = emptyMarket();
    bot(m, 'sell', 101, 10);
    const r = m.placeOrder({ side: 'buy', type: 'limit', price: 100, qty: 5 });
    assert.ok(r.ok);
    assert.strictEqual(m.bids[0].owner, 'user');
    assert.strictEqual(m.account.reservedCash, 100 * 100 * 5);

    bot(m, 'sell', 99.5, 8); // seller crosses down to our bid
    const o = m.orders.get(r.order.id);
    assert.strictEqual(o.status, 'filled');
    assert.strictEqual(m.lastPrice, 10000, 'trade prints at resting (user) price');
    assert.strictEqual(m.account.shares, 105);
    assert.strictEqual(m.account.reservedCash, 0);
    assert.strictEqual(m.asks[0].price, 9950, 'seller remainder rests');
  },

  'marketable limit buy fills at the better resting price'() {
    const m = emptyMarket();
    bot(m, 'sell', 100, 3);
    bot(m, 'sell', 100.5, 3);
    const cash = m.account.cash;
    const r = m.placeOrder({ side: 'buy', type: 'limit', price: 101, qty: 5 });
    assert.strictEqual(m.orders.get(r.order.id).status, 'filled');
    assert.strictEqual(cash - m.account.cash, 3 * 10000 + 2 * 10050);
    assert.strictEqual(m.account.reservedCash, 0);
  },

  'price-time priority on the bid side'() {
    const m = emptyMarket();
    const a = bot(m, 'buy', 99, 1);
    const b = bot(m, 'buy', 100, 1);
    const c = bot(m, 'buy', 100, 1);
    assert.deepStrictEqual(m.bids.map((o) => o.id), [b.id, c.id, a.id]);
  },

  'market sell walks the book and cancels any remainder'() {
    const m = emptyMarket();
    bot(m, 'buy', 99, 30);
    bot(m, 'buy', 98, 30);
    const r = m.placeOrder({ side: 'sell', type: 'market', qty: 100 });
    const o = m.orders.get(r.order.id);
    assert.strictEqual(o.filled, 60);
    assert.strictEqual(o.status, 'partial-cancelled');
    assert.strictEqual(m.account.shares, 40);
  },

  'cancel releases reservations'() {
    const m = emptyMarket();
    const r = m.placeOrder({ side: 'sell', type: 'limit', price: 120, qty: 40 });
    assert.strictEqual(m.account.reservedShares, 40);
    m.cancelOrder(r.order.id);
    assert.strictEqual(m.account.reservedShares, 0);
    assert.strictEqual(m.asks.length, 0);
  },

  'validation: overselling, overspending and self-crossing are rejected'() {
    const m = emptyMarket();
    assert.ok(!m.placeOrder({ side: 'sell', type: 'limit', price: 100, qty: 101 }).ok);
    assert.ok(!m.placeOrder({ side: 'buy', type: 'limit', price: 100, qty: 100000 }).ok);
    assert.ok(m.placeOrder({ side: 'sell', type: 'limit', price: 100, qty: 10 }).ok);
    assert.ok(!m.placeOrder({ side: 'buy', type: 'limit', price: 100, qty: 1 }).ok);
  },

  'simulation runs for many ticks with a consistent book'() {
    const m = new Market();
    m.placeOrder({ side: 'buy', type: 'limit', price: 99, qty: 10 });
    m.placeOrder({ side: 'sell', type: 'limit', price: 101, qty: 10 });
    for (let i = 0; i < 2000; i++) m.step();
    for (let i = 1; i < m.bids.length; i++) assert.ok(m.bids[i - 1].price >= m.bids[i].price);
    for (let i = 1; i < m.asks.length; i++) assert.ok(m.asks[i - 1].price <= m.asks[i].price);
    if (m.bids.length && m.asks.length) assert.ok(m.bids[0].price < m.asks[0].price, 'book never crossed');
    assert.ok(m.account.reservedCash >= 0 && m.account.reservedShares >= 0);
    assert.ok(m.trades.length > 0);
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try {
    fn();
    console.log('  ok  ', name);
  } catch (err) {
    failed++;
    console.log('  FAIL', name, '\n       ', err.message);
  }
}
console.log(failed ? `\n${failed} failed` : '\nall tests passed');
process.exit(failed ? 1 : 0);
