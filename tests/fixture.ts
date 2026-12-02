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

// An infinite list in a panel: scrolling to its end loads 20 more items. Items past 20 exist only after scrolling.
// The page itself also scrolls; #log is a chat whose Send button scrolls it to its end.
// #side is a short panel with a scrollbar to drag; #notes scrolls on Page Down from the field in it; #closed is a
// panel that never shows; #clipped clips its content, so it can't scroll; #renaming changes its id once scrolled to its
// end, then grows. Clicking an item reports how far the feed was scrolled then.
const FEED = `<!doctype html><body style="height:3000px;margin:0">
<div id="log" style="height:60px;overflow:auto"><button id="send" style="display:block;height:40px" onclick="const l = document.getElementById('log'); setTimeout(() => (l.scrollTop = l.scrollHeight), 50)">Send</button><div style="height:300px">Log</div></div>
<div id="side" style="height:100px;width:200px;overflow-y:scroll"><div style="height:1000px">Side</div></div>
<div id="notes" style="height:80px;width:200px;overflow:auto"><input id="note" aria-label="Note"><div style="height:600px"></div></div>
<div id="closed" style="display:none;height:80px;overflow:auto"><div style="height:600px"></div></div>
<div id="feed" style="height:200px;width:300px;overflow:auto"></div>
<div id="clipped" style="height:60px;width:200px;overflow:clip"><div style="height:600px"></div></div>
<div id="renaming" style="height:60px;width:200px;overflow:auto"><div style="height:200px"></div></div>
<script>
const feed = document.getElementById('feed');
let n = 0, loading = false;
const more = () => {
  for (let i = 0; i < 20; i++) {
    const b = document.createElement('button');
    b.textContent = 'Item ' + ++n;
    b.style.cssText = 'display:block;height:40px;width:100%;margin:0;padding:0;border:0';
    b.addEventListener('click', () => (fetch('/api/clicked'), fetch('/api/feed-top?' + Math.round(feed.scrollTop))));
    feed.append(b);
  }
};
more();
const renaming = document.getElementById('renaming');
renaming.addEventListener('scroll', () => {
  if (renaming.id !== 'renaming' || renaming.scrollTop + renaming.clientHeight < renaming.scrollHeight - 5) return;
  renaming.id = 'renamed';
  setTimeout(() => renaming.firstElementChild.style.height = '1000px', 150);
});
feed.addEventListener('scroll', () => {
  if (loading || feed.scrollTop + feed.clientHeight < feed.scrollHeight - 5) return;
  loading = true;
  setTimeout(() => { more(); loading = false; }, 150);
});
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

// Adding to the basket works, but a moment later the page throws, like a broken analytics call.
const BASKET = `<!doctype html><h1>Basket</h1><button id="add">Add</button><p id="count">0 items</p>
<script>
document.getElementById('add').addEventListener('click', () => {
  document.getElementById('count').textContent = '1 item';
  setTimeout(() => { throw new TypeError('basket.total is undefined') }, 100);
});
</script>`

const NOISY = `<!doctype html><h1 id="title">Prices</h1>
<script>console.error('Could not load prices', 503)</script>`

/**
 * A search form. `version` 'renamed' changes every id, class and test id, as a redesign might, gives
 * the button an aria-label and adds a hidden copy of it; 'broken' also adds a second visible button
 * like it, so no backup is unique.
 */
const SEARCH = (version: 'recorded' | 'renamed' | 'broken'): string => {
  const v = version === 'recorded' ? 'a' : 'b'
  const button = (id: string): string =>
    `<button type="button" id="${id}" class="${version}-btn"${version === 'recorded' ? '' : ' aria-label="Run search"'}>Search now</button>`
  return `<!doctype html><h1>Search</h1>
<form class="${version}-form"><label for="q-${v}">Search</label><input id="q-${v}" class="${version}-input">
<label for="sort-${v}">Sort</label><select id="sort-${v}"><option value="new">Newest</option><option value="price">Price</option></select>
${button(`go-${v}`)}${version === 'broken' ? button('go-c') : ''}${version === 'recorded' ? '' : '<button type="button" hidden>Search now</button>'}</form>
<p id="out-${v}" role="status" aria-label="Results"></p>
<span id="count-${v}" data-testid="count-${v}" data-qa="result-count"></span>
<script>
const $ = (id) => document.getElementById(id);
const search = () => {
  fetch('/api/clicked');
  $('out-${v}').textContent = 'Found 3 for ' + $('q-${v}').value + ' by ' + $('sort-${v}').value;
  $('count-${v}').textContent = '3';
};
$('go-${v}').addEventListener('click', search);
document.querySelector('form').addEventListener('submit', (e) => (e.preventDefault(), search()));
</script>`
}

/**
 * Pages a redesign might leave: a custom (not native) combobox labelled "Sort" in place of a <select>;
 * that and another, native, "Sort" select; a hidden input, or a hidden text field, that took a text
 * field's test id; a "Search" textarea in place of a one-line field, or a disabled or inert one; and an icon-only "Save order" button.
 */
const COMBO = `<span id="sort-label">Sort</span><div role="combobox" aria-labelledby="sort-label" tabindex="0">Newest</div>`
const REDESIGNS: Record<string, string> = {
  '/combo': `<!doctype html>${COMBO}`,
  '/combo-and-select': `<!doctype html>${COMBO}<select aria-label="Sort"><option value="new">Newest</option><option value="price">Price</option></select>`,
  '/hidden-field': '<!doctype html><input type="hidden" data-qa="email"><input name="mail">',
  '/hidden-text': '<!doctype html><input data-qa="email" style="display:none"><input name="mail">',
  '/textarea': '<!doctype html><textarea aria-label="Search"></textarea>',
  '/disabled': '<!doctype html><input aria-label="Search" disabled>',
  '/inert': '<!doctype html><div inert><input aria-label="Search"></div>',
  // the second button's hidden image doesn't name it "Save order"
  '/icon': `<!doctype html><button onclick="fetch('/api/clicked')"><img alt="Save order" width="16" height="16"></button>
<button><img alt="Save order" hidden><svg width="16" height="16"></svg></button>`
}

/** Two steps, each with a "Next" button; the second appears a moment after the first is clicked, replacing it. */
const WIZARD = `<!doctype html><div id="step"><button id="next-1">Next</button></div>
<script>
document.getElementById('next-1').addEventListener('click', () => setTimeout(() => {
  document.getElementById('step').innerHTML = '<button id="next-2">Next</button>';
  document.getElementById('next-2').addEventListener('click', () => fetch('/api/clicked'));
}, 600));
</script>`

// Settles 800 ms after loading, so checks on its state have to wait for it.
const STATE = `<!doctype html><h1>Basket</h1>
<button id="save" data-qa="save" disabled>Save</button>
<a id="next" href="/page/2" title="Next  sales">Next</a>
<ul id="items"><li class="item">Eggs</li><li class="item">Milk</li></ul>
<p id="toast" data-qa="toast" hidden>Saved</p>
<p id="spinner">Loading…</p>
<script>
setTimeout(() => {
  document.getElementById('save').disabled = false;
  document.getElementById('spinner').remove();
  document.getElementById('toast').hidden = false;
  document.getElementById('items').insertAdjacentHTML('beforeend', '<li class="item">Bread</li>');
}, 800);
</script>`
// Each button asks something through a dialog; with dialogs off, it acts without asking.
const DIALOGS = (on: boolean): string => `<!doctype html><h1>Mug</h1>
<button id="del">Delete</button><button id="rename">Rename</button><button id="greet">Greet</button><button id="wipe">Wipe</button><button id="sell">Sell</button>
<input id="code" placeholder="Two-letter code">
<p id="log"></p>
<script>
const on = ${on};
// Asks before the click reaches the document, as some sites do from window listeners.
window.addEventListener('click', (e) => e.target.id === 'wipe' && log(!on || confirm('Wipe the mug?') ? 'wiped' : 'spared'), true);
document.getElementById('code').addEventListener('input', (e) => on && e.target.value.length > 2 && alert('Two letters only'));
const log = (t) => (document.getElementById('log').textContent += t + ';');
document.getElementById('del').addEventListener('click', () => {
  const del = !on || confirm('Delete the mug?');
  if (del) fetch('/api/clicked');
  log(del ? 'deleted' : 'kept');
});
document.getElementById('rename').addEventListener('click', () => {
  const name = on ? prompt('New name?', 'Mug') : 'Cup';
  log(name === null ? 'unnamed' : 'named ' + name);
});
document.getElementById('sell').addEventListener('click', () => on && confirm('Sell the mug?') && alert('Sold'));
document.getElementById('greet').addEventListener('click', () => {
  if (on) alert('Hello!');
  log('greeted');
});
</script>`

// A popup whose Close button asks first: OK closes it, Cancel keeps it; the opener shows which.
// Another popup asks the moment it opens.
const ASKER = `<!doctype html><h1>Asker</h1><button id="open" onclick="window.open('/asks', 'asks', 'width=400,height=400')">Open</button>
<button id="open-now" onclick="window.open('/asks-now', 'asks-now', 'width=400,height=400')">Open now</button><p id="got"></p>`
const ASKS_NOW = `<!doctype html><h1>Asks now</h1>
<script>opener.document.getElementById('got').textContent += confirm('Stay?') ? 'stayed;' : 'left;'</script>`
const ASKS = `<!doctype html><h1>Asks</h1><button id="close">Close</button>
<script>
document.getElementById('close').addEventListener('click', () => {
  const ok = confirm('Close the popup?');
  opener.document.getElementById('got').textContent += ok ? 'closed;' : 'kept;';
  if (ok) window.close();
});
</script>`

// Leaving asks to confirm (beforeunload); the next page asks something as it opens.
const LEAVE = `<!doctype html><h1>Basket</h1><a id="go" href="/welcome">Go on</a>
<script>addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = '' })</script>`
const WELCOME = `<!doctype html><h1>Welcome</h1><p id="answer"></p>
<script>document.getElementById('answer').textContent = confirm('Stay signed in?') ? 'stays' : 'leaves'</script>`

// The file input is hidden behind a label, as styled upload buttons usually are.
const UPLOAD = `<!doctype html><h1>Send documents</h1>
<form method="post" enctype="multipart/form-data" action="/upload">
  <label for="docs" class="button">Choose files</label>
  <input type="file" id="docs" name="docs" multiple style="display:none">
  <button type="submit">Send</button>
</form>`

/**
 * The upload form after a redesign: the file input is shown and renamed, and only its test id stays; or
 * the test id moved to a text field, which an upload mustn't take for its file input.
 */
const UPLOAD_REDESIGNS: Record<string, string> = {
  '/upload-redesign': `<!doctype html><form method="post" enctype="multipart/form-data" action="/upload">
  <input type="file" id="documents" name="docs" data-qa="docs"><button type="submit">Send</button></form>`,
  '/upload-wrong': `<!doctype html><form method="post" enctype="multipart/form-data" action="/upload">
  <input id="note" name="note" data-qa="docs"><button type="submit">Send</button></form>`
}
// Signing in happens in a popup that closes itself; terms open in a new tab.
const ACCOUNT = `<!doctype html><h1>Account</h1>
<button id="signin" onclick="window.open('/signin', 'signin', 'width=500,height=500')">Sign in</button>
<p id="who">Signed out</p>
<a id="terms" href="/shop" target="_blank">Terms</a>
<a id="select" href="/shop" onclick="event.preventDefault(); this.textContent = 'Selected'">Select</a>`

const SIGNIN = `<!doctype html><h1>Sign in</h1>
<input id="name"><button id="done">Continue</button>
<script>
document.getElementById('done').addEventListener('click', async () => {
  const name = document.getElementById('name').value;
  await fetch('/api/signin?name=' + encodeURIComponent(name));
  opener.document.getElementById('who').textContent = 'Signed in as ' + name;
  window.close();
});
</script>`

// Drags a replay must reproduce:
// - an HTML5 drag (egg into the basket) and one built on pointer events like a drag library's (hen into the coop);
// - a list that reorders while an item is dragged over it;
// - a card on a board, dragged by its grip, which raises the card; the board shows a "Drop here" overlay during the
//   drag, and the card lands where it's let go (in tenths of the board's width), even past the stone;
// - a stack that puts a marker at its start when an item is pressed, which a replay won't find before pressing;
// - a tile that cancels its native drag, handles the pointer itself and changes nothing until a moment after it's let
//   go over the tray, and then only the tray's text;
// - a peg whose hole is hidden until the peg is pressed, when a veil also covers the page.
const DRAG = `<!doctype html><body style="margin:0;font:16px sans-serif;user-select:none">
<div id="egg" draggable="true" style="position:absolute;left:40px;top:40px;width:120px;height:60px;background:#fde68a">Egg</div>
<div id="basket" style="position:absolute;left:400px;top:40px;width:200px;height:120px;background:#d9f99d">Basket</div>
<div id="hen" style="position:absolute;left:40px;top:300px;width:120px;height:60px;background:#fecaca;touch-action:none">Hen</div>
<div id="coop" style="position:absolute;left:400px;top:300px;width:200px;height:120px;background:#bfdbfe">Coop</div>
<ul id="list" style="position:absolute;left:700px;top:40px;width:160px;margin:0;padding:0;list-style:none">
<li draggable="true" style="height:40px;margin-bottom:4px;background:#e5e7eb">One</li>
<li draggable="true" style="height:40px;margin-bottom:4px;background:#e5e7eb">Two</li>
<li draggable="true" style="height:40px;margin-bottom:4px;background:#e5e7eb">Three</li>
</ul>
<ul id="stack" style="position:absolute;left:620px;top:180px;width:70px;margin:0;padding:0;list-style:none">
<li draggable="true" style="height:30px;margin-bottom:4px;background:#fef3c7">A</li>
<li draggable="true" style="height:30px;margin-bottom:4px;background:#fef3c7">B</li>
<li draggable="true" style="height:30px;margin-bottom:4px;background:#fef3c7">C</li>
</ul>
<div id="tile" draggable="true" style="position:absolute;left:700px;top:200px;width:60px;height:40px;background:#fed7aa">Tile</div>
<div id="tray" style="position:absolute;left:700px;top:280px;width:90px;height:80px;background:#e0f2fe;user-select:text">Tray</div>
<div id="peg" style="position:absolute;left:480px;top:440px;width:40px;height:40px;background:#fca5a5;touch-action:none">Peg</div>
<div id="hole" style="position:absolute;left:680px;top:440px;width:60px;height:60px;background:#d1d5db;display:none">Hole</div>
<div id="board" style="position:absolute;left:40px;top:440px;width:400px;height:80px;background:#f3f4f6">
<div id="stone" style="position:absolute;left:150px;top:10px;width:60px;height:60px;background:#a8a29e">Stone</div>
<div id="card" role="listitem" style="position:absolute;left:0;top:10px;width:80px;height:40px;border:10px solid #7c3aed;background:#ddd6fe;touch-action:none"><span class="grip" role="button" style="position:absolute;left:0;top:0;width:16px;height:16px;background:#6b7280"></span>Card</div>
</div>
<script>
const egg = document.getElementById('egg'), basket = document.getElementById('basket');
egg.addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'egg'));
basket.addEventListener('dragover', (e) => e.preventDefault());
basket.addEventListener('drop', (e) => {
  e.preventDefault();
  const what = e.dataTransfer.getData('text/plain');
  basket.textContent = 'Basket: ' + what;
  fetch('/api/drop?' + what + '=basket');
});
const list = document.getElementById('list');
let dragged = null;
list.addEventListener('dragstart', (e) => {
  dragged = e.target;
  e.dataTransfer.setData('text/plain', 'item');
});
list.addEventListener('dragover', (e) => {
  e.preventDefault();
  const over = e.target.closest('li');
  if (!over || over === dragged) return;
  const down = !!(dragged.compareDocumentPosition(over) & Node.DOCUMENT_POSITION_FOLLOWING);
  down ? over.after(dragged) : over.before(dragged);
});
list.addEventListener('drop', (e) => {
  e.preventDefault();
  fetch('/api/drop?order=' + [...list.children].map((li) => li.textContent).join(','));
});
const hen = document.getElementById('hen'), coop = document.getElementById('coop');
let start = null;
hen.addEventListener('pointerdown', (e) => {
  start = { x: e.clientX, y: e.clientY };
  hen.setPointerCapture(e.pointerId);
});
hen.addEventListener('pointermove', (e) => {
  if (start) hen.style.transform = 'translate(' + (e.clientX - start.x) + 'px,' + (e.clientY - start.y) + 'px)';
});
hen.addEventListener('pointerup', (e) => {
  start = null;
  hen.style.transform = '';
  const over = document.elementsFromPoint(e.clientX, e.clientY).find((el) => el !== hen);
  if (over === coop) {
    coop.textContent = 'Coop: hen';
    fetch('/api/drop?hen=coop');
  }
});
const stack = document.getElementById('stack');
let lifted = null;
stack.addEventListener('pointerdown', () =>
  stack.insertAdjacentHTML('afterbegin', '<li class="marker" style="position:absolute;left:-12px;width:8px;height:8px;background:#f59e0b"></li>')
);
stack.addEventListener('dragstart', (e) => {
  lifted = e.target;
  e.dataTransfer.setData('text/plain', 'item');
});
stack.addEventListener('dragover', (e) => e.preventDefault());
stack.addEventListener('drop', (e) => {
  e.preventDefault();
  stack.querySelector('.marker').remove();
  fetch('/api/drop?stack=' + lifted.textContent + '-' + e.target.closest('li').textContent);
});
const tile = document.getElementById('tile'), tray = document.getElementById('tray');
let holding = false;
tile.addEventListener('dragstart', (e) => e.preventDefault());
tile.addEventListener('pointerdown', () => (holding = true));
document.addEventListener('pointerup', (e) => {
  if (!holding) return;
  holding = false;
  if (document.elementFromPoint(e.clientX, e.clientY) === tray) {
    // a moment later, in the text that's there
    setTimeout(() => {
      tray.firstChild.data = 'Tray: tile';
      fetch('/api/drop?tile=tray');
    }, 25);
  }
});
const peg = document.getElementById('peg'), hole = document.getElementById('hole');
let pegFrom = null;
peg.addEventListener('pointerdown', (e) => {
  e.preventDefault(); // as drag libraries do, so the press doesn't change what's selected
  pegFrom = { x: e.clientX, y: e.clientY };
  peg.setPointerCapture(e.pointerId);
  hole.style.display = 'block';
  document.body.insertAdjacentHTML('beforeend', '<div id="veil" style="position:fixed;inset:0;background:rgba(0,0,0,.05)"></div>');
});
peg.addEventListener('pointermove', (e) => {
  if (pegFrom) peg.style.transform = 'translate(' + (e.clientX - pegFrom.x) + 'px,' + (e.clientY - pegFrom.y) + 'px)';
});
peg.addEventListener('pointerup', (e) => {
  pegFrom = null;
  peg.style.transform = '';
  document.getElementById('veil').remove();
  if (document.elementsFromPoint(e.clientX, e.clientY).includes(hole)) fetch('/api/drop?peg=hole');
  hole.style.display = 'none';
});
const board = document.getElementById('board'), card = document.getElementById('card');
let grab = null;
card.querySelector('.grip').addEventListener('pointerdown', (e) => {
  grab = { x: e.clientX, y: e.clientY };
  card.setPointerCapture(e.pointerId);
  board.insertAdjacentHTML('beforeend', '<div id="overlay" style="position:absolute;inset:0;background:rgba(0,0,0,.1);z-index:1">Drop here</div>');
});
card.addEventListener('pointermove', (e) => {
  if (grab) card.style.transform = 'translate(' + (e.clientX - grab.x) + 'px,' + (e.clientY - grab.y) + 'px)';
});
card.addEventListener('pointerup', (e) => {
  if (!grab) return;
  grab = null;
  card.style.transform = '';
  document.getElementById('overlay').remove();
  const r = board.getBoundingClientRect();
  const tenths = Math.round((10 * (e.clientX - r.left)) / r.width);
  card.style.left = tenths * 30 + 'px';
  fetch('/api/drop?card=' + tenths);
});
</script>
</body>`

/**
 * Small site for recording tests. Records each submitted order and each click of a /slow, /hover or /feed button.
 * /shop sells an item at `price`; /checkout shows `checkoutTotal`, or the price when it's unset.
 */
export async function startFixture(): Promise<{
  url: string
  orders: string[]
  /** How far /feed was scrolled when each of its items was clicked. */
  feedTops: number[]
  clicks: number
  price: string
  checkoutTotal?: string
  /** When set, every login is rejected. */
  loginBroken: boolean
  /** How many of the next requests for /flaky fail to load, like a flaky server. */
  dropFlaky: number
  /** Which version of /search is served. */
  search: 'recorded' | 'renamed' | 'broken'
  /** Raw multipart bodies posted to /upload. */
  uploads: string[]
  /** What /drag dropped where, such as egg=basket. */
  drops: string[]
  /** Names signed in with in the /popup sign-in window. */
  signins: string[]
  /** When set, /dialogs acts without showing its dialogs. */
  dialogsOff: boolean
  close(): Promise<void>
}> {
  const orders: string[] = []
  const feedTops: number[] = []
  const uploads: string[] = []
  const drops: string[] = []
  const state: {
    clicks: number
    price: string
    checkoutTotal?: string
    loginBroken: boolean
    dropFlaky: number
    search: 'recorded' | 'renamed' | 'broken'
    signins: string[]
    dialogsOff: boolean
  } = {
    clicks: 0,
    signins: [],
    price: '£100.00',
    loginBroken: false,
    dropFlaky: 0,
    search: 'recorded',
    dialogsOff: false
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
    if (req.url?.startsWith('/fetch-later?ms=')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(`<!doctype html><script>setTimeout(() => fetch('/api/stock'), ${Number(req.url.slice('/fetch-later?ms='.length))})</script>`)
    }
    if (req.url?.startsWith('/late?ms=')) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(LATE(Number(req.url.slice('/late?ms='.length))))
    }
    if (req.url === '/popup' || req.url === '/signin') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(req.url === '/popup' ? ACCOUNT : SIGNIN)
    }
    // A window that hands off to another and closes itself, as some sign-in flows do.
    if (req.url?.startsWith('/handoff')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(
        req.url === '/handoff'
          ? `<button id="go" onclick="window.open('/handoff-a')">Go</button>`
          : req.url === '/handoff-a'
            ? `<script>window.open('/handoff-b'); setTimeout(() => window.close(), 50)</script>`
            : '<h1 id="b">Handed off</h1>'
      )
    }
    if (req.url?.startsWith('/api/signin')) {
      state.signins.push(new URL(req.url, 'http://x').searchParams.get('name') ?? '')
      return res.end('ok')
    }
    if (req.url === '/login' || req.url === '/account') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(req.url === '/login' ? LOGIN : '<!doctype html><h1 id="welcome">Welcome back</h1>')
    }
    if (req.url === '/wizard' || (req.url ?? '') in REDESIGNS) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(req.url === '/wizard' ? WIZARD : REDESIGNS[req.url!])
    }
    if (req.url === '/leave' || req.url === '/welcome') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(req.url === '/leave' ? LEAVE : WELCOME)
    }
    if (req.url === '/asker' || req.url === '/asks' || req.url === '/asks-now') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(req.url === '/asker' ? ASKER : req.url === '/asks' ? ASKS : ASKS_NOW)
    }
    if (req.url === '/dialogs') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(DIALOGS(!state.dialogsOff))
    }
    if (req.url === '/search') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(SEARCH(state.search))
    }
    if (req.url === '/api/login') {
      req.resume()
      return setTimeout(() => res.writeHead(state.loginBroken ? 401 : 200).end(), 400)
    }
    if (req.url === '/shop' || req.url === '/checkout') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(req.url === '/shop' ? SHOP(state.price) : CHECKOUT(state.checkoutTotal ?? state.price))
    }
    if (req.url === '/basket' || req.url === '/noisy') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(req.url === '/basket' ? BASKET : NOISY)
    }
    if (req.url === '/state') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(STATE)
    }
    if (req.url === '/feed-later') {
      // Moves on to /feed a moment after loading, as a sign-in redirect does.
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(`<!doctype html><p>One moment</p><script>setTimeout(() => (location.href = '/feed'), 400)</script>`)
    }
    if (req.url === '/slow' || req.url === '/hover' || req.url === '/feed') {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(req.url === '/slow' ? SLOW : req.url === '/hover' ? HOVER : FEED)
    }
    if (req.url === '/drag') {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(DRAG)
    }
    if (req.url?.startsWith('/api/drop?')) {
      drops.push(req.url.slice('/api/drop?'.length))
      return res.end('ok')
    }
    if (req.url === '/api/clicked') {
      state.clicks++
      return res.end('ok')
    }
    if (req.url?.startsWith('/api/feed-top?')) {
      feedTops.push(Number(req.url.slice('/api/feed-top?'.length)))
      return res.end('ok')
    }
    if (req.url === '/api/stock') {
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=abc' })
      return res.end(JSON.stringify({ inStock: true }))
    }
    if (req.url && UPLOAD_REDESIGNS[req.url]) {
      res.writeHead(200, { 'content-type': 'text/html' })
      return res.end(UPLOAD_REDESIGNS[req.url])
    }
    if (req.url === '/upload') {
      if (req.method !== 'POST') {
        res.writeHead(200, { 'content-type': 'text/html' })
        return res.end(UPLOAD)
      }
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c))
      req.on('end', () => {
        uploads.push(Buffer.concat(chunks).toString('latin1'))
        res.writeHead(200, { 'content-type': 'text/html' })
        res.end('<!doctype html><h1 id="sent">Sent</h1>')
      })
      return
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
    feedTops,
    uploads,
    drops,
    get clicks() {
      return state.clicks
    },
    signins: state.signins,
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
    get search() {
      return state.search
    },
    set search(v) {
      state.search = v
    },
    get dialogsOff() {
      return state.dialogsOff
    },
    set dialogsOff(v) {
      state.dialogsOff = v
    },
    close: () => new Promise((r) => server.close(() => r()))
  }
}
