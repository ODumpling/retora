import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'

const FORM = `<!doctype html><html><body>
<h1>Order</h1>
<form id="order" method="post" action="/submit">
  <input name="customer" placeholder="Name">
  <input name="pin" type="password">
  <select name="size"><option value="s">Small</option><option value="l">Large</option></select>
  <label><input type="checkbox" name="gift" value="yes"> Gift wrap</label>
  <div class="actions"><button type="button" class="ping">Check stock</button><button type="submit">Place order</button></div>
</form>
<p id="stock"></p>
<script>
document.querySelector('.ping').addEventListener('click', async () => {
  const r = await fetch('/api/stock', { headers: { Authorization: 'Bearer secret-token' } });
  document.getElementById('stock').textContent = (await r.json()).inStock ? 'In stock' : 'Sold out';
});
</script>
</body></html>`

const SLOW = `<!doctype html><button id="go" disabled>Go</button>
<script>
setTimeout(() => (document.getElementById('go').disabled = false), 800);
document.getElementById('go').addEventListener('click', () => fetch('/api/clicked'));
</script>`

const HOVER = `<!doctype html><button id="go" style="margin:40px">Go</button>
<script>
const go = document.getElementById('go');
go.addEventListener('mouseenter', () => {
  const cover = document.createElement('div');
  cover.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.2)';
  document.body.append(cover);
  setTimeout(() => cover.remove(), 500);
}, { once: true });
go.addEventListener('click', () => fetch('/api/clicked'));
</script>`

const SHOP = (price: string): string => `<!doctype html><h1>Blue mug</h1>
<p class="price">Price: <span id="price">${price}</span></p>
<a id="buy" href="/checkout">Buy now</a>`

const CHECKOUT = (total: string): string => `<!doctype html><h1>Checkout</h1>
<p id="total"></p>
<script>setTimeout(() => (document.getElementById('total').textContent = 'Total: ${total}'), 300)</script>`

// The error arrives a moment after submitting, like a real login request.
const LOGIN = `<!doctype html><h1>Sign in</h1>
<form id="login"><input name="email" type="email"><input name="password" type="password"><button type="submit">Sign in</button></form>
<p id="msg" role="alert"></p>
<script>
document.getElementById('login').addEventListener('submit', async (e) => {
  e.preventDefault();
  const r = await fetch('/api/login', { method: 'POST', body: new FormData(e.target) });
  if (r.ok) location.href = '/account';
  else document.getElementById('msg').textContent = 'Wrong email or password';
});
</script>`

// #late shows "Ready" `ms` after the page loads.
const LATE = (ms: number): string => `<!doctype html><p id="late"></p>
<script>setTimeout(() => (document.getElementById('late').textContent = 'Ready'), ${ms})</script>`

/**
 * Small site for recording tests. Records each submitted order and each /slow button click.
 * /shop sells an item at `price`; /checkout shows `checkoutTotal`, or the price when it's unset.
 */
export async function startFixture(): Promise<{
  url: string
  orders: string[]
  clicks: number
  price: string
  checkoutTotal?: string
  /** When set, every login is rejected. */
  loginBroken: boolean
  /** How many of the next requests for /flaky fail to load, like a flaky server. */
  dropFlaky: number
  close(): Promise<void>
}> {
  const orders: string[] = []
  const state: { clicks: number; price: string; checkoutTotal?: string; loginBroken: boolean; dropFlaky: number } = {
    clicks: 0,
    price: '£100.00',
    loginBroken: false,
    dropFlaky: 0
  }
  const server: Server = createServer((req, res) => {
    if (req.url === '/flaky') {
      if (state.dropFlaky > 0) {
        // Sent on to a closed port, so the navigation fails; Chrome doesn't retry that itself.
        state.dropFlaky--
        return res.writeHead(302, { location: 'http://127.0.0.1:9/' }).end()
      }
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end('<!doctype html><h1 id="flaky">Up</h1>')
    }
    if (req.url?.startsWith('/late?ms=')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(LATE(Number(req.url.slice('/late?ms='.length))))
    }
    if (req.url === '/login' || req.url === '/account') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(req.url === '/login' ? LOGIN : '<!doctype html><h1 id="welcome">Welcome back</h1>')
    }
    if (req.url === '/api/login') {
      req.resume()
      return setTimeout(() => res.writeHead(state.loginBroken ? 401 : 200).end(), 400)
    }
    if (req.url === '/shop' || req.url === '/checkout') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(req.url === '/shop' ? SHOP(state.price) : CHECKOUT(state.checkoutTotal ?? state.price))
    }
    if (req.url === '/slow' || req.url === '/hover') {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(req.url === '/slow' ? SLOW : HOVER)
    }
    if (req.url === '/api/clicked') {
      state.clicks++
      return res.end('ok')
    }
    if (req.url === '/api/stock') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=abc' })
      return res.end(JSON.stringify({ inStock: true }))
    }
    if (req.url === '/submit' && req.method === 'POST') {
      let body = ''
      req.on('data', (c) => (body += c))
      req.on('end', () => {
        orders.push(body)
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<!doctype html><h1 id="done">Thanks</h1>')
      })
      return
    }
    res.writeHead(200, { 'content-type': 'text/html' })
    res.end(FORM)
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const { port } = server.address() as AddressInfo
  return {
    url: `http://127.0.0.1:${port}/`,
    orders,
    get clicks() {
      return state.clicks
    },
    get price() {
      return state.price
    },
    set price(v) {
      state.price = v
    },
    get checkoutTotal() {
      return state.checkoutTotal
    },
    set checkoutTotal(v) {
      state.checkoutTotal = v
    },
    get loginBroken() {
      return state.loginBroken
    },
    set loginBroken(v) {
      state.loginBroken = v
    },
    get dropFlaky() {
      return state.dropFlaky
    },
    set dropFlaky(v) {
      state.dropFlaky = v
    },
    close: () => new Promise((r) => server.close(() => r()))
  }
}
