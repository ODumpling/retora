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

/** Small site for recording tests. Records each submitted order and each /slow button click. */
export async function startFixture(): Promise<{ url: string; orders: string[]; clicks: number; close(): Promise<void> }> {
  const orders: string[] = []
  const state = { clicks: 0 }
  const server: Server = createServer((req, res) => {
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
    close: () => new Promise((r) => server.close(() => r()))
  }
}
