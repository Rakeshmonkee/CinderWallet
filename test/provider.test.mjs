// The provider runs in the page's own world, where several wallets compete for
// window.ethereum. These tests pin the behaviour that matters: discovery must
// survive another wallet owning that property.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'

const CODE = readFileSync(new URL('../dist/provider.js', import.meta.url), 'utf8')

function boot({ lockEthereum = false } = {}) {
  const dom = new JSDOM('<!doctype html><html><body></body></html>', {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://app.uniswap.org/swap',
  })
  const announced = []
  dom.window.addEventListener('eip6963:announceProvider', (event) => announced.push(event.detail))

  if (lockEthereum) {
    // What Phantom/Rainbow do: take window.ethereum and never let go.
    Object.defineProperty(dom.window, 'ethereum', { value: { isPhantom: true }, configurable: false })
  }

  dom.window.eval(CODE)
  return { dom, announced }
}

test('announces EIP-6963 even when another wallet owns window.ethereum', () => {
  const { dom, announced } = boot({ lockEthereum: true })

  assert.ok(announced.length >= 1, 'the announcement must fire regardless of window.ethereum')
  const { info, provider } = announced[0]
  assert.equal(info.name, 'Cinder')
  assert.equal(info.rdns, 'dev.stormdc.cinder')
  assert.equal(typeof info.uuid, 'string')
  assert.match(info.icon, /^data:image\/svg\+xml;base64,/, 'EIP-6963 requires a data-URI icon')
  assert.equal(typeof provider.request, 'function', 'the announced provider is usable')

  // The other wallet keeps its property instead of being clobbered.
  assert.equal(dom.window.ethereum.isPhantom, true)
  assert.equal(dom.window.__cinder.ethereum, false, 'the diagnostic says we do not own it')
  assert.equal(dom.window.__cinder.eip6963, true)
})

test('also answers a late eip6963:requestProvider', () => {
  const { dom, announced } = boot({ lockEthereum: true })
  const before = announced.length
  dom.window.dispatchEvent(new dom.window.Event('eip6963:requestProvider'))
  assert.ok(announced.length > before, 'a request re-announces')
})

test('installs window.ethereum when the slot is free, and exposes the provider', () => {
  const { dom, announced } = boot({})

  assert.ok(announced.length >= 1)
  assert.equal(dom.window.ethereum?.isCinder, true)
  assert.equal(dom.window.__cinder.ethereum, true)
  assert.equal(typeof dom.window.ethereum.request, 'function')
})

test('marks the shared DOM and survives being evaluated twice', () => {
  const { dom, announced } = boot({})
  // The marker content.js checks before its fallback injection.
  assert.equal(dom.window.document.documentElement.dataset.cinderProvider, 'main')

  const before = announced.length
  // A second copy must not throw and must not re-announce.
  dom.window.eval(CODE)
  assert.equal(announced.length, before, 'the install guard stops a duplicate provider')
})

test('a wallet error reaches the caller with its code and message', async () => {
  const { dom } = boot({})
  const seen = []
  dom.window.addEventListener('message', (event) => {
    if (event.data?.channel === 'flipper-wallet' && event.data.dir === 'page->content') seen.push(event.data)
  })

  const promise = dom.window.ethereum.request({ method: 'wallet_switchEthereumChain', params: [{ chainId: '0xa86a' }] })
  await new Promise((resolve) => setTimeout(resolve, 10))

  const entry = seen.find((m) => m.method === 'wallet_switchEthereumChain')
  assert.ok(entry, 'the request reached the page channel')

  // The provider only trusts messages whose source is its own window, so the
  // reply is dispatched with the source set rather than posted to itself.
  dom.window.dispatchEvent(
    new dom.window.MessageEvent('message', {
      data: { channel: 'flipper-wallet', dir: 'content->page', id: entry.id, error: { code: 4902, message: 'Cinder does not serve chain 0xa86a' } },
      source: dom.window,
    }),
  )

  await assert.rejects(promise, (err) => {
    assert.equal(err.code, 4902)
    assert.match(err.message, /0xa86a/)
    return true
  })
})

test('the provider bundle uses no extension APIs — it runs in the page world', () => {
  // In a MAIN-world script `chrome.runtime` does not exist; a single reference
  // would throw and take the whole provider down.
  assert.equal(/chrome\.(runtime|storage|tabs|windows|alarms|scripting)/.test(CODE), false)
  assert.equal(/chrome\.runtime\.getURL/.test(CODE), false)
})

test('carries the legacy flags dApps gate on, and enumerates via EIP-5749', () => {
  const { dom } = boot({ lockEthereum: true })

  assert.equal(dom.window.__cinder.isMetaMaskCompatible ?? true, true)
  const evm = dom.window.evmproviders
  assert.ok(evm, 'window.evmproviders is set')
  assert.equal(typeof evm.cinder.provider.request, 'function')
  assert.equal(evm.cinder.info.name, 'Cinder')
  assert.ok(Array.isArray(evm.providers), 'a providers array is exposed')
  assert.equal(evm.providers.length, 1)
})

test('the injected provider reports isMetaMask so legacy detection finds it', () => {
  const { dom } = boot({})
  assert.equal(dom.window.ethereum.isMetaMask, true)
  assert.equal(dom.window.ethereum.isCinder, true, 'and still says who it actually is')
})
