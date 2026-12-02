# Double Auction Simulator

A single-user, web-based **continuous double auction** market. You place bid (buy) and ask (sell) orders into a live limit order book. A simulation engine moves the market every second, and your orders execute when the market reaches your price.

No dependencies. Needs Node.js 18 or newer.

```
npm start      # http://localhost:3000
npm test       # engine tests
```

## How it works

- **Order book.** Bids and asks rest with price-time priority. Each incoming order is matched against the other side right away, and the trade prints at the resting order's price.
- **Price engine (every 1s).** A hidden fundamental value follows a random walk (geometric Brownian motion). Simulated traders post orders around it. Their orders trade against stale quotes, and that is what moves the last traded price. Old trader orders expire, and minimum depth is kept on both sides.
- **Your orders** sit in the same book as the simulated traders:
  - *Limit*: rests on the book until the market trades through your price. It can fill partially.
  - *Market*: fills right away against the best prices. Anything left unfilled is cancelled.
- **Account.** You start with $100,000 and 100 shares. A resting buy reserves cash and a resting sell reserves shares. Short selling and self-trades are blocked. The account shows realized and unrealized P&L at average cost.

## UI

Live candles (one per second) with your resting orders drawn as dashed lines and your fills as markers. Also: order book depth (click a price to fill the order form), the trade tape, the account panel, open orders with cancel, fills, and order history. Controls let you pause, step one tick, change volatility and reset.

## Files

| File | Purpose |
|---|---|
| `src/engine.js` | Matching engine, price simulation, account |
| `server.js` | HTTP API + Server-Sent Events stream |
| `public/` | Front end (`index.html`, `style.css`, `app.js`) |
| `test/engine.test.js` | Engine tests |

## API

| Method | Path | Body |
|---|---|---|
| GET | `/api/stream` | SSE, one snapshot per tick |
| GET | `/api/state` | |
| POST | `/api/orders` | `{ side: "buy"\|"sell", type: "limit"\|"market", price?, qty }` |
| DELETE | `/api/orders/:id` | |
| POST | `/api/orders/cancel-all` | |
| POST | `/api/control` | `{ action: "pause"\|"resume"\|"step"\|"reset", volatility? }` |
