// Renders the real popup bundle in jsdom against a stub worker, so the UI layer
// is exercised without a browser: rows, tabs, screens and the design tokens.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'

const POPUP_CODE = readFileSync(new URL('../dist/popup.js', import.meta.url), 'utf8')
const POPUP_HTML = readFileSync(new URL('../dist/popup.html', import.meta.url), 'utf8')
const CSS = readFileSync(new URL('../dist/ui.css', import.meta.url), 'utf8')

const HISTORY = [
  { txid: 'b'.repeat(64), coinId: 'BTC', symbol: 'BTC', network: 'Bitcoin', explorer: 'https://mempool.space', to: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', amountFormatted: '0.5', at: '2026-12-07T10:00:00.000Z' },
]
const WALLETS = [{ id: 'w1', name: 'Main', created: '2026-01-01T00:00:00Z', address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94' }]
const COINS = [
  { id: 'BTC', name: 'Bitcoin', symbol: 'BTC', network: 'Bitcoin', decimals: 8, kind: 'utxo', explorer: 'https://mempool.space', address: 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu', path: "m/84'/0'/0'/0/0" },
  { id: 'ETH', name: 'Ethereum', symbol: 'ETH', network: 'Ethereum', decimals: 18, kind: 'evm', explorer: 'https://etherscan.io', address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94', path: "m/44'/60'/0'/0/0" },
  { id: 'ETH_BASE', name: 'Ethereum (Base)', symbol: 'ETH', network: 'Base', decimals: 18, kind: 'evm', explorer: 'https://basescan.org', address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94', path: "m/44'/60'/0'/0/0" },
  { id: 'BNB', name: 'BNB Smart Chain', symbol: 'BNB', network: 'BNB Chain', decimals: 18, kind: 'evm', explorer: 'https://bscscan.com', address: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94', path: "m/44'/60'/0'/0/0" },
  { id: 'SOL', name: 'Solana', symbol: 'SOL', network: 'Solana', decimals: 9, kind: 'sol', explorer: 'https://solscan.io', address: 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk', path: "m/44'/501'/0'/0'" },
  { id: 'LTC', name: 'Litecoin', symbol: 'LTC', network: 'Litecoin', decimals: 8, kind: 'utxo', explorer: 'https://litecoinspace.org', address: 'ltc1qjmxnz78nmc8nq77wuxh25n2es7rzm5c2rkk4wh', path: "m/84'/2'/0'/0/0" },
]

const BTC_ADDR = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const EVM_ADDR = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
const SOL_ADDR = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'

// What the background's chain-history command answers: rows from four coins,
// three addresses, one still pending and one Solana row with no amount at all.
// Base and BNB both came back unreadable, and for completely different reasons.
const CHAIN_HISTORY = {
  ok: true,
  items: [
    {
      coinId: 'BTC', symbol: 'BTC', network: 'Bitcoin', explorer: 'https://mempool.space',
      txid: 'c'.repeat(64), url: `https://mempool.space/tx/${'c'.repeat(64)}`,
      address: BTC_ADDR, direction: 'in', amountFormatted: '0.25', at: '2026-12-07T09:03:00.000Z', status: 'confirmed',
    },
    {
      coinId: 'ETH', symbol: 'ETH', network: 'Ethereum', explorer: 'https://etherscan.io',
      txid: `0x${'d'.repeat(64)}`, url: `https://etherscan.io/tx/0x${'d'.repeat(64)}`,
      address: EVM_ADDR, direction: 'out', amountFormatted: '0.0015', at: '2026-12-07T08:40:00.000Z', status: 'confirmed',
    },
    {
      coinId: 'ETH_BASE', symbol: 'ETH', network: 'Base', explorer: 'https://basescan.org',
      txid: `0x${'e'.repeat(64)}`, url: `https://basescan.org/tx/0x${'e'.repeat(64)}`,
      address: EVM_ADDR, direction: 'out', amountFormatted: '2', at: '2026-12-07T08:20:00.000Z', status: 'pending',
    },
    {
      coinId: 'SOL', symbol: 'SOL', network: 'Solana', explorer: 'https://solscan.io',
      txid: 'SigSolanaSignatureForTheHistoryRow0000000000', url: 'https://solscan.io/tx/SigSolanaSignatureForTheHistoryRow0000000000',
      address: SOL_ADDR, direction: 'out', amountFormatted: '', at: '2026-12-07T08:00:00.000Z', status: 'confirmed',
    },
    {
      coinId: 'SOL', symbol: 'SOL', network: 'Solana', explorer: 'https://solscan.io',
      txid: 'SigSolanaSignatureThatReverted000000000000', url: 'https://solscan.io/tx/SigSolanaSignatureThatReverted000000000000',
      address: SOL_ADDR, direction: 'out', amountFormatted: '', at: '2026-12-06T22:00:00.000Z', status: 'failed',
    },
  ],
  sources: { BTC: 'ok', ETH: 'ok', ETH_BASE: 'error', BNB: 'error', SOL: 'ok', LTC: 'ok' },
}

function route(msg) {
  if (msg.kind !== 'wallet') return null
  switch (msg.action) {
    case 'status':
      if (statusOverride) return statusOverride
      return {
        wallets: WALLETS,
        activeId: 'w1',
        unlocked: true,
        address: WALLETS[0].address,
        chainId: 1,
        chains: [
          { id: 1, hex: '0x1', name: 'Ethereum', currency: 'ETH' },
          { id: 8453, hex: '0x2105', name: 'Base', currency: 'ETH' },
          { id: 42161, hex: '0xa4b1', name: 'Arbitrum One', currency: 'ETH' },
          { id: 10, hex: '0xa', name: 'Optimism', currency: 'ETH' },
          { id: 137, hex: '0x89', name: 'Polygon', currency: 'POL' },
          { id: 56, hex: '0x38', name: 'BNB Smart Chain', currency: 'BNB' },
        ],
        connections: { 'https://app.uniswap.org': { address: WALLETS[0].address, chainId: 1 } },
      }
    case 'coins':
      return { coins: COINS }
    case 'settings-get':
      return { settings: settingsOverride ?? { fiat: 'USD', showFiat: true, autoLockMinutes: 5, defaultCoin: 'BTC' } }
    case 'prices':
      return { ok: true, usd: { BTC: 60000, ETH: 3000, SOL: 150, LTC: 80, BNB: 600 }, fiat: 'USD', rate: 1 }
    case 'history':
      return { items: HISTORY }
    case 'chain-history':
      return historyOverride ?? CHAIN_HISTORY
    case 'coin-max':
      return { ok: true, raw: '100000000', formatted: '1', reserveFormatted: '0.0001' }
    case 'coin-fee-preview':
      return { ok: true, feeFormatted: '0.000021', symbol: 'BTC', approx: true }
    case 'rename':
      return {}
    case 'coin-balance':
      return { ok: true, confirmed: '100000000', display: msg.payload.coinId === 'BTC' ? '0.5' : '2.25', err: '' }
    default:
      return {}
  }
}

const openedUrls = []

function boot() {
  openedUrls.length = 0
  const dom = new JSDOM(POPUP_HTML, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://wallet.test' })
  const sent = []
  dom.window.chrome = {
    runtime: {
      // Chrome answers with a promise when no callback is passed, and Firefox only
      // speaks promises, so the popup now awaits. Support both shapes.
      sendMessage: (msg, cb) => {
        sent.push(msg)
        const result = route(msg)
        const reply = result === null ? { error: { message: 'unsupported' } } : { result }
        if (typeof cb === 'function') {
          setTimeout(() => cb(reply), 0)
          return undefined
        }
        return new Promise((resolve) => setTimeout(() => resolve(reply), 0))
      },
      onMessage: { addListener: () => {} },
      openOptionsPage: () => {},
    },
    tabs: { create: (opts) => openedUrls.push(opts.url) },
  }
  dom.window.eval(POPUP_CODE)
  return { dom, sent, openedUrls }
}

let statusOverride = null
let settingsOverride = null
let historyOverride = null

const tick = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

test('first run offers both ways in, with no tabs and no rows', async () => {
  statusOverride = { wallets: [], activeId: null, unlocked: false, address: null, chainId: 1, chains: [], connections: {} }
  try {
    const { dom } = boot()
    await tick(120)
    const doc = dom.window.document

    assert.match(doc.body.textContent, /Create a new wallet/)
    assert.match(doc.body.textContent, /Import a recovery phrase/)
    assert.equal(doc.querySelectorAll('.asset').length, 0, 'no asset rows before a wallet exists')
    assert.equal(doc.querySelectorAll('.tabbar').length, 0, 'no tab bar during onboarding')
  } finally {
    statusOverride = null
  }
})

test('a locked password wallet shows the password screen, not the wallet', async () => {
  statusOverride = { ...route({ kind: 'wallet', action: 'status' }), wallets: WALLETS, unlocked: false, activeId: 'w1' }
  try {
    const { dom } = boot()
    await tick(120)
    const doc = dom.window.document
    assert.ok(doc.querySelector('#pw'), 'password field present')
    assert.equal(doc.querySelectorAll('.asset').length, 0, 'assets must not render while locked')
  } finally {
    statusOverride = null
  }
})

test('the wallet screen renders the portfolio, six coin icons and four tabs', async () => {
  const { dom } = boot()
  await tick(120)
  const doc = dom.window.document

  // Wallet, History, Connect, Accounts: history sits next to the wallet view.
  assert.equal(doc.querySelectorAll('.tabbar .tab').length, 4, 'wallet / history / connect / accounts tabs')
  assert.equal(doc.querySelectorAll('.asset').length, 6, 'one row per coin')

  // Real brand artwork, not letters: every row's chip holds a branded <svg>.
  const BRAND_FILL = { BTC: '#F7931A', ETH: '#627EEA', Base: '#0052FF', BNB: '#0B0B0F', SOL: '#0B0B0F', LTC: '#BFBBBB' }
  const rows = [...doc.querySelectorAll('.asset')]
  assert.equal(rows.length, 6)
  for (const row of rows) {
    const label = row.querySelector('.meta .sym')?.textContent
    const shape = row.querySelector('.coin svg circle, .coin svg rect')
    assert.ok(shape, `${label} icon should carry its brand shape`)
    assert.equal(shape.getAttribute('fill'), BRAND_FILL[label], `${label} uses the right brand colour`)
    if (label !== 'Base') assert.ok(row.querySelector('.coin svg path'), `${label} icon has artwork`)
  }

  const labels = rows.map((r) => r.querySelector('.meta .sym')?.textContent)
  assert.deepEqual(labels, ['BTC', 'ETH', 'Base', 'BNB', 'SOL', 'LTC'])

  assert.match(doc.querySelector('.balance .amount')?.textContent ?? '', /USD/, 'portfolio total is priced')
  assert.equal(doc.querySelectorAll('.actions .pill').length, 0, 'no send/receive on the list screen')
})

test('Solana keeps its purple-to-green gradient and BNB its yellow diamond', async () => {
  const { dom } = boot()
  await tick(140)
  const doc = dom.window.document

  const row = (label) => [...doc.querySelectorAll('.asset')].find((r) => r.querySelector('.meta .sym')?.textContent === label)

  const sol = row('SOL').querySelector('.coin svg')
  assert.equal(sol.querySelector('circle').getAttribute('fill'), '#0B0B0F', 'the dark plate')
  const bars = sol.querySelector('g[fill]')
  assert.equal(bars.getAttribute('fill'), 'url(#sol-grad)', 'the bars are painted with the gradient')
  assert.equal(bars.querySelectorAll('path').length, 3, 'three bars, so each gets its own purple-to-green ramp')
  // jsdom lowercases CSS type selectors, so linearGradient is unqueryable here;
  // read the stops out of the markup the chip actually holds instead.
  const markup = sol.innerHTML
  assert.match(markup, /stop-color="#9945FF"/, 'the purple end of the gradient')
  assert.match(markup, /stop-color="#14F195"/, 'the green end of the gradient')

  const bnb = row('BNB').querySelector('.coin svg')
  assert.equal(bnb.querySelector('circle').getAttribute('fill'), '#0B0B0F', 'the dark plate')
  assert.equal(bnb.querySelector('path').getAttribute('fill'), '#F3BA2F', 'Binance yellow diamond')
})
test('selecting a coin opens its own view with receive, send and address', async () => {
  const { dom } = boot()
  await tick(120)
  const doc = dom.window.document

  const solRow = [...doc.querySelectorAll('.asset')].find((r) => r.querySelector('.meta .sym')?.textContent === 'SOL')
  solRow.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  assert.equal(doc.querySelector('.coin-hero .amount .sym')?.textContent, 'SOL', 'the coin view is for SOL')
  const pills = [...doc.querySelectorAll('.actions .pill')].map((p) => p.textContent.trim())
  assert.deepEqual(pills, ['Receive', 'Send'])
  assert.match(doc.body.textContent, /HAgk1/, 'the address is shown on the coin view')

  // Back returns to the list.
  doc.querySelector('.sheet-head .back').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)
  assert.equal(doc.querySelectorAll('.asset').length, 6, 'back returns to the portfolio list')
})

test('tabs navigate, and send is reachable from the coin view', async () => {
  const { dom } = boot()
  await tick(120)
  const doc = dom.window.document

  const connectTab = [...doc.querySelectorAll('.tabbar .tab')].find((t) => t.textContent.includes('Connect'))
  connectTab.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)
  assert.ok(doc.querySelector('.screen'), 'connect screen rendered')
  assert.match(doc.body.textContent, /Connected sites/)
  assert.match(doc.body.textContent, /app\.uniswap\.org/, 'the approved site is listed')

  const walletTab = [...doc.querySelectorAll('.tabbar .tab')].find((t) => t.textContent.includes('Wallet'))
  walletTab.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  const btcRow = [...doc.querySelectorAll('.asset')].find((r) => r.querySelector('.meta .sym')?.textContent === 'BTC')
  btcRow.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  const sendPill = [...doc.querySelectorAll('.actions .pill')].find((p) => p.textContent.includes('Send'))
  sendPill.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  assert.ok(doc.querySelector('#send-to'), 'recipient input exists')
  assert.ok(doc.querySelector('#send-amount'), 'amount input exists')
  assert.match(doc.body.textContent, /Review and send/)
})

test('accounts is a list that switches wallet on click, with no big add button', async () => {
  const { dom } = boot()
  await tick(120)
  const doc = dom.window.document

  const accountsTab = [...doc.querySelectorAll('.tabbar .tab')].find((t) => t.textContent.includes('Accounts'))
  accountsTab.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  const rows = [...doc.querySelectorAll('.item')]
  assert.equal(rows.length, 1, 'one row per wallet')
  assert.match(rows[0].textContent, /Main/)

  // Add is a small icon button in the section head, not an oval pill.
  const addBtn = doc.querySelector('.head .iconbtn')
  assert.ok(addBtn, 'add wallet is an icon button')
  assert.equal(doc.querySelectorAll('.pill').length, 0, 'no oval add-wallet button')

  // Clicking a non-active wallet sends the switch command.
  statusOverride = {
    ...route({ kind: 'wallet', action: 'status' }),
    wallets: [...WALLETS, { id: 'w2', name: 'Side', created: '2026-01-02T00:00:00Z', address: '0x1111111111111111111111111111111111111111' }],
    activeId: 'w1',
    unlocked: true,
  }
  const second = boot()
  await tick(120)
  const doc2 = second.dom.window.document
  ;[...doc2.querySelectorAll('.tabbar .tab')].find((t) => t.textContent.includes('Accounts'))
    .dispatchEvent(new second.dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  const sideRow = [...doc2.querySelectorAll('.item')].find((r) => r.textContent.includes('Side'))
  sideRow.querySelector('.row').dispatchEvent(new second.dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  const switched = second.sent.filter((m) => m.action === 'switch')
  assert.equal(switched.length, 1, 'selecting a wallet switches to it')
  assert.equal(switched[0].payload.id, 'w2')
  statusOverride = null
})

test('the gear opens settings inside the same popup, and saving writes through', async () => {
  const { dom, sent } = boot()
  await tick(120)
  const doc = dom.window.document

  const gear = doc.querySelector('.topbar-actions .iconbtn[title="Settings"]')
  assert.ok(gear, 'gear button exists in the header')
  gear.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  // Still the popup document — nothing was opened elsewhere.
  assert.ok(doc.querySelector('#set-fiat'), 'currency select rendered in the popup')
  const labels = [...doc.querySelectorAll('.section-title')].map((n) => n.textContent)
  for (const want of ['Display', 'Recovery phrases']) {
    assert.ok(labels.includes(want), `settings is missing the ${want} section`)
  }

  const select = doc.querySelector('#set-fiat')
  select.value = 'EUR'
  select.dispatchEvent(new dom.window.Event('change', { bubbles: true }))
  ;[...doc.querySelectorAll('button')]
    .find((b) => b.textContent === 'Save settings')
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(100)

  const saved = sent.filter((m) => m.action === 'settings-set')
  assert.equal(saved.length, 1, 'saving sends exactly one settings-set')
  assert.equal(saved[0].payload.fiat, 'EUR')

  // Back returns to the portfolio list, in the same view.
  doc.querySelector('.sheet-head .back').dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)
  assert.equal(doc.querySelectorAll('.asset').length, 6)
})


test('the design tokens hold the brief: dark, one mint accent, no purple, no gradients', () => {
  assert.match(CSS, /--bg:\s*#0c0c0e/, 'near-black background')
  assert.match(CSS, /--accent:\s*#3ddc97/, 'single mint accent')
  assert.equal(/linear-gradient|radial-gradient/i.test(CSS), false, 'no gradients')
  assert.equal(/purple|violet|indigo/i.test(CSS), false, 'no purple')

  // Hue-based, so a blue-brand token (#627eea) is not mistaken for purple.
  const hexes = [...CSS.matchAll(/#([0-9a-f]{6})\b/gi)].map((m) => m[1].toLowerCase())
  const purple = hexes.filter((hex) => {
    const [r, g, b] = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    const max = Math.max(r, g, b)
    const min = Math.min(r, g, b)
    const d = max - min
    if (d < 0.08) return false // grey: no hue to speak of
    let hue
    if (max === r) hue = 60 * (((g - b) / d) % 6)
    else if (max === g) hue = 60 * ((b - r) / d + 2)
    else hue = 60 * ((r - g) / d + 4)
    if (hue < 0) hue += 360
    return hue >= 255 && hue <= 330
  })
  assert.deepEqual(purple, [], `purple-ish colours found: ${purple.join(', ')}`)
})

test('the scrollbar is the accent pill on nothing, not the platform default', () => {
  assert.match(CSS, /::-webkit-scrollbar\s*\{[^}]*width:\s*8px/, 'a slim scrollbar gutter is declared')
  assert.match(CSS, /::-webkit-scrollbar-thumb\s*\{[^}]*background-color:\s*var\(--accent\)/, 'the thumb is the mint accent')
  assert.match(CSS, /::-webkit-scrollbar-thumb\s*\{[^}]*background-clip:\s*content-box/, 'the pill is inset, not full width')
  assert.match(CSS, /::-webkit-scrollbar-track[^{]*\{[^}]*background:\s*transparent/, 'the track carries no colour')

  // Setting the standard properties would switch Chrome off the pseudo-elements,
  // and those cannot draw a rounded, inset pill.
  assert.equal(/scrollbar-color\s*:/.test(CSS), false, 'scrollbar-color must stay unset')
  assert.equal(/scrollbar-width\s*:/.test(CSS), false, 'scrollbar-width must stay unset')
})

test('the coin list is one rounded group, not per-row pills', () => {
  // Middle rows must be square, or every row below the first shows a rounded
  // bottom mid-list.
  assert.match(CSS, /\.asset\s*\{[^}]*border-radius:\s*0\s*;/, 'rows default to square')
  assert.match(CSS, /\.asset:first-child\s*\{[^}]*border-radius:\s*var\(--r-md\)\s+var\(--r-md\)\s+0\s+0/, 'first row rounds its top')
  assert.match(CSS, /\.asset:last-child\s*\{[^}]*border-radius:\s*0\s+0\s+var\(--r-md\)\s+var\(--r-md\)/, 'last row rounds its bottom')
  assert.match(CSS, /\.asset:only-child\s*\{[^}]*border-radius:\s*var\(--r-md\)/, 'a lone row is fully round')

  // Separators belong between rows, never above the first.
  assert.match(CSS, /\.asset \+ \.asset\s*\{[^}]*box-shadow:\s*0 -1px/, 'the hairline sits on the following row')
})

test('the header copy button survives its own await', async () => {
  const { dom } = boot()
  await tick(120)
  const doc = dom.window.document

  const written = []
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => { written.push(text) } },
  })

  const button = doc.querySelector('.topbar-actions .iconbtn[title="Copy address"]')
  assert.ok(button, 'the copy icon is in the header')
  const before = button.querySelector('path')?.getAttribute('d')

  // The old handler read event.currentTarget after an await, where it is null.
  button.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(60)

  assert.equal(written.length, 1, 'the address reached the clipboard')
  assert.equal(written[0], WALLETS[0].address)
  const after = button.querySelector('path')?.getAttribute('d')
  assert.equal(after, 'M4 12.5l5 5L20 6.5', 'the icon acknowledges with a tick')
  assert.notEqual(after, before)
})

test('the coin view copy button acknowledges instead of throwing', async () => {
  const { dom } = boot()
  await tick(120)
  const doc = dom.window.document

  const written = []
  Object.defineProperty(dom.window.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text) => { written.push(text) } },
  })

  const btcRow = [...doc.querySelectorAll('.asset')].find((r) => r.querySelector('.meta .sym')?.textContent === 'BTC')
  btcRow.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  const copyBtn = doc.querySelector('.addr-pill button')
  assert.ok(copyBtn, 'the coin view offers a copy button')
  copyBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(60)

  assert.equal(written.length, 1)
  assert.equal(copyBtn.textContent, 'Copied')
})

/** Digits only, so the assertion holds whatever locale Intl picks for money. */
const digitsOf = (text) => String(text ?? '').replace(/[^\d]/g, '')

test('each coin row shows what the holding is worth', async () => {
  const { dom } = boot()
  await tick(160)
  const doc = dom.window.document

  const rowFor = (sym) => [...doc.querySelectorAll('.asset')].find((r) => r.querySelector('.meta .sym')?.textContent === sym)

  // Fixture: BTC holds 0.5 at 60,000; every other coin holds 2.25.
  assert.ok(digitsOf(rowFor('BTC').querySelector('.val .fiat')?.textContent).startsWith('30000'), '0.5 BTC must read as 30,000')
  assert.ok(digitsOf(rowFor('ETH').querySelector('.val .fiat')?.textContent).startsWith('6750'), '2.25 ETH at 3,000 must read as 6,750')
  assert.ok(digitsOf(rowFor('BNB').querySelector('.val .fiat')?.textContent).startsWith('1350'), '2.25 BNB at 600 must read as 1,350')
  assert.ok(digitsOf(rowFor('SOL').querySelector('.val .fiat')?.textContent).startsWith('337'), '2.25 SOL at 150 must read as 337.5')

  // And the total is the sum, not just one row.
  assert.ok(digitsOf(doc.querySelector('.balance .amount')?.textContent).startsWith('45367'), 'portfolio total sums every holding')
})

test('turning fiat off actually hides the values', async () => {
  settingsOverride = { fiat: 'USD', showFiat: false, autoLockMinutes: 5, defaultCoin: 'BTC' }
  try {
    const { dom } = boot()
    await tick(160)
    const doc = dom.window.document
    const btcRow = [...doc.querySelectorAll('.asset')].find((r) => r.querySelector('.meta .sym')?.textContent === 'BTC')

    assert.equal(btcRow.querySelector('.val .fiat')?.textContent ?? '', '', 'the row shows no money when the toggle is off')
    assert.equal(doc.querySelector('.balance .amount')?.textContent ?? '', '—', 'the portfolio total hides too')
  } finally {
    settingsOverride = null
  }
})


test('the About section has been removed', async () => {
  const { dom } = boot()
  await tick(140)
  const doc = dom.window.document

  doc.querySelector('.topbar-actions .iconbtn[title="Settings"]')
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  const titles = [...doc.querySelectorAll('.section-title')].map((n) => n.textContent)
  assert.equal(titles.includes('About'), false, 'no About section in settings')
  assert.equal(doc.body.textContent.includes('Solana path'), false)
})


test('the Base row draws the blue plate with a white square', async () => {
  const { dom } = boot()
  await tick(140)
  const doc = dom.window.document

  const baseRow = [...doc.querySelectorAll('.asset')].find((r) => r.querySelector('.meta .sym')?.textContent === 'Base')
  const chip = baseRow.querySelector('.coin')
  assert.equal(chip.classList.contains('square'), false, 'every mark is a disc, so the chip stays circular')

  const svg = chip.querySelector('svg')
  assert.equal(svg.querySelector('circle').getAttribute('fill'), '#0052FF', 'Base blue plate')
  assert.equal(svg.querySelectorAll('path').length, 0, 'no Ethereum facets on the Base row')

  const square = svg.querySelector('rect')
  assert.equal(square.getAttribute('fill'), '#FFF', 'the white square in the middle')
  assert.equal(square.getAttribute('width'), square.getAttribute('height'), 'it is square, not a bar')
  assert.ok(Number(square.getAttribute('width')) > 12, 'large enough to read at 34px')
})

test('the send sheet offers percentage shortcuts and a live fee estimate', async () => {
  const { dom } = boot()
  await tick(160)
  const doc = dom.window.document

  const btcRow = [...doc.querySelectorAll('.asset')].find((r) => r.querySelector('.meta .sym')?.textContent === 'BTC')
  btcRow.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(120)
  ;[...doc.querySelectorAll('.actions .pill')].find((p) => p.textContent.includes('Send'))
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(200)

  const chips = [...doc.querySelectorAll('.chips .chip')].map((c) => c.textContent)
  assert.deepEqual(chips, ['10%', '25%', '50%', '75%', 'All'], 'every shortcut is offered')

  ;[...doc.querySelectorAll('.chips .chip')].find((c) => c.textContent === '25%')
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(150)

  assert.equal(doc.querySelector('#send-amount')?.value, '0.25', '25% of 1 BTC fills the amount')
  // The fixture reports approx, so the row must wear the tilde: a nominal fee
  // (unfunded sender, or more than the coins cover) is still a fee, not a blank.
  assert.match(doc.querySelector('#fee-preview')?.textContent ?? '', /^~0\.000021 BTC$/, 'the fee is previewed before signing, marked nominal')
})

test('a sent transaction shows in history with an explorer link', async () => {
  const { dom, openedUrls } = boot()
  await tick(160)
  const doc = dom.window.document

  assert.match(doc.body.textContent, /Recent sends/, 'the history block is on the wallet screen')
  assert.match(doc.body.textContent, /0\.5 BTC/, 'it names the amount that went out')

  const view = [...doc.querySelectorAll('.list .item button')].find((b) => b.textContent === 'Explorer')
  assert.ok(view, 'the row offers an explorer link')
  view.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(40)

  assert.equal(openedUrls.length, 1, 'clicking opens exactly one tab')
  assert.match(openedUrls[0], /^https:\/\/mempool\.space\/tx\//, 'it points at the transaction')
})

test('the History tab lists every address the wallet owns, newest first', async () => {
  const { dom, openedUrls } = boot()
  await tick(160)
  const doc = dom.window.document

  // Wallet, History, Connect, Accounts — four tabs, in that order.
  const tabs = [...doc.querySelectorAll('.tabbar .tab')]
  assert.equal(tabs.length, 4)
  assert.deepEqual(tabs.map((t) => t.textContent.trim()), ['Wallet', 'History', 'Connect', 'Accounts'])

  tabs[1].dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(220)

  assert.equal(doc.querySelector('.tabbar .tab[aria-current="true"]')?.textContent.trim(), 'History', 'the History tab is the current one')
  assert.match(doc.body.textContent, /6 addresses watched/, 'every address in the wallet is watched')
  assert.match(doc.body.textContent, /5 transactions found/)

  const rows = [...doc.querySelectorAll('.list .item.tx')]
  assert.equal(rows.length, 5, 'one row per transaction, across every coin')
  const text = rows.map((r) => r.textContent)

  // Rows from more than one coin, each naming the address it came from.
  assert.match(text[0], /0\.25 BTC/)
  assert.match(text[0], /bc1qcr…/, 'the BTC row names the BTC address')
  assert.match(text[1], /0\.0015 ETH/)
  assert.match(text[1], /0x9858…/, 'the ETH row names the EVM address')
  assert.ok(text.some((t) => t.includes('HAgk14…')), 'the SOL row names the Solana address')

  // Direction is drawn, not implied.
  assert.equal(rows[0].querySelector('.tx-dir')?.classList.contains('in'), true, 'the incoming row reads as in')
  assert.equal(rows[1].querySelector('.tx-dir')?.classList.contains('out'), true, 'the outgoing row reads as out')

  // Pending is marked, and only where it is true.
  assert.match(text[2], /pending/i)
  assert.equal(/pending/i.test(text[0]), false, 'a confirmed row is not marked pending')

  // A reverted Solana signature is on-chain and final: it reads as failed, and
  // never as pending, or an old failure looks like it might still land.
  assert.match(text[4], /failed/i, 'the reverted row is marked failed')
  assert.equal(/pending/i.test(text[4]), false, 'a failed row is never called pending')
  assert.ok(rows[4].querySelector('.chip.failed'), 'it carries the failed chip')

  // Solana returns no amount; the row says so instead of inventing a zero.
  const solRow = rows.find((r) => r.textContent.includes('HAgk14…'))
  assert.match(solRow.textContent, /— SOL/)
  assert.equal(/\b0 SOL/.test(solRow.textContent), false, 'no invented zero amount')
  assert.match(solRow.textContent, /amount not reported/)

  // No coin badges under the list: every row already names its coin and the address
  // it came from, so the strip that used to sit here is gone entirely.
  assert.equal(doc.querySelector('.src-strip'), null, 'no source strip under the history list')
  assert.equal(doc.querySelector('.chip.cached'), null, 'and no cached badges either')
  assert.equal(doc.querySelector('.error'), null, 'a dead explorer is not shown as a wallet failure')

  // The explorer button opens that row's own transaction.
  const openBtn = rows[0].querySelector('button')
  assert.ok(openBtn, 'each row links to its explorer')
  openBtn.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(40)
  assert.deepEqual(openedUrls, [CHAIN_HISTORY.items[0].url], 'the BTC row opens the BTC transaction')
})

test('a wallet can be renamed from the accounts list', async () => {
  const { dom, sent } = boot()
  await tick(160)
  const doc = dom.window.document

  ;[...doc.querySelectorAll('.tabbar .tab')].find((t) => t.textContent.includes('Accounts'))
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(120)

  doc.querySelector('.iconbtn[title="Rename wallet"]')
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(80)

  const input = doc.querySelector('input[id^="rename-"]')
  assert.ok(input, 'an inline rename field opens')
  input.value = 'Savings'
  ;[...doc.querySelectorAll('button')].find((b) => b.textContent === 'Save')
    .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
  await tick(150)

  const renamed = sent.filter((m) => m.action === 'rename')
  assert.equal(renamed.length, 1, 'one rename command is sent')
  assert.equal(renamed[0].payload.name, 'Savings')
})

test('a coin that failed but has rows from before shows them as cached, not as unreachable', async () => {
  const savedAt = new Date(Date.now() - 2 * 3600 * 1000).toISOString()
  const baseTxid = `0x${'f'.repeat(64)}`

  // Base answered nothing this time (the challenge page's HTTP 403), and the one
  // Base row on screen came out of this wallet's own cache. Rows from before are
  // still rows: this is exactly the report — "couldn't reach the explorer" over a
  // list that could have shown them.
  historyOverride = {
    ok: true,
    items: [
      ...CHAIN_HISTORY.items.filter((i) => i.coinId !== 'ETH_BASE'),
      {
        coinId: 'ETH_BASE', symbol: 'ETH', network: 'Base', explorer: 'https://basescan.org',
        txid: baseTxid, url: `https://basescan.org/tx/${baseTxid}`,
        address: EVM_ADDR, direction: 'in', amountFormatted: '0.5', at: '2026-12-06T12:00:00.000Z', status: 'confirmed',
      },
    ],
    sources: { BTC: 'ok', ETH: 'ok', ETH_BASE: 'error', BNB: 'error', SOL: 'ok', LTC: 'ok' },
    reasons: { ETH_BASE: 'HTTP 403', BNB: 'no keyless public API for this chain' },
    cached: { ETH_BASE: savedAt },
  }

  try {
    const { dom } = boot()
    await tick(160)
    const doc = dom.window.document

    ;[...doc.querySelectorAll('.tabbar .tab')].find((t) => t.textContent.trim() === 'History')
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    await tick(220)

    // The badges are gone. The one fact worth keeping - that part of the list is
    // older than this refresh - lives in the summary line, with the age.
    assert.equal(doc.querySelector('.src-strip'), null, 'no coin badges under the list')
    assert.equal(doc.querySelector('.chip.cached'), null, 'the coin is not named in a badge')
    assert.match(doc.body.textContent, /some rows are cached \(2h ago\)/, 'the summary says how old they are')

    // The cached row is in the list and renders exactly like a fresh one.
    const rows = [...doc.querySelectorAll('.list .item.tx')]
    assert.equal(rows.length, 5, 'the cached row sits with the fresh ones')
    const baseRow = rows.find((r) => r.textContent.includes('0.5 ETH'))
    assert.ok(baseRow, 'the Base row from cache is shown')
    assert.equal(baseRow.getAttribute('title'), `Base · ${baseTxid}`, 'it is a normal row, address and all')
    assert.ok(baseRow.querySelector('button'), 'it still links to its explorer')
    assert.match(baseRow.textContent, /0x9858…/, 'it names the address it was fetched for')

    // And the summary admits that part of the list is older than the refresh.
    assert.match(doc.body.textContent, /5 transactions found · some rows are cached/)
    assert.equal(doc.querySelector('.error'), null, 'a cached coin is not a wallet failure')
  } finally {
    historyOverride = null
  }
})

test('a coin that fails with nothing cached is silent, not blamed', async () => {
  historyOverride = {
    ok: true,
    items: CHAIN_HISTORY.items.filter((i) => i.coinId !== 'ETH_BASE'),
    sources: { BTC: 'ok', ETH: 'ok', ETH_BASE: 'error', BNB: 'error', SOL: 'ok', LTC: 'ok' },
    reasons: { ETH_BASE: 'HTTP 403', BNB: 'no keyless public API for this chain' },
    cached: {},
  }

  try {
    const { dom } = boot()
    await tick(160)
    const doc = dom.window.document

    ;[...doc.querySelectorAll('.tabbar .tab')].find((t) => t.textContent.trim() === 'History')
      .dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }))
    await tick(220)

    // The two sentences the reader used to get - "couldn't reach the explorer" and
    // "no public history API" - are gone by design. A coin with neither rows nor
    // cache simply is not in the strip at all.
    assert.equal(doc.querySelector('.src-strip'), null, 'no badges at all')
    assert.equal(/couldn't reach the explorer/.test(doc.body.textContent), false, 'no blame for Base')
    assert.equal(/no public history API/.test(doc.body.textContent), false, 'no blame for BNB')
    assert.equal(/some rows are cached/.test(doc.body.textContent), false)
  } finally {
    historyOverride = null
  }
})
