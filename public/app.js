'use strict';

const $ = (id) => document.getElementById(id);
const usd = (n) => (n == null ? '—' : n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const money = (n) => (n == null ? '—' : (n < 0 ? '−$' : '$') + usd(Math.abs(n)));
const signed = (n) => (Math.abs(n) < 0.005 ? '$0.00' : (n > 0 ? '+$' : '−$') + usd(Math.abs(n)));
const time = (t) => new Date(t).toLocaleTimeString([], { hour12: false });

let state = null;
let activeTab = 'open';
let priceTouched = false; // stop auto-filling the price once the user edits it

// ------------------------------------------------------------------ API

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  return res.json();
}

function connect() {
  const es = new EventSource('/api/stream');
  es.onmessage = (e) => {
    state = JSON.parse(e.data);
    render();
  };
  es.onerror = () => setStatus('offline', 'Reconnecting');
}

// --------------------------------------------------------------- render

function render() {
  const s = state;

  $('lastPrice').textContent = usd(s.price);
  const chg = s.price - s.openPrice;
  const pct = (chg / s.openPrice) * 100;
  $('change').textContent = `${chg >= 0 ? '+' : '−'}${Math.abs(chg).toFixed(2)}  ${pct >= 0 ? '+' : '−'}${Math.abs(pct).toFixed(2)}%`;
  $('change').className = 'chg ' + (chg > 0 ? 'pos' : chg < 0 ? 'neg' : '');

  $('bestBid').textContent = usd(s.bestBid);
  $('bestAsk').textContent = usd(s.bestAsk);
  const spread = s.bestBid != null && s.bestAsk != null ? s.bestAsk - s.bestBid : null;
  $('spread').textContent = spread == null ? '—' : spread.toFixed(2);

  setStatus(s.running ? 'live' : 'paused', s.running ? 'Live' : 'Paused');
  $('toggleRun').textContent = s.running ? 'Pause' : 'Resume';
  $('stepBtn').disabled = s.running;
  const vol = $('volatility');
  if (document.activeElement !== vol) vol.value = String(s.volatility);

  if (!priceTouched && $('price').value === '') $('price').value = s.price.toFixed(2);

  renderBook(s);
  renderAccount(s.account);
  renderTable();
  syncSubmit();
  drawChart();
  for (const ev of s.events) toast(ev);
}

function setStatus(kind, text) {
  $('status').className = 'status ' + kind;
  $('status').textContent = text;
}

function renderBook(s) {
  const levels = 10;
  const asks = s.book.asks.slice(0, levels);
  const bids = s.book.bids.slice(0, levels);
  const max = Math.max(1, ...asks.map((l) => l.qty), ...bids.map((l) => l.qty));
  const rows = (list) =>
    list
      .map(
        (l) => `<div class="level${l.user ? ' mine' : ''}" data-price="${l.price}"${l.user ? ` title="${l.user} yours"` : ''}>
          <div class="bar" style="width:${((l.qty / max) * 100).toFixed(1)}%"></div>
          <span class="p">${usd(l.price)}</span><span>${l.qty}</span></div>`,
      )
      .join('');
  $('asks').innerHTML = rows(asks);
  $('bids').innerHTML = rows(bids);
  const spread = s.bestBid != null && s.bestAsk != null ? (s.bestAsk - s.bestBid).toFixed(2) : '—';
  $('mid').innerHTML = `<span>${usd(s.price)}</span><small>spread ${spread}</small>`;
}

function renderAccount(a) {
  const set = (id, text, cls = '') => {
    $(id).textContent = text;
    $(id).className = cls;
  };
  const tone = (n) => (n > 0.004 ? 'pos' : n < -0.004 ? 'neg' : '');
  set('equity', money(a.equity));
  set('pnl', signed(a.pnl), tone(a.pnl));
  set('cash', money(a.cash) + (a.freeCash !== a.cash ? `  (${money(a.freeCash)} free)` : ''));
  set('shares', a.shares + (a.freeShares !== a.shares ? `  (${a.freeShares} free)` : ''));
  set('avgCost', a.shares ? money(a.avgCost) : '—');
  set('unrealized', signed(a.unrealized), tone(a.unrealized));
  set('realized', signed(a.realized), tone(a.realized));
}

const STATUS = { open: 'Open', partial: 'Partial', filled: 'Filled', cancelled: 'Cancelled', 'partial-cancelled': 'Partly filled' };
const sideCell = (side) => `<td class="${side}">${side === 'buy' ? 'Buy' : 'Sell'}</td>`;

function renderTable() {
  const s = state;
  const t = $('ordersTable');
  $('openCount').textContent = s.openOrders.length || '';
  $('cancelAll').hidden = !(activeTab === 'open' && s.openOrders.length);

  const empty = (cols, msg) => `<tr><td class="empty" colspan="${cols}">${msg}</td></tr>`;
  const px = (o) => (o.price == null ? 'Market' : usd(o.price));
  const head = (cols) => `<thead><tr>${cols.map(([c, r]) => `<th${r ? ' class="r"' : ''}>${c}</th>`).join('')}</tr></thead>`;

  let html;
  if (activeTab === 'open') {
    html =
      head([['Time'], ['Side'], ['Price', 1], ['Filled', 1], [''], ['']]) +
      '<tbody>' +
      (s.openOrders.length
        ? s.openOrders
            .map(
              (o) => `<tr><td class="muted">${time(o.t)}</td>${sideCell(o.side)}<td class="r">${px(o)}</td>
              <td class="r">${o.filled} / ${o.qty}</td><td class="muted">${STATUS[o.status]}</td>
              <td class="r"><button class="x" data-cancel="${o.id}">Cancel</button></td></tr>`,
            )
            .join('')
        : empty(6, 'No open orders. Place a bid below the market or an ask above it, and it fills when the price gets there.'));
  } else if (activeTab === 'fills') {
    html =
      head([['Time'], ['Side'], ['Price', 1], ['Qty', 1], ['Value', 1], ['']]) +
      '<tbody>' +
      (s.fills.length
        ? s.fills
            .map(
              (f) => `<tr><td class="muted">${time(f.t)}</td>${sideCell(f.side)}<td class="r">${usd(f.price)}</td>
              <td class="r">${f.qty}</td><td class="r">${usd(f.price * f.qty)}</td><td class="muted">${f.role === 'maker' ? 'Resting' : 'Immediate'}</td></tr>`,
            )
            .join('')
        : empty(6, 'No fills yet.'));
  } else if (activeTab === 'history') {
    html =
      head([['Time'], ['Side'], ['Price', 1], ['Filled', 1], ['']]) +
      '<tbody>' +
      (s.orderHistory.length
        ? s.orderHistory
            .map(
              (o) => `<tr${o.note ? ` title="${o.note}"` : ''}><td class="muted">${time(o.t)}</td>${sideCell(o.side)}
              <td class="r">${px(o)}</td><td class="r">${o.filled} / ${o.qty}</td><td class="muted">${STATUS[o.status]}</td></tr>`,
            )
            .join('')
        : empty(5, 'Filled and cancelled orders show up here.'));
  } else {
    html =
      head([['Time'], ['Price', 1], ['Qty', 1], ['']]) +
      '<tbody>' +
      s.trades
        .slice(0, 25)
        .map(
          (tr) => `<tr><td class="muted">${time(tr.t)}</td><td class="r ${tr.side}">${usd(tr.price)}</td>
          <td class="r">${tr.qty}</td><td class="muted">${tr.user ? 'Yours' : ''}</td></tr>`,
        )
        .join('');
  }
  t.innerHTML = html + '</tbody>';
}

function toast(fill) {
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = `${fill.side === 'buy' ? 'Bought' : 'Sold'} ${fill.qty} at ${usd(fill.price)}`;
  const box = $('toasts');
  box.appendChild(el);
  while (box.children.length > 3) box.firstChild.remove();
  setTimeout(() => {
    el.classList.add('leaving');
    setTimeout(() => el.remove(), 180);
  }, 2800);
}

// ---------------------------------------------------------------- chart

const canvas = $('chart');
const ctx = canvas.getContext('2d');
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function drawChart() {
  if (!state) return;
  const dpr = window.devicePixelRatio || 1;
  const W = canvas.clientWidth;
  const H = canvas.clientHeight;
  if (canvas.width !== Math.round(W * dpr) || canvas.height !== Math.round(H * dpr)) {
    canvas.width = Math.round(W * dpr);
    canvas.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);

  const C = {
    text: cssVar('--text'), muted: cssVar('--muted'), faint: cssVar('--faint'),
    line: cssVar('--line'), bg: cssVar('--bg'), buy: cssVar('--buy'), sell: cssVar('--sell'),
  };
  const font = getComputedStyle(document.body).fontFamily;
  const padR = 56, padB = 20, padT = 10;
  const plotW = W - padR;
  const plotH = H - padB - padT;

  const points = state.candles.slice(-Math.max(30, Math.floor(plotW / 4)));
  if (points.length < 2) return;

  // y-range: price history plus nearby open orders
  let lo = Math.min(...points.map((k) => k.l));
  let hi = Math.max(...points.map((k) => k.h));
  for (const o of state.openOrders) {
    if (o.price != null && Math.abs(o.price - state.price) / state.price < 0.03) {
      lo = Math.min(lo, o.price);
      hi = Math.max(hi, o.price);
    }
  }
  const pad = Math.max((hi - lo) * 0.12, 0.05);
  lo -= pad;
  hi += pad;
  const y = (p) => padT + (1 - (p - lo) / (hi - lo)) * plotH;
  const dx = plotW / (points.length - 1);
  const x = (i) => i * dx;

  ctx.font = `11px ${font}`;
  ctx.textBaseline = 'middle';

  // horizontal grid, about four lines
  const rough = (hi - lo) / 4;
  const mag = Math.pow(10, Math.floor(Math.log10(rough)));
  const g = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((v) => v >= rough);
  // Axis labels yield to the price and order tags drawn later.
  const clampY = (p) => Math.max(padT + 6, Math.min(padT + plotH - 6, y(p)));
  const tags = [state.price, ...state.openOrders.filter((o) => o.price != null).map((o) => o.price)].map(clampY);
  ctx.strokeStyle = C.line;
  ctx.lineWidth = 1;
  for (let p = Math.ceil(lo / g) * g; p <= hi; p += g) {
    const yy = Math.round(y(p)) + 0.5;
    ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(plotW, yy); ctx.stroke();
    if (tags.some((t) => Math.abs(t - yy) < 14)) continue;
    ctx.fillStyle = C.faint;
    ctx.fillText(p.toFixed(2), plotW + 10, yy);
  }

  // start and end time
  ctx.fillStyle = C.faint;
  ctx.textAlign = 'left';
  ctx.fillText(time(points[0].t), 0, H - padB / 2 + 2);
  ctx.textAlign = 'right';
  ctx.fillText(time(points[points.length - 1].t), plotW, H - padB / 2 + 2);
  ctx.textAlign = 'left';

  // area + line
  const trace = () => {
    ctx.beginPath();
    points.forEach((k, i) => (i ? ctx.lineTo(x(i), y(k.c)) : ctx.moveTo(x(i), y(k.c))));
  };
  const grad = ctx.createLinearGradient(0, padT, 0, padT + plotH);
  grad.addColorStop(0, C.text + '14');
  grad.addColorStop(1, C.text + '00');
  trace();
  ctx.lineTo(x(points.length - 1), padT + plotH);
  ctx.lineTo(0, padT + plotH);
  ctx.closePath();
  ctx.fillStyle = grad;
  ctx.fill();

  trace();
  ctx.strokeStyle = C.text;
  ctx.lineWidth = 1.5;
  ctx.lineJoin = 'round';
  ctx.stroke();

  // resting orders: thin dashed lines with a quiet label
  ctx.lineWidth = 1;
  ctx.setLineDash([3, 4]);
  for (const o of state.openOrders) {
    if (o.price == null) continue;
    const color = o.side === 'buy' ? C.buy : C.sell;
    const clamped = Math.max(padT + 6, Math.min(padT + plotH - 6, y(o.price)));
    if (o.price >= lo && o.price <= hi) {
      const yy = Math.round(y(o.price)) + 0.5;
      ctx.strokeStyle = color;
      ctx.beginPath(); ctx.moveTo(0, yy); ctx.lineTo(plotW, yy); ctx.stroke();
      ctx.fillStyle = color;
      ctx.fillText(`${o.side === 'buy' ? 'Bid' : 'Ask'} ${o.qty - o.filled}`, 4, yy - 9);
    }
    ctx.fillStyle = C.bg;
    ctx.fillRect(plotW + 4, clamped - 8, padR - 4, 16);
    ctx.fillStyle = color;
    ctx.fillText(o.price.toFixed(2), plotW + 10, clamped);
  }
  ctx.setLineDash([]);

  // your fills as small dots
  const t0 = points[0].t;
  for (const f of state.fills) {
    if (f.t < t0) continue;
    let idx = points.length - 1;
    while (idx > 0 && points[idx].t > f.t) idx--;
    ctx.beginPath();
    ctx.arc(x(idx), y(f.price), 3.5, 0, Math.PI * 2);
    ctx.fillStyle = f.side === 'buy' ? C.buy : C.sell;
    ctx.fill();
    ctx.lineWidth = 2;
    ctx.strokeStyle = C.bg;
    ctx.stroke();
  }

  // current price: end dot + label
  const lx = x(points.length - 1);
  const ly = y(state.price);
  ctx.beginPath();
  ctx.arc(lx, ly, 3, 0, Math.PI * 2);
  ctx.fillStyle = C.text;
  ctx.fill();
  ctx.fillStyle = C.bg;
  ctx.fillRect(plotW + 4, ly - 9, padR - 4, 18);
  ctx.fillStyle = C.text;
  ctx.font = `500 11px ${font}`;
  ctx.fillText(state.price.toFixed(2), plotW + 10, ly);
}

new ResizeObserver(drawChart).observe(canvas);
matchMedia('(prefers-color-scheme: dark)').addEventListener('change', drawChart);

// ----------------------------------------------------------- order form

const form = $('orderForm');
const side = () => form.side.value;
const type = () => form.type.value;

function syncSubmit() {
  const isLimit = type() === 'limit';
  const q = Number($('qty').value) || 0;
  const p = Number($('price').value);
  const verb = side() === 'buy' ? 'Buy' : 'Sell';
  $('submitBtn').textContent = isLimit
    ? `${verb} ${q || ''} at ${p ? p.toFixed(2) : '—'}`.replace('  ', ' ')
    : `${verb} ${q || ''} at market`.replace('  ', ' ');
  $('priceField').classList.toggle('disabled', !isLimit);
  $('price').disabled = !isLimit;
}

function refPrice() {
  if (type() === 'limit') return Number($('price').value) || 0;
  return (side() === 'buy' ? state?.bestAsk : state?.bestBid) ?? state?.price ?? 0;
}

form.addEventListener('change', syncSubmit);
$('qty').addEventListener('input', syncSubmit);
$('price').addEventListener('input', () => {
  priceTouched = true;
  syncSubmit();
});

form.querySelectorAll('.quick button').forEach((b) =>
  b.addEventListener('click', () => {
    if (!state) return;
    const a = state.account;
    const p = refPrice();
    const max = side() === 'buy' ? (p ? Math.floor(a.freeCash / p) : 0) : a.freeShares;
    $('qty').value = Math.max(0, Math.floor(max * Number(b.dataset.pct)));
    syncSubmit();
  }),
);

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  const msg = $('formMsg');
  const body = { side: side(), type: type(), qty: Number($('qty').value) };
  if (body.type === 'limit') body.price = Number($('price').value);
  const res = await api('POST', '/api/orders', body).catch(() => ({ ok: false, error: 'Server unreachable' }));
  if (!res.ok) {
    msg.className = 'form-msg err';
    msg.textContent = res.error;
    return;
  }
  const o = res.order;
  msg.className = 'form-msg';
  msg.textContent =
    o.status === 'filled' ? 'Filled.'
    : o.status === 'partial' ? `${o.filled} of ${o.qty} filled, the rest is resting.`
    : o.status === 'open' ? 'Resting on the book.'
    : o.note || 'Cancelled.';
});

// Click a book level to use its price.
document.querySelectorAll('.levels').forEach((el) =>
  el.addEventListener('click', (e) => {
    const row = e.target.closest('.level');
    if (!row) return;
    form.type.value = 'limit';
    $('price').value = Number(row.dataset.price).toFixed(2);
    priceTouched = true;
    syncSubmit();
  }),
);

// ------------------------------------------------------------- controls

$('toggleRun').addEventListener('click', () => api('POST', '/api/control', { action: state?.running ? 'pause' : 'resume' }));
$('stepBtn').addEventListener('click', () => api('POST', '/api/control', { action: 'step' }));
$('volatility').addEventListener('change', (e) => api('POST', '/api/control', { volatility: Number(e.target.value) }));
$('resetBtn').addEventListener('click', () => {
  if (!confirm('Reset the market and your account?')) return;
  priceTouched = false;
  $('price').value = '';
  $('formMsg').textContent = '';
  api('POST', '/api/control', { action: 'reset' });
});
$('cancelAll').addEventListener('click', () => api('POST', '/api/orders/cancel-all'));

document.querySelectorAll('.tab').forEach((b) =>
  b.addEventListener('click', () => {
    activeTab = b.dataset.tab;
    document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('active', t === b));
    if (state) renderTable();
  }),
);

$('ordersTable').addEventListener('click', (e) => {
  const id = e.target.dataset.cancel;
  if (id) api('DELETE', `/api/orders/${id}`);
});

syncSubmit();
connect();
