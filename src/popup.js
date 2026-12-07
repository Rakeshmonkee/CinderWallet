// popup.js — compact dark wallet UI for Cinder. Holds no key material: every
// action is a command to the service worker, and every signature opens the
// approval sheet.

import QRCode from 'qrcode'
import { formatAmount } from './chains.js'

// Firefox exposes promise-based APIs on the browser global; Chrome exposes the
// same shape on chrome. One alias keeps every call site below honest in both.
const api = globalThis.browser ?? globalThis.chrome

const app = document.getElementById('app')
const SVG_NS = 'http://www.w3.org/2000/svg'

// -------------------------------------------------------------------- dom ----

function svg(paths, strokeWidth = 1.8) {
  const el = document.createElementNS(SVG_NS, 'svg')
  el.setAttribute('viewBox', '0 0 24 24')
  el.setAttribute('fill', 'none')
  el.setAttribute('stroke', 'currentColor')
  el.setAttribute('stroke-width', String(strokeWidth))
  el.setAttribute('stroke-linecap', 'round')
  el.setAttribute('stroke-linejoin', 'round')
  for (const d of paths) {
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    el.append(path)
  }
  return el
}

function h(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value)
    else node.setAttribute(key, value)
  }
  for (const kid of kids.flat(4)) {
    if (kid === null || kid === undefined || kid === false) continue
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)))
  }
  return node
}

async function call(action, payload) {
  // The promise form, not the callback form: Firefox only speaks promises on the
  // browser namespace, and Chrome has done the same on chrome since MV3. A callback
  // handed to browser.sendMessage is silently ignored, which would hang the UI.
  let res
  try {
    res = await api.runtime.sendMessage({ kind: 'wallet', action, payload })
  } catch (err) {
    throw new Error(err?.message || 'The wallet did not answer. Try reopening the extension.')
  }
  if (!res) throw new Error('The wallet did not answer. Try reopening the extension.')
  if (res.error) throw new Error(res.error.message)
  return res.result
}

function goSettings() {
  ui.draft = { ...(state.settings ?? {}) }
  ui.notice = ''
  ui.screen = 'settings'
  render()
}

// ------------------------------------------------------------- appearance ----

/**
 * Copy text, then let the button acknowledge it.
 *
 * `event.currentTarget` is read synchronously on purpose: it is only valid while
 * the click is being dispatched, and becomes null the moment the handler awaits.
 * Reading it after the await is what threw "Cannot read properties of null".
 */
async function copyToClipboard(event, text, onCopied) {
  const button = event.currentTarget
  try {
    await navigator.clipboard.writeText(String(text ?? ''))
  } catch {
    console.warn('[cinder] the clipboard refused the write')
    return
  }
  onCopied?.(button)
}

const ICON = {
  copy: ['M9 9h8a2 2 0 012 2v8a2 2 0 01-2 2H9a2 2 0 01-2-2v-8a2 2 0 012-2z', 'M5 15V6a2 2 0 012-2h8'],
  check: ['M4 12.5l5 5L20 6.5'],
  sliders: ['M4 8h9', 'M17 8h3', 'M4 16h4', 'M12 16h8', 'M15 6v4', 'M8 14v4'],
  send: ['M7 17L17 7', 'M9 7h8v8'],
  edit: ['M4 20h4l10-10a2.5 2.5 0 10-3.5-3.5L4.5 16.5V20z', 'M13.5 6.5l4 4'],
  receive: ['M17 7L7 17', 'M8 17h9V8'],
  back: ['M15 18l-6-6 6-6'],
  plus: ['M12 5v14', 'M5 12h14'],
  eye: ['M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z', 'M12 14.5a2.5 2.5 0 100-5 2.5 2.5 0 000 5z'],
  trash: ['M4 7h16', 'M9.5 7V5h5v2', 'M6.5 7l.8 12a2 2 0 002 1.9h5.4a2 2 0 002-1.9L17.5 7'],
  wallet: ['M4 8.5A2.5 2.5 0 016.5 6H18a2 2 0 012 2v10a2 2 0 01-2 2H6.5A2.5 2.5 0 014 17.5v-9z', 'M16.5 12.5h1.5'],
  link: ['M10.5 13.5a4 4 0 005.66 0l2.34-2.34a4 4 0 00-5.66-5.66l-1.1 1.1', 'M13.5 10.5a4 4 0 00-5.66 0L5.5 12.84a4 4 0 005.66 5.66l1.1-1.1'],
  people: ['M12 11.5a3.5 3.5 0 100-7 3.5 3.5 0 000 7z', 'M5.5 20a6.5 6.5 0 0113 0'],
  // A clock whose face is open at the left, with the anticlockwise arrow in the
  // gap: the usual shorthand for "what already happened".
  history: ['M3.54 8.92a9 9 0 1 1 0 6.16', 'M1.4 11.5 3.54 8.92 6.1 11.4', 'M12 7.5V12l3.4 1.95'],
  refresh: ['M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1.06 6.68 2.79L21 8', 'M21 3v5h-5'],
}

// Real coin marks. BTC/ETH/LTC come from the spothq/cryptocurrency-icons colour
// set, used as published.
//
// Solana and BNB are drawn the way the pair is normally seen: the brand glyph on
// a dark plate. Solana's bars carry the brand's purple-to-green gradient
// (#9945FF -> #14F195); BNB's diamond is Binance yellow (#F3BA2F).
//
// Base is the blue plate with the white square at its centre.
// These are static, bundled strings; nothing here comes from a page.
const ETH_FACETS =
  '<path fill-opacity=".602" d="M16.498 4v8.87l7.497 3.35z"/>' +
  '<path d="M16.498 4L9 16.22l7.498-3.35z"/>' +
  '<path fill-opacity=".602" d="M16.498 21.968v6.027L24 17.616z"/>' +
  '<path d="M16.498 27.995v-6.028L9 17.616z"/>' +
  '<path fill-opacity=".2" d="M16.498 20.573l7.497-4.353-7.497-3.348z"/>' +
  '<path fill-opacity=".602" d="M9 16.22l7.498 4.353v-7.701z"/>'

const COIN_SVG = {
  BTC:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<circle cx="16" cy="16" r="16" fill="#F7931A"/>' +
    '<path fill="#FFF" fill-rule="nonzero" d="M23.189 14.02c.314-2.096-1.283-3.223-3.465-3.975l.708-2.84-1.728-.43-.69 2.765c-.454-.114-.92-.22-1.385-.326l.695-2.783L15.596 6l-.708 2.839c-.376-.086-.746-.17-1.104-.26l.002-.009-2.384-.595-.46 1.846s1.283.294 1.256.312c.7.175.826.638.805 1.006l-.806 3.235c.048.012.11.03.18.057l-.183-.045-1.13 4.532c-.086.212-.303.531-.793.41.018.025-1.256-.313-1.256-.313l-.858 1.978 2.25.561c.418.105.828.215 1.231.318l-.715 2.872 1.727.43.708-2.84c.472.127.93.245 1.378.357l-.706 2.828 1.728.43.715-2.866c2.948.558 5.164.333 6.097-2.333.752-2.146-.037-3.385-1.588-4.192 1.13-.26 1.98-1.003 2.207-2.538zm-3.95 5.538c-.533 2.147-4.148.986-5.32.695l.95-3.805c1.172.293 4.929.872 4.37 3.11zm.535-5.569c-.487 1.953-3.495.96-4.47.717l.86-3.45c.975.243 4.118.696 3.61 2.733z"/>' +
    '</svg>',
  ETH:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<circle cx="16" cy="16" r="16" fill="#627EEA"/>' +
    '<g fill="#FFF" fill-rule="nonzero">' +
    ETH_FACETS +
    '</g></svg>',
  ETH_BASE:
    // Base's mark: the blue plate with a white square at its centre.
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<circle cx="16" cy="16" r="16" fill="#0052FF"/>' +
    '<rect x="8.5" y="8.5" width="15" height="15" rx="2.5" fill="#FFF"/>' +
    '</svg>',
  SOL:
    // Solana's main mark: the three bars, each carrying the brand's full
    // purple-to-green ramp, on the dark plate the mark is usually shown on.
    // They are separate paths so each one gets its own gradient box; a single
    // path would stretch one ramp across all three bars and read as flat blue.
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<defs><linearGradient id="sol-grad" x1="0" y1="0" x2="1" y2="0">' +
    '<stop offset="0" stop-color="#9945FF"/><stop offset="1" stop-color="#14F195"/>' +
    '</linearGradient></defs>' +
    '<circle cx="16" cy="16" r="16" fill="#0B0B0F"/>' +
    '<g fill="url(#sol-grad)">' +
    '<path d="M9.925 9.17A.59.59 0 0110.34 9h14.366c.261 0 .392.314.207.498l-2.838 2.815a.59.59 0 01-.415.17H7.294a.291.291 0 01-.207-.497L9.925 9.17z"/>' +
    '<path d="M22.075 14.395a.59.59 0 00-.415-.17H7.294a.291.291 0 00-.207.498l2.838 2.815c.11.109.26.17.415.17h14.366a.291.291 0 00.207-.498l-2.838-2.815z"/>' +
    '<path d="M9.925 19.687a.59.59 0 01.415-.17h14.366a.29.29 0 01.207.497l-2.838 2.815a.59.59 0 01-.415.171H7.294a.291.291 0 01-.207-.498l2.838-2.815z"/>' +
    '</g>' +
    '</svg>',
  LTC:
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<circle cx="16" cy="16" r="16" fill="#BFBBBB"/>' +
    '<path fill="#FFF" d="M10.427 19.214L9 19.768l.688-2.759 1.444-.58L13.213 8h5.129l-1.519 6.196 1.41-.571-.68 2.75-1.427.571-.848 3.483H23L22.127 24H9.252z"/>' +
    '</svg>',
  BNB:
    // BNB's diamond in Binance yellow on the dark plate.
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
    '<circle cx="16" cy="16" r="16" fill="#0B0B0F"/>' +
    '<path fill="#F3BA2F" d="M12.116 14.404L16 10.52l3.886 3.886 2.26-2.26L16 6l-6.144 6.144 2.26 2.26zM6 16l2.26-2.26L10.52 16l-2.26 2.26L6 16zm6.116 1.596L16 21.48l3.886-3.886 2.26 2.259L16 26l-6.144-6.144-.003-.003 2.263-2.257zM21.48 16l2.26-2.26L26 16l-2.26 2.26L21.48 16zm-3.188-.002h.002V16L16 18.294l-2.291-2.29-.004-.004.004-.003.401-.402.195-.195L16 13.706l2.293 2.293z"/>' +
    '</svg>',
}

const IDENT_SWATCHES = ['#3ddc97', '#5b8def', '#f5c451', '#ff9f68', '#8a94a6', '#7ee7c7', '#f7931a']

const FIATS = ['USD', 'EUR', 'GBP', 'JPY', 'CHF', 'CAD', 'AUD', 'SEK', 'NOK', 'PLN']

function swatchFor(value) {
  let n = 7
  for (const ch of String(value ?? '')) n = (n * 31 + ch.charCodeAt(0)) >>> 0
  return IDENT_SWATCHES[n % IDENT_SWATCHES.length]
}

function coinIcon(id, large = false) {
  const chip = h('span', { class: `coin${large ? ' lg' : ''}` })
  // The markup is bundled and constant, never page input — but it is parsed and
  // imported rather than assigned to innerHTML, which keeps it clean under
  // Mozilla's validator and under any future CSP on inline markup.
  const parsed = new DOMParser().parseFromString(COIN_SVG[id] ?? COIN_SVG.ETH, 'image/svg+xml')
  const svgEl = parsed.documentElement
  if (svgEl && svgEl.nodeName.toLowerCase() === 'svg') chip.appendChild(document.importNode(svgEl, true))
  return chip
}

const short = (a) => (a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '—')

// ------------------------------------------------------------------ state ----

// The side panel loads this page with ?panel=1, which is the only reliable way
// to tell the two contexts apart: same origin, same DOM.
if (location.search.includes('panel=1')) document.body.classList.add('panel')

// The browser window that owns this popup. Fetched once on load so the click
// handler can call sidePanel.open() first, before any other await: Chrome ties
// that call to the user gesture, and an earlier await can spend it.
let popupWindowId = null

// Re-arm the side panel whenever the popup loads. It is disabled when the user
// switches back to the popup, so this is what makes the button work again next
// time instead of needing a browser restart.
try {
  if (!location.search.includes('panel=1')) {
    api.sidePanel?.setOptions?.({ path: 'popup.html?panel=1', enabled: true }).catch(() => {})
  }
} catch {
  /* no side panel in this browser */
}
try {
  api.windows.getAll({ windowTypes: ["normal"] }).then((wins) => {
    const target = wins.find((w) => w.focused) ?? wins[0]
    if (target) popupWindowId = target.id
  }).catch(() => {})
} catch {
  /* windows API unavailable: the handler asks on click instead */
}

let state = null
let setup = { screen: 'choose', mnemonic: '', words: 12, error: '' }
let coinUi = { id: 'BTC', to: '', amount: '', error: '', txid: null, txidUrl: null, maxRaw: undefined, feeText: null }
let coinUiInitialised = false
/** A clean history panel. Replaced wholesale, never mutated, so `loaded` is a
 *  one-shot latch for afterRender() and a reset simply means "fetch again". */
const freshHistory = () => ({ busy: false, items: null, sources: null, reasons: null, cached: null, err: '', loaded: false })

let ui = { screen: 'wallet', pendingDelete: null, renaming: null, draft: null, notice: '', history: freshHistory() }
let revealed = {}

async function refresh() {
  const [status, settingsRes] = await Promise.all([call('status'), call('settings-get').catch(() => null)])
  // Read before `state` is replaced: a different wallet, or a lock, retires the
  // on-chain history that was fetched for the old one.
  const wasWallet = state?.activeId ?? null
  const wasUnlocked = Boolean(state?.unlocked)
  state = status
  state.settings = settingsRes?.settings ?? null
  state.coins = await call('coins').then((r) => r.coins).catch(() => [])
  state.history = state.history ?? (await call('history').then((r) => r.items).catch(() => []))

  if (!coinUiInitialised && state.settings?.defaultCoin) {
    coinUi.id = state.settings.defaultCoin
    coinUiInitialised = true
  }
  if ((state.activeId ?? null) !== wasWallet || Boolean(state.unlocked) !== wasUnlocked) ui.history = freshHistory()
  render()
}

const activeWallet = () => state?.wallets.find((w) => w.id === state.activeId) ?? state?.wallets[0] ?? null
const selectedCoin = () => (state?.coins ?? []).find((c) => c.id === coinUi.id) ?? (state?.coins ?? [])[0] ?? null

/** Localised money. Sub-dollar amounts keep more precision than two decimals. */
function formatFiat(value, currency) {
  const decimals = Math.abs(value) < 1 ? 4 : 2
  try {
    return new Intl.NumberFormat(undefined, { style: 'currency', currency, maximumFractionDigits: decimals }).format(value)
  } catch {
    return `${currency} ${value.toFixed(decimals)}`
  }
}

function fiatFor(coinId, amountText) {
  const prices = state?.prices
  if (!state?.settings?.showFiat) return ''
  if (!prices?.ok || !prices.rate) return ''
  const coin = (state.coins ?? []).find((c) => c.id === coinId)
  const unit = prices.usd?.[coin?.symbol]
  const amount = Number(amountText)
  if (!unit || !Number.isFinite(amount) || amount <= 0) return ''
  return `≈ ${formatFiat(amount * unit * prices.rate, prices.fiat)}`
}

function totalFiat() {
  const prices = state?.prices
  if (!state?.settings?.showFiat) return ''
  if (!prices?.ok || !prices.rate) return ''
  let total = 0
  let any = false
  for (const c of state.coins ?? []) {
    const amount = Number(state.balances?.[c.id])
    const unit = prices.usd?.[c.symbol]
    if (Number.isFinite(amount) && unit) {
      total += amount * unit
      any = true
    }
  }
  return any ? formatFiat(total * prices.rate, prices.fiat) : ''
}

// ----------------------------------------------------------------- render ----

// Switching 12 to 24 words makes the panel taller. The scroll container keeps
// its old offset across renders, so the title and the first words end up above
// the visible area and the top of the page looks cut off. Reset it whenever the
// screen itself changes, not on every keystroke.
let lastScrollKey = null

function resetScrollIfScreenChanged() {
  const key = `${ui.screen}|${setup.screen}|${setup.words}`
  if (key === lastScrollKey) return
  lastScrollKey = key
  requestAnimationFrame(() => {
    for (const node of document.querySelectorAll('.screen, #app, body')) node.scrollTop = 0
    window.scrollTo(0, 0)
  })
}

function render() {
  resetScrollIfScreenChanged()
  if (!state) return
  app.replaceChildren()

  if (state.wallets.length === 0) return renderSetup(true)
  if (!state.unlocked) return renderPasswordScreen()
  if (ui.screen === 'add') return renderSetup(false)

  app.append(topbar(), screen(), tabbar())
  afterRender()
}

function topbar() {
  const active = activeWallet()
  return h('header', { class: 'topbar' },
    h('div', { class: 'ident', style: `--swatch:${swatchFor(active?.address)}`, text: (active?.name ?? 'C').trim().slice(0, 2).toUpperCase() }),
    h('div', { class: 'who' },
      h('div', { class: 'name', text: active?.name ?? 'Wallet' }),
      h('div', { class: 'sub', text: short(active?.address) }),
    ),
    h('div', { class: 'topbar-actions' },
      h('button', {
        class: 'iconbtn',
        title: 'Copy address',
        'aria-label': 'Copy address',
        onclick: (event) => copyToClipboard(event, active?.address, (button) => button?.replaceChildren(svg(ICON.check))),
      }, svg(ICON.copy)),
      h('button', { class: 'iconbtn', title: 'Settings', 'aria-label': 'Settings', onclick: goSettings }, svg(ICON.sliders)),
      h('button', {
        class: 'iconbtn',
        title: document.body.classList.contains('panel') ? 'Open in popup' : 'Open in side panel',
        'aria-label': document.body.classList.contains('panel') ? 'Open in popup' : 'Open in side panel',
        onclick: async (event) => {
          event.stopPropagation()
          const inPanel = document.body.classList.contains('panel')
          try {
            if (inPanel) {
              // Back to the popup. The panel is deliberately left open: Chrome has
              // no close API, and disabling it with setOptions leaves that window
              // unable to open the panel again, which looked like a dead button on
              // the next visit. Switching views must not break the panel.
              if (!api.action?.openPopup) throw new Error('action.openPopup needs Chrome 127+')
              await api.action.openPopup()
              // Chrome has no close API for its side panel. Disabling it is the only
              // way to make it go away; it is re-armed the next time this popup
              // loads (below), not here, because re-enabling in the same turn left
              // the panel unable to open again.
              await api.sidePanel.setOptions({ enabled: false })
            } else {
              // windows.getCurrent() inside an action popup returns the popup's own
              // window, which sidePanel.open() will not accept. Ask for the normal
              // browser windows and take the focused one.
              if (!api.sidePanel?.open) throw new Error('sidePanel API missing (Chrome 116+)')
              if (!popupWindowId) {
                const wins = await api.windows.getAll({ windowTypes: ['normal'] })
                popupWindowId = (wins.find((w) => w.focused) ?? wins[0])?.id ?? null
              }
              if (!popupWindowId) throw new Error('no browser window')
              await api.sidePanel.open({ windowId: popupWindowId })
              // Deliberately not closing the popup: if the panel fails to render,
              // closing it leaves nothing on screen and looks like a dead button.
            }
          } catch (err) {
            ui.notice = `${err?.message ?? 'failed'}: ${inPanel ? 'popup needs a click' : 'panel needs Chrome 116'}`
            render()
          }
        },
      }, svg(['M14 4h6v6', 'M20 4l-8.5 8.5', 'M11 6H7a3 3 0 00-3 3v8a3 3 0 003 3h8a3 3 0 003-3v-4'])),
    ),
  )
}

function screen() {
  if (ui.screen === 'settings') return settingsScreen()
  if (ui.screen === 'coin') return coinScreen()
  if (ui.screen === 'receive') return receiveScreen()
  if (ui.screen === 'send') return sendScreen()
  if (ui.screen === 'history') return historyScreen()
  if (ui.screen === 'connect') return connectScreen()
  if (ui.screen === 'accounts') return accountsScreen()
  return walletScreen()
}

function walletScreen() {
  const rows = (state.coins ?? []).map((coin) => {
    const amount = state.balances?.[coin.id]
    return h('button', {
      class: 'asset',
      onclick: () => openCoin(coin.id),
    },
      coinIcon(coin.id),
      h('span', { class: 'meta' },
        h('span', { class: 'sym', text: coin.id === 'ETH_BASE' ? 'Base' : coin.symbol }),
        h('span', { class: 'net', text: coin.network }),
      ),
      h('span', { class: 'val' },
        h('span', { class: 'amt', text: amount === undefined || amount === null ? '—' : amount }),
        h('span', { class: 'fiat', text: fiatFor(coin.id, amount) }),
      ),
    )
  })

  return h('main', { class: 'screen' },
    h('div', { class: 'balance' },
      h('div', { class: 'fiat', text: 'Portfolio value' }),
      h('div', { class: 'amount', text: totalFiat() || '—' }),
      state.prices && state.prices.ok === false ? h('div', { class: 'small faint', text: 'Prices are unavailable right now' }) : null,
    ),
    h('div', { class: 'assets' }, rows),
    (state.history ?? []).length === 0
      ? null
      : h('div', {},
          h('h2', { class: 'section-title', text: 'Recent sends', style: 'margin-top:6px' }),
          h('div', { class: 'list' }, (state.history ?? []).slice(0, 5).map(historyRow)),
        ),
  )
}

function historyRow(item) {
  const when = item.at
    ? new Date(item.at).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
    : ''
  return h('div', { class: 'item' },
    h('span', {},
      h('div', { class: 'name', text: `${item.amountFormatted} ${item.symbol}` }),
      h('div', { class: 'small faint', text: `${when} · to ${short(item.to)}` }),
    ),
    h('button', {
      class: 'ghost small',
      text: 'Explorer',
      onclick: () => openExternal(item.explorer && item.txid ? `${item.explorer}/tx/${item.txid}` : item.explorer),
    }),
  )
}

function coinScreen() {
  const c = selectedCoin()
  const amount = state.balances?.[c?.id]

  return h('div', { style: 'display:flex;flex-direction:column;flex:1;min-height:0' },
    sheetHead(c?.id === 'ETH_BASE' ? 'Base' : (c?.name ?? 'Coin'), () => {
      ui.screen = 'wallet'
      render()
    }),
    h('main', { class: 'screen' },
      h('div', { class: 'coin-hero' },
        coinIcon(c?.id, true),
        h('div', { class: 'amount' }, String(amount ?? '—'), h('span', { class: 'sym', text: c?.symbol ?? '' })),
        h('div', { class: 'fiat', text: fiatFor(c?.id, amount) }),
      ),
      h('div', { class: 'actions' },
        h('button', { class: 'pill', onclick: () => { ui.screen = 'receive'; render() } }, svg(ICON.receive), 'Receive'),
        h('button', { class: 'pill primary', onclick: () => { coinUi.error = ''; coinUi.txid = null; ui.screen = 'send'; render() } }, svg(ICON.send), 'Send'),
      ),
      h('div', { class: 'addr-pill' },
        h('span', { class: 'text', text: c?.address ?? '—' }),
        h('button', {
          class: 'ghost small',
          text: 'Copy',
          onclick: (event) => copyToClipboard(event, c?.address, (button) => { if (button) button.textContent = 'Copied' }),
        }),
      ),
      h('div', { class: 'kv' }, h('span', { class: 'k', text: 'Network' }), h('span', { class: 'v', text: c?.network ?? '' })),
      h('div', { class: 'kv' }, h('span', { class: 'k', text: 'Path' }), h('span', { class: 'v mono', text: c?.path ?? '' })),
    ),
  )
}

function openCoin(id) {
  coinUi.id = id
  coinUi.error = ''
  coinUi.txid = null
  coinUi.txidUrl = null
  coinUi.maxRaw = undefined
  coinUi.feeText = null
  ui.screen = 'coin'
  render()
}

function sheetHead(title, onBack) {
  return h('div', { class: 'sheet-head' },
    h('button', { class: 'back', 'aria-label': 'Back', onclick: onBack }, svg(ICON.back)),
    h('div', { class: 'title', text: title }),
  )
}

function receiveScreen() {
  const c = selectedCoin()
  return h('div', { style: 'display:flex;flex-direction:column;flex:1;min-height:0' },
    sheetHead(`Receive ${c?.id === 'ETH_BASE' ? 'Base' : (c?.symbol ?? '')}`, () => { ui.screen = 'coin'; render() }),
    h('main', { class: 'screen' },
      h('div', { class: 'qr-wrap' }, h('canvas', { id: 'qr', width: '176', height: '176' })),
      h('div', { class: 'addr-pill' },
        h('span', { class: 'text', text: c?.address ?? '—' }),
        h('button', {
          class: 'ghost small',
          text: 'Copy',
          onclick: (event) => copyToClipboard(event, c?.address, (button) => { if (button) button.textContent = 'Copied' }),
        }),
      ),
      h('p', { class: 'small faint', text: `Only send ${c?.symbol ?? ''} on ${c?.network ?? ''} to this address. Anything else is lost.` }),
    ),
  )
}

function sendScreen() {
  const c = selectedCoin()
  const canAfford = coinUi.maxRaw && coinUi.maxRaw !== '0'
  return h('div', { style: 'display:flex;flex-direction:column;flex:1;min-height:0' },
    sheetHead(`Send ${c?.id === 'ETH_BASE' ? 'Base' : (c?.symbol ?? '')}`, () => { ui.screen = 'coin'; render() }),
    h('main', { class: 'screen' },
      h('label', { class: 'field' }, 'Recipient',
        h('input', { id: 'send-to', value: coinUi.to, placeholder: placeholderFor(c?.id), oninput: (e) => { coinUi.to = e.target.value; scheduleFeePreview(c) } })),
      h('label', { class: 'field' }, `Amount (${c?.symbol ?? ''})`,
        h('input', { id: 'send-amount', value: coinUi.amount, placeholder: '0.0', inputmode: 'decimal', oninput: (e) => { coinUi.amount = e.target.value; scheduleFeePreview(c) } })),

      // Percentages are of what can actually be sent, so All leaves the fee behind.
      h('div', { class: 'chips' },
        [10, 25, 50, 75].map((pct) => h('button', { class: 'chip', text: `${pct}%`, onclick: () => applyPercent(c, pct) })),
        h('button', { class: 'chip', text: 'All', onclick: () => applyPercent(c, 100) }),
      ),

      h('div', { class: 'row', style: 'justify-content:space-between' },
        h('span', { class: 'small faint', text: 'Available' }),
        h('span', { class: 'small', text: `${coinUi.maxRaw === undefined ? '…' : (state.balances?.[c?.id] ?? '—')} ${c?.symbol ?? ''}` }),
      ),
      h('div', { class: 'row', style: 'justify-content:space-between' },
        h('span', { class: 'small faint', text: 'Network fee' }),
        h('span', { class: 'small', id: 'fee-preview', text: coinUi.feeText ?? '—' }),
      ),
      canAfford ? null : h('p', { class: 'small faint', text: 'Nothing available to send on this coin after the network fee.' }),

      h('div', { class: 'error', text: coinUi.error }),
      coinUi.txid
        ? h('div', { class: 'warn' },
            h('div', { text: `Sent. ${String(coinUi.txid).slice(0, 18)}…` }),
            coinUi.txidUrl ? h('button', { class: 'ghost small', style: 'margin-top:6px;padding-left:0', text: 'View on explorer', onclick: () => openExternal(coinUi.txidUrl) }) : null,
          )
        : null,
      h('button', { class: 'primary wide', text: 'Review and send', onclick: () => doSend(c) }),
      h('p', { class: 'small faint', text: 'A confirmation window opens before anything is signed.' }),
    ),
  )
}

/** Fill the amount from a percentage of the maximum sendable balance. */
function applyPercent(c, pct) {
  if (!coinUi.maxRaw) {
    coinUi.error = 'Balance has not loaded yet.'
    return render()
  }
  const raw = (BigInt(coinUi.maxRaw) * BigInt(pct)) / 100n
  coinUi.amount = formatAmount(raw, c.decimals)
  render()
  refreshFeePreview(c)
}

let feeTimer = null
function scheduleFeePreview(c) {
  clearTimeout(feeTimer)
  feeTimer = setTimeout(() => refreshFeePreview(c), 400)
}

async function refreshFeePreview(c) {
  const node = document.getElementById('fee-preview')
  if (!node) return
  const result = await call('coin-fee-preview', { coinId: c.id, to: coinUi.to.trim(), amount: coinUi.amount.trim() }).catch(() => null)
  if (!result?.ok) {
    node.textContent = '—'
    coinUi.feeText = '—'
    return
  }
  // "~" marks a nominal figure: the wallet could not price this exact transfer
  // (an unfunded sender, or more than the coins can cover), so this is what a
  // plain transfer costs rather than a promise about this one.
  const text = `${result.approx ? '~' : ''}${result.feeFormatted} ${result.symbol}`
  node.textContent = text
  coinUi.feeText = text
}

function openExternal(url) {
  if (!url) return
  if (api.tabs?.create) api.tabs.create({ url })
  else window.open(url, '_blank')
}

function placeholderFor(id) {
  if (id === 'SOL') return 'Solana address'
  if (id === 'BTC') return 'bc1…'
  if (id === 'LTC') return 'ltc1…'
  return '0x…'
}

// ---------------------------------------------------------------- history ----

/** The coin's name as the wallet screen writes it: Base, not "ETH" twice. */
function coinLabel(id) {
  const c = (state.coins ?? []).find((x) => x.id === id)
  return id === 'ETH_BASE' ? 'Base' : (c?.symbol ?? id)
}

/** "just now" while it is recent, a date once it is old enough to want one. */
function whenShort(iso) {
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return ''
  const mins = Math.round((Date.now() - ms) / 60000)
  if (mins < 1) return 'just now'
  if (mins < 60) return `${mins}m ago`
  const hours = Math.round(mins / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.round(hours / 24)
  if (days < 7) return `${days}d ago`
  return new Date(ms).toLocaleDateString(undefined, { month: 'short', day: 'numeric' })
}

function historyItemRow(item) {
  const isIn = item.direction === 'in'
  // Solana's signature API returns no amount. "—" is honest; 0 would be a lie.
  const amount = item.amountFormatted ? `${item.amountFormatted} ${item.symbol}` : `— ${item.symbol}`

  return h('div', { class: 'item tx', title: `${item.network} · ${item.txid}` },
    h('span', {
      class: `tx-dir ${isIn ? 'in' : 'out'}`,
      title: isIn ? 'Received' : 'Sent',
      'aria-label': isIn ? 'Received' : 'Sent',
    }, svg(isIn ? ICON.receive : ICON.send)),
    h('span', { class: 'tx-main' },
      h('span', { class: 'tx-amt' },
        amount,
        // Beside the amount rather than at the end of the address line, where a
        // long address would push it past the edge and ellipsis it away.
        item.amountFormatted ? null : h('span', { class: 'chip', text: 'amount not reported' }),
        // "pending" and "failed" are opposite outcomes; they must not look alike.
        item.status === 'pending' ? h('span', { class: 'chip', text: 'pending' }) : null,
        item.status === 'failed' ? h('span', { class: 'chip failed', text: 'failed' }) : null,
      ),
      h('span', { class: 'tx-when', text: `${short(item.address)} · ${whenShort(item.at)}` }),
    ),
    h('button', { class: 'ghost small', text: 'Explorer', onclick: () => openExternal(item.url) }),
  )
}

function historyScreen() {
  const { busy, items, cached, err, loaded } = ui.history
  const list = items ?? []
  const fromCache = cached ?? {}
  const watched = (state.coins ?? []).filter((c) => c.address).length
  // Which coins answered is not worth a badge, but how old the oldest row is, is:
  // the background only reports a coin as cached when its refresh failed.
  const cachedTimes = Object.values(fromCache)
    .map((at) => Date.parse(at))
    .filter((ms) => Number.isFinite(ms))
  const stale = cachedTimes.length > 0
  const cachedAge = stale ? whenShort(new Date(Math.min(...cachedTimes)).toISOString()) : ''
  const staleNote = stale ? ` · some rows are cached${cachedAge ? ` (${cachedAge})` : ''}` : ''

  return h('main', { class: 'screen' },
    h('div', { class: 'head', style: 'display:flex;align-items:center;justify-content:space-between' },
      h('h2', { class: 'section-title', text: 'On-chain history' }),
      h('button', {
        class: 'iconbtn',
        title: 'Refresh history',
        'aria-label': 'Refresh history',
        onclick: () => { ui.history = freshHistory(); render() },
      }, svg(ICON.refresh)),
    ),
    h('p', {
      class: 'small faint',
      // "0 found" while the explorers are still being read would be a claim, not
      // a fact, so the count only appears once the answer is in.
      text: `${watched} address${watched === 1 ? '' : 'es'} watched · ${loaded
        ? `${list.length} transaction${list.length === 1 ? '' : 's'} found${staleNote}`
        : 'reading…'}`,
    }),
    err ? h('div', { class: 'error', text: err }) : null,
    busy && !loaded ? h('p', { class: 'small faint', text: 'Reading every explorer…' }) : null,
    list.length > 0 ? h('div', { class: 'list' }, list.map(historyItemRow)) : null,
    !busy && !err && list.length === 0
      ? h('p', {
          class: 'small faint',
          text: 'No transactions yet. A freshly created wallet has none until it sends or receives — that is expected, not an error.',
        })
      : null,
  )
}

function connectScreen() {
  const sites = Object.entries(state.connections ?? {})

  return h('main', { class: 'screen' },
    h('h2', { class: 'section-title', text: 'Connected sites' }),
    sites.length === 0
      ? h('p', { class: 'small faint', text: 'No site is connected. Visit a dApp and it will ask.' })
      : h('div', { class: 'list' }, sites.map(([origin]) =>
          h('div', { class: 'item' },
            h('span', { class: 'mono small', text: origin.replace(/^https?:\/\//, '') }),
            h('button', { class: 'ghost small', text: 'Disconnect', onclick: async () => {
              await call('disconnect', { origin }).catch(() => {})
              await refresh()
            } }),
          ),
        )),
    h('p', { class: 'small faint', text: 'A site appears here once you approve a connect request from it.' }),
  )
}

function accountsScreen() {
  const active = activeWallet()

  const rows = (state.wallets ?? []).map((w) => {
    const isActive = w.id === active?.id
    const phrase = revealed[w.id]
    return h('div', { class: 'item stack', style: `flex-direction:column;align-items:stretch;gap:10px;${isActive ? '' : 'cursor:pointer'}` },
      h('div', {
        class: 'row',
        onclick: async () => {
          if (isActive) return
          await call('switch', { id: w.id }).catch(() => {})
          await refresh()
        },
      },
        h('div', { class: 'ident', style: `--swatch:${swatchFor(w.address)}`, text: (w.name ?? 'W').trim().slice(0, 2).toUpperCase() }),
        h('div', { class: 'grow' },
          h('div', { class: 'name', text: w.name }),
          h('div', { class: 'mono small faint', text: short(w.address) }),
        ),
        isActive ? h('span', { class: 'chip', text: 'Active' }) : null,
        h('button', {
          class: 'iconbtn',
          title: 'Rename wallet',
          'aria-label': 'Rename wallet',
          onclick: (e) => { e.stopPropagation(); ui.renaming = ui.renaming === w.id ? null : w.id; render() },
        }, svg(ICON.edit)),
        h('button', {
          class: 'iconbtn',
          title: phrase ? 'Hide phrase' : 'Show phrase',
          'aria-label': 'Show recovery phrase',
          onclick: (e) => { e.stopPropagation(); togglePhrase(w) },
        }, svg(ICON.eye)),
        h('button', {
          class: 'iconbtn',
          title: 'Delete wallet',
          'aria-label': 'Delete wallet',
          onclick: (e) => { e.stopPropagation(); ui.pendingDelete = w.id; render() },
        }, svg(ICON.trash)),
      ),
      ui.renaming === w.id
        ? h('div', { class: 'row' },
            h('input', { id: `rename-${w.id}`, value: w.name, maxlength: '40', placeholder: 'Wallet name', style: 'flex:1' }),
            h('button', { class: 'ghost small', text: 'Cancel', onclick: () => { ui.renaming = null; render() } }),
            h('button', { class: 'primary small', text: 'Save', onclick: () => saveRename(w) }),
          )
        : null,
      phrase ? h('div', {},
        h('div', { class: 'warn danger', text: 'Anyone who reads this owns everything in this wallet.' }),
        h('div', { class: 'phrase', style: 'margin-top:8px' }, String(phrase).split(' ').map((word) => h('span', { text: word }))),
      h('button', {
        class: 'ghost small',
        style: 'align-self:flex-start;text-align:center;justify-content:center',
        text: 'Copy phrase',
        onclick: (event) => copyToClipboard(event, String(phrase), (button) => { if (button) button.textContent = 'Copied' }),
      }),
      ) : null,
      ui.pendingDelete === w.id ? h('div', { class: 'warn danger' },
        h('p', { class: 'small', text: `Delete "${w.name}" from this device? Without its phrase the funds are gone for good.` }),
        h('div', { class: 'row', style: 'margin-top:8px' },
          h('button', { class: 'ghost small', text: 'Cancel', onclick: () => { ui.pendingDelete = null; render() } }),
          h('button', { class: 'danger small', text: 'Delete', onclick: async () => {
            await call('delete', { id: w.id })
            ui.pendingDelete = null
            await refresh()
          } }),
        ),
      ) : null,
    )
  })

  return h('main', { class: 'screen' },
    h('div', { class: 'head', style: 'display:flex;align-items:center;justify-content:space-between' },
      h('h2', { class: 'section-title', text: `Wallets (${state.wallets.length})` }),
      h('button', {
        class: 'iconbtn',
        title: 'Add a wallet',
        'aria-label': 'Add a wallet',
        onclick: () => {
          setup = { screen: 'choose', mnemonic: '', words: 12, error: '' }
          ui.screen = 'add'
          render()
        },
      }, svg(ICON.plus)),
    ),
    h('div', { class: 'list' }, rows),
    h('p', { class: 'small faint', text: 'Tap a wallet to switch to it. Wallets live in this browser session only — nothing that can unlock them is written to disk, so closing the browser forgets them. Your recovery phrase is the only way back.' }),
  )
}

function tabbar() {
  const tabs = [
    { id: 'wallet', label: 'Wallet', icon: ICON.wallet },
    { id: 'history', label: 'History', icon: ICON.history },
    { id: 'connect', label: 'Connect', icon: ICON.link },
    { id: 'accounts', label: 'Accounts', icon: ICON.people },
  ]
  const current = ['coin', 'receive', 'send'].includes(ui.screen) ? 'wallet' : ui.screen
  return h('nav', { class: 'tabbar' }, tabs.map((t) =>
    h('button', {
      class: 'tab',
      'aria-current': current === t.id ? 'true' : null,
      onclick: () => { ui.screen = t.id; render() },
    }, svg(t.icon), h('span', { text: t.label })),
  ))
}

// -------------------------------------------------------------- settings ----

function settingsScreen() {
  const draft = ui.draft ?? (ui.draft = { ...(state.settings ?? {}) })

  return h('div', { style: 'display:flex;flex-direction:column;flex:1;min-height:0' },
    sheetHead('Settings', () => {
      ui.screen = 'wallet'
      ui.draft = null
      ui.notice = ''
      render()
    }),
    h('main', { class: 'screen' },
      h('h2', { class: 'section-title', text: 'Display' }),
      h('label', { class: 'field' }, 'Fiat currency',
        h('select', { id: 'set-fiat', onchange: (e) => { draft.fiat = e.target.value } },
          FIATS.map((f) => h('option', { value: f, text: f, selected: draft.fiat === f ? 'selected' : null })))),
      h('label', { class: 'field', style: 'flex-direction:row;align-items:center;gap:8px' },
        h('input', { id: 'set-showfiat', type: 'checkbox', checked: draft.showFiat ? 'checked' : null, style: 'width:auto', onchange: (e) => { draft.showFiat = e.target.checked } }),
        'Show fiat values beside balances',
      ),
      h('label', { class: 'field' }, 'Coin shown first',
        h('select', { id: 'set-defaultcoin', onchange: (e) => { draft.defaultCoin = e.target.value } },
          (state.coins ?? []).map((c) => h('option', { value: c.id, text: c.id === 'ETH_BASE' ? 'Base' : c.symbol, selected: draft.defaultCoin === c.id ? 'selected' : null })))),

      h('button', { class: 'primary wide', text: 'Save settings', onclick: saveSettings }),
      ui.notice ? h('div', { class: 'chip', text: ui.notice }) : null,
      h('div', { class: 'error', id: 'set-err', text: '' }),

      h('h2', { class: 'section-title', text: 'Recovery phrases' }),
      h('div', { class: 'list' }, (state.wallets ?? []).map((w) => phraseRow(w))),
    ),
  )
}

function phraseRow(wallet) {
  const phrase = revealed[wallet.id]
  return h('div', { class: 'item stack', style: 'flex-direction:column;align-items:stretch;gap:10px' },
    h('div', { class: 'row' },
      h('div', { class: 'ident', style: `--swatch:${swatchFor(wallet.address)}`, text: (wallet.name ?? 'W').trim().slice(0, 2).toUpperCase() }),
      h('div', { class: 'grow' },
        h('div', { class: 'name', text: wallet.name }),
        h('div', { class: 'mono small faint', text: short(wallet.address) }),
      ),
      h('button', {
        class: 'iconbtn',
        title: phrase ? 'Hide phrase' : 'Show phrase',
        'aria-label': 'Show recovery phrase',
        onclick: () => togglePhrase(wallet),
      }, svg(ICON.eye)),
    ),
    phrase ? h('div', {},
      h('div', { class: 'warn danger', text: 'Anyone who reads this owns everything in this wallet.' }),
      h('div', { class: 'phrase', style: 'margin-top:8px' }, String(phrase).split(' ').map((word) => h('span', { text: word }))),
      h('button', {
        class: 'ghost small',
        style: 'align-self:flex-start;text-align:center;justify-content:center',
        text: 'Copy phrase',
        onclick: (event) => copyToClipboard(event, String(phrase), (button) => { if (button) button.textContent = 'Copied' }),
      }),
    ) : null,
  )
}

async function saveSettings() {
  try {
    await call('settings-set', ui.draft ?? {})
    ui.draft = null
    ui.notice = 'Saved'
    await refresh()
  } catch (err) {
    const node = document.getElementById('set-err')
    if (node) node.textContent = err.message
  }
}

// ---------------------------------------------------------------- setup -----

function renderSetup(onboarding) {
  const body = []
  if (setup.screen === 'create') body.push(...createPanel())
  else if (setup.screen === 'import') body.push(...importPanel())
  else body.push(choosePanel())

  if (onboarding) {
    app.append(
      h('main', { class: 'screen center' },
        h('div', { class: 'balance' },
          h('div', { class: 'amount', text: 'Cinder' }),
          h('div', { class: 'fiat', text: 'A disposable wallet for this browser.' }),
        ),
        ...body,
      ),
    )
    return
  }

  app.append(
    h('div', { style: 'display:flex;flex-direction:column;flex:1;min-height:0' },
      sheetHead('Add a wallet', () => { ui.screen = 'wallet'; setup = { screen: 'choose', mnemonic: '', words: 12, error: '' }; render() }),
      h('main', { class: 'screen' }, ...body),
    ),
  )
}

// Nothing is written to disk, so a browser restart takes every wallet with it.
// The person has to see that once, in red, and agree before the buttons work.
let warnedOk = false

function choosePanel() {
  const gate = (action) => () => {
    if (!warnedOk) return
    action()
  }
  return [
    h('div', { class: 'warn danger' },
      h('div', { text: 'Nothing is saved.' }),
      h('div', { class: 'small', style: 'margin-top:6px', text: 'Closing the browser wipes every wallet and the phrase. Save your recovery phrase now. Lost funds are your responsibility.' }),
    ),
    h('label', { class: 'field', style: 'flex-direction:row;align-items:center;gap:8px' },
      h('input', {
        type: 'checkbox',
        id: 'warn-ok',
        style: 'width:auto',
        checked: warnedOk ? 'checked' : null,
        onchange: (e) => { warnedOk = e.target.checked; render() },
      }),
      'I understand and agree',
    ),
    h('div', { class: 'stack' },
      h('button', { class: 'primary wide', text: 'Create a new wallet', onclick: gate(() => { setup = { screen: 'create', mnemonic: '', words: 12, error: '' }; render() }) }),
      h('button', { class: 'wide', text: 'Import a recovery phrase', onclick: gate(() => { setup = { screen: 'import', mnemonic: '', words: 12, error: '' }; render() }) }),
    ),
  ]
}

function createPanel() {
  if (!setup.mnemonic) {
    return [
      h('section', {},
        h('h2', { text: 'New recovery phrase' }),
        h('p', { class: 'small muted', text: 'Twelve words is the usual default. Twenty-four is longer to write down and harder to brute-force.' }),
        h('div', { class: 'row' },
          h('button', { class: 'pill', text: '12 words', onclick: () => generate(12) }),
          h('button', { class: 'pill', text: '24 words', onclick: () => generate(24) }),
        ),
      ),
      h('div', { class: 'error', text: setup.error }),
      h('button', { class: 'ghost small', text: 'Back', onclick: () => { setup = { screen: 'choose', mnemonic: '', words: 12, error: '' }; render() } }),
    ]
  }

  return [
    h('section', {},
      h('h2', { text: 'Write this down' }),
      h('p', { class: 'small muted', text: 'This is the only way back into the wallet. Keep it offline.' }),
      h('div', { class: 'phrase' }, setup.mnemonic.split(' ').map((w) => h('span', { text: w }))),
      h('button', {
        class: 'ghost small',
        style: 'align-self:flex-start;text-align:center;justify-content:center',
        text: 'Copy phrase',
        onclick: (event) => copyToClipboard(event, setup.mnemonic, (button) => { if (button) button.textContent = 'Copied' }),
      }),
    ),
    h('label', { class: 'field' }, 'Wallet name', h('input', { id: 'name', placeholder: 'Wallet 1', maxlength: '40' })),
    h('label', { class: 'field', style: 'flex-direction:row;align-items:center;gap:8px' },
      h('input', { id: 'wrote', type: 'checkbox' }),
      'I wrote the phrase down and stored it offline',
    ),
    h('div', { class: 'error', text: setup.error }),
    h('button', { class: 'primary wide', text: 'Create wallet', onclick: submitCreate }),
    h('button', {
      class: 'ghost small',
      text: 'Back',
      onclick: () => {
        // Back to the word-count choice, discarding the phrase shown on screen.
        setup.mnemonic = ''
        setup.error = ''
        render()
      },
    }),
  ]
}

function importPanel() {
  return [
    h('section', {},
      h('h2', { text: 'Recovery phrase' }),
      h('textarea', { id: 'phrase', placeholder: 'twelve or twenty-four words, separated by spaces' }),
    ),
    h('label', { class: 'field' }, 'Wallet name', h('input', { id: 'name', placeholder: 'Wallet 1', maxlength: '40' })),
    h('div', { class: 'error', text: setup.error }),
    h('button', { class: 'primary wide', text: 'Restore wallet', onclick: submitImport }),
    h('button', { class: 'ghost small', text: 'Back', onclick: () => { setup = { screen: 'choose', mnemonic: '', words: 12, error: '' }; render() } }),
  ]
}

function renderPasswordScreen() {
  app.append(
    h('main', { class: 'screen center' },
      h('div', { class: 'balance' },
        h('div', { class: 'amount', text: 'Password' }),
        h('div', { class: 'fiat', text: 'This wallet was created with the older password format.' }),
      ),
      h('label', { class: 'field' }, 'Password', h('input', { id: 'pw', type: 'password' })),
      h('div', { class: 'error', id: 'pw-err', text: '' }),
      h('button', { class: 'primary wide', text: 'Unlock', onclick: submitUnlock }),
    ),
  )
  const input = app.querySelector('#pw')
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') submitUnlock()
  })
  input?.focus()
}

// --------------------------------------------------------------- actions ----

async function afterRender() {
  if (ui.screen === 'receive') await drawQr()
  if (ui.screen === 'send') {
    await ensureSendData()
    return
  }
  if (ui.screen === 'history') await ensureHistory()
  if (state.balances && state.prices) return

  const [balances, prices] = await Promise.all([
    state.balances ? Promise.resolve(state.balances) : loadBalances(),
    state.prices ? Promise.resolve(state.prices) : loadPrices(),
  ])
  state.balances = state.balances ?? balances
  state.prices = state.prices ?? prices
  render()
}

async function loadBalances() {
  const coins = state.coins ?? []
  const results = await Promise.all(
    coins.map(async (c) => {
      const r = await call('coin-balance', { coinId: c.id }).catch(() => null)
      return [c.id, r?.ok ? String(r.display ?? '0') : null]
    }),
  )
  return Object.fromEntries(results)
}

async function loadPrices() {
  return call('prices').catch(() => null)
}

/** What the send sheet needs before it can offer percentages or a fee. */
async function ensureSendData() {
  const c = selectedCoin()
  if (!c) return
  if (coinUi.maxRaw === undefined) {
    const result = await call('coin-max', { coinId: c.id }).catch(() => null)
    coinUi.maxRaw = result?.ok ? result.raw : '0'
    render()
    return
  }
  if (!coinUi.feeText) refreshFeePreview(c)
}

/**
 * The on-chain list for the whole wallet, fetched once per wallet.
 *
 * `loaded` is the latch that keeps this from becoming a fetch loop: afterRender()
 * runs on every render, so without it each keystroke-free redraw would start six
 * explorer requests. The pending object is compared afterwards because a wallet
 * switch or a lock during the fetch invalidates the answer on its way back.
 */
async function ensureHistory() {
  if (ui.history.loaded || ui.history.busy) return
  const pending = { ...ui.history, busy: true, err: '' }
  ui.history = pending
  render()

  const result = await call('chain-history').catch((err) => ({ ok: false, err: err.message }))
  if (ui.history !== pending) return
  ui.history = {
    busy: false,
    loaded: true,
    items: Array.isArray(result?.items) ? result.items : [],
    sources: result?.sources ?? {},
    // Why a coin failed, and which coins are showing rows kept from before, so
    // the strip can distinguish "down" from "cached" from "no such API".
    reasons: result?.reasons ?? {},
    cached: result?.cached ?? {},
    err: result?.ok === false ? result.err || 'Could not read the history just now. Try again.' : '',
  }
  render()
}

async function drawQr() {
  const c = selectedCoin()
  const canvas = document.getElementById('qr')
  if (!canvas || !c?.address) return
  try {
    await QRCode.toCanvas(canvas, c.address, { width: 176, margin: 0, color: { dark: '#0c0c0e', light: '#ffffff' } })
  } catch {
    /* a QR that will not draw must not break the screen */
  }
}

async function generate(words) {
  try {
    const { mnemonic } = await call('generate', { words })
    setup = { ...setup, mnemonic, words, error: '' }
  } catch (err) {
    setup = { ...setup, error: err.message }
  }
  render()
}

async function submitCreate() {
  const name = document.getElementById('name')?.value ?? ''
  const wrote = document.getElementById('wrote')?.checked
  if (!wrote) {
    setup = { ...setup, error: 'Tick the box once the phrase is written down.' }
    return render()
  }
  try {
    await call('create', { mnemonic: setup.mnemonic, name, words: setup.words })
    setup = { screen: 'choose', mnemonic: '', words: 12, error: '' }
    ui.screen = 'wallet'
    await refresh()
  } catch (err) {
    setup = { ...setup, error: err.message }
    render()
  }
}

async function submitImport() {
  const mnemonic = document.getElementById('phrase')?.value ?? ''
  const name = document.getElementById('name')?.value ?? ''
  try {
    const { valid } = await call('validate', { mnemonic })
    if (!valid) {
      setup = { ...setup, error: 'That is not a valid BIP39 phrase. Check the words and their order.' }
      return render()
    }
    await call('create', { mnemonic, name })
    setup = { screen: 'choose', mnemonic: '', words: 12, error: '' }
    ui.screen = 'wallet'
    await refresh()
  } catch (err) {
    setup = { ...setup, error: err.message }
    render()
  }
}

async function submitUnlock() {
  const password = document.getElementById('pw')?.value ?? ''
  try {
    await call('unlock', { password })
    await refresh()
  } catch (err) {
    const node = document.getElementById('pw-err')
    if (node) node.textContent = err.message
  }
}

async function doSend(c) {
  coinUi.error = ''
  coinUi.txid = null
  coinUi.txidUrl = null
  try {
    const result = await call('coin-send', { coinId: c.id, to: String(coinUi.to).trim(), amount: String(coinUi.amount).trim() })
    coinUi.txid = result.txid
    coinUi.txidUrl = result.url ?? null
    coinUi.to = ''
    coinUi.amount = ''
    coinUi.maxRaw = undefined
    coinUi.feeText = null
    state.balances = null
    state.history = null
    ui.history = freshHistory()
    await refresh()
  } catch (err) {
    coinUi.error = err.message
    render()
  }
}

async function saveRename(wallet) {
  const input = document.getElementById(`rename-${wallet.id}`)
  const name = (input?.value ?? '').trim()
  if (!name) return
  try {
    await call('rename', { id: wallet.id, name })
    ui.renaming = null
    await refresh()
  } catch (err) {
    coinUi.error = err.message
    render()
  }
}

async function togglePhrase(wallet) {
  if (revealed[wallet.id]) {
    delete revealed[wallet.id]
    return render()
  }
  try {
    const res = await call('export-phrase', { id: wallet.id })
    revealed[wallet.id] = res.mnemonic
  } catch (err) {
    revealed[wallet.id] = `(${err.message})`
  }
  render()
}

// ------------------------------------------------------------------ boot ----

api.runtime.onMessage.addListener((msg) => {
  if (msg?.kind === 'event' || msg?.kind === 'ui') refresh().catch(() => {})
})

refresh().catch((err) => {
  app.replaceChildren(h('main', { class: 'screen center' }, h('div', { class: 'error', text: err.message })))
})
