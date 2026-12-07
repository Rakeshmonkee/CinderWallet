// Boots the real, built service-worker bundle against a stub `chrome` and a
// stub MV3 world. This is the only check that the *bundle* — vendor code
// included — evaluates and answers a message in a worker-shaped environment.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const CODE = readFileSync(new URL('../dist/background.js', import.meta.url), 'utf8')

function areaFor(map) {
  return {
    async get(keys) {
      if (typeof keys === 'string') return map.has(keys) ? { [keys]: map.get(keys) } : {}
      if (Array.isArray(keys)) {
        const out = {}
        for (const k of keys) if (map.has(k)) out[k] = map.get(k)
        return out
      }
      return Object.fromEntries(map)
    },
    async set(obj) {
      for (const [k, v] of Object.entries(obj)) map.set(k, v)
    },
    async remove(key) {
      for (const k of [].concat(key)) map.delete(k)
    },
  }
}

function installFakeChrome() {
  const listeners = []
  const windowListeners = []
  const local = new Map()
  const session = new Map()
  // How many normal windows the fake browser has open. Chrome keeps the process
  // (and chrome.storage.session) alive after the last one closes, which is the
  // behaviour the worker has to defend against.
  const state = { windows: 1 }

  globalThis.chrome = {
    storage: {
      local: areaFor(local),
      session: { ...areaFor(session), setAccessLevel: async () => {} },
    },
    alarms: {
      create: async () => {},
      clear: async () => true,
      onAlarm: { addListener() {} },
    },
    runtime: {
      onMessage: { addListener: (fn) => listeners.push(fn) },
      onInstalled: { addListener() {} },
      sendMessage: async () => {},
      getURL: (p) => `chrome-extension://test/${p}`,
    },
    tabs: { query: async () => [], sendMessage: async () => {} },
    windows: {
      create: async () => ({ id: 1 }),
      remove: async () => {},
      getAll: async () => (state.windows > 0 ? [{ id: 1, type: 'normal' }] : []),
      onRemoved: { addListener: (fn) => windowListeners.push(fn) },
    },
  }
  return { listeners, windowListeners, local, session, state }
}

test('the built worker boots and answers a status request', async () => {
  const { listeners } = installFakeChrome()
  // Service-worker-shaped scope: no window, no document, no localStorage.
  assert.equal(typeof globalThis.window, 'undefined')

  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 100))

  assert.equal(listeners.length, 1, 'the worker should register exactly one onMessage listener')

  const reply = await new Promise((resolve) => {
    const handled = listeners[0]({ kind: 'wallet', action: 'status' }, { origin: 'https://example.test' }, resolve)
    assert.equal(handled, true, 'the listener must keep the channel open for an async reply')
  })

  assert.equal(reply.error, undefined)
  assert.deepEqual(reply.result.wallets, [])
  assert.equal(reply.result.unlocked, false)
  assert.equal(reply.result.chainId, 1)
  assert.ok(Array.isArray(reply.result.chains))
})

test('a wallet created without a password is usable at once and reveals its phrase', async () => {
  const { listeners } = installFakeChrome()
  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 100))

  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const send = (action, payload) => new Promise((resolve) => listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))

  const created = await send('create', { mnemonic: MNEMONIC, name: 'NoPassword' })
  assert.equal(created.error, undefined, `create failed: ${created.error?.message}`)

  const status = await send('status', {})
  assert.equal(status.result.unlocked, true, 'with no password the wallet should already be open')

  const revealed = await send('export-phrase', {})
  assert.equal(revealed.error, undefined)
  assert.equal(revealed.result.mnemonic, MNEMONIC, 'the settings page must be able to show the phrase')
  assert.equal(revealed.result.needsPassword, false)
})

test('settings round-trip through the worker', async () => {
  const { listeners } = installFakeChrome()
  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 100))
  const send = (action, payload) => new Promise((resolve) => listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))

  const defaults = await send('settings-get', {})
  assert.equal(defaults.result.settings.fiat, 'USD')
  assert.equal(defaults.result.settings.showFiat, true)

  const saved = await send('settings-set', { fiat: 'EUR', showFiat: false, autoLockMinutes: 30, defaultCoin: 'SOL' })
  assert.equal(saved.error, undefined)

  const after = await send('settings-get', {})
  assert.equal(after.result.settings.fiat, 'EUR')
  assert.equal(after.result.settings.showFiat, true, 'showFiat is not persisted')
  assert.equal(after.result.settings.autoLockMinutes, 5, 'auto-lock is not persisted')
  assert.equal(after.result.settings.defaultCoin, 'BTC', 'default coin is not persisted')
})

test('a dApp can add a known chain and is refused an unknown one', async () => {
  const { listeners } = installFakeChrome()
  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 120))

  const rpc = (method, params) =>
    new Promise((resolve) => listeners[0]({ kind: 'rpc', id: 1, method, params }, { origin: 'https://app.uniswap.org' }, resolve))

  // EIP-5792 capabilities must be answered locally, not bounced to a node.
  const caps = await rpc('wallet_getCapabilities', [])
  assert.equal(caps.error, undefined)
  assert.deepEqual(caps.result, {})

  // Base is ours: adding it is the same act as switching to it.
  const base = await rpc('wallet_addEthereumChain', [{ chainId: '0x2105', chainName: 'Base' }])
  assert.equal(base.error, undefined, `adding Base failed: ${base.error?.message}`)

  // The bridge chains a dApp asks for before it will quote.
  for (const [hex, id] of [['0xa4b1', 42161], ['0xa', 10], ['0x89', 137]]) {
    const swapped = await rpc('wallet_switchEthereumChain', [{ chainId: hex }])
    assert.equal(swapped.error, undefined, `switch to ${hex} failed: ${swapped.error?.message}`)
    const now = await rpc('eth_chainId', [])
    assert.equal(now.result, hex, `wallet should be on chain ${id}`)
  }

  // Anything else is refused with 4902, the code dApps already understand.
  const avalanche = await rpc('wallet_addEthereumChain', [{ chainId: '0xa86a', chainName: 'Avalanche' }])
  assert.equal(avalanche.error?.code, 4902)
  assert.match(avalanche.error.message, /0xa86a/, 'the message names the chain that was asked for')
  assert.match(avalanche.error.message, /0x38/, 'and lists the chains the wallet does carry')

  const chain = await rpc('eth_chainId', [])
  assert.equal(chain.result, '0x89', 'the wallet stayed on the last supported chain')
})

test('a dApp can revoke its own permission', async () => {
  const { listeners } = installFakeChrome()
  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 120))

  const rpc = (method, params) =>
    new Promise((resolve) => listeners[0]({ kind: 'rpc', id: 1, method, params }, { origin: 'https://app.uniswap.org' }, resolve))

  const revoked = await rpc('wallet_revokePermissions', [{ eth_accounts: {} }])
  assert.equal(revoked.error, undefined)

  const accounts = await rpc('eth_accounts', [])
  assert.deepEqual(accounts.result, [], 'after revoking, the site sees no accounts')
})

test('an rpc call from a page is refused with a wallet error, not a crash', async () => {
  const { listeners } = installFakeChrome()
  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 100))

  const reply = await new Promise((resolve) => {
    listeners[0]({ kind: 'rpc', id: 1, method: 'eth_requestAccounts' }, { origin: 'https://example.test' }, resolve)
  })

  // Locked wallet: 4100, and never an unhandled rejection.
  assert.ok(reply.error, 'expected an error object')
  assert.equal(reply.error.code, 4100)
  assert.match(reply.error.message, /locked/i)
})

test('creating a wallet derives an address for all five coins', async () => {
  const { listeners } = installFakeChrome()
  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 100))

  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const created = await new Promise((resolve) => {
    listeners[0](
      { kind: 'wallet', action: 'create', payload: { mnemonic: MNEMONIC, password: 'a-long-password', name: 'Test' } },
      {},
      resolve,
    )
  })
  assert.equal(created.error, undefined, `create failed: ${created.error?.message}`)

  const coins = await new Promise((resolve) => listeners[0]({ kind: 'wallet', action: 'coins' }, {}, resolve))
  assert.equal(coins.error, undefined)
  const byId = Object.fromEntries(coins.result.coins.map((c) => [c.id, c]))

  assert.equal(byId.BTC.address, 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu')
  assert.equal(byId.ETH.address, '0x9858EfFD232B4033E47d90003D41EC34EcaEda94')
  assert.equal(byId.ETH_BASE.address, byId.ETH.address, 'ETH and Base share one address')
  assert.match(byId.LTC.address, /^ltc1q/)
  assert.match(byId.SOL.address, /^[1-9A-HJ-NP-Za-km-z]{32,44}$/)
  for (const c of coins.result.coins) assert.ok(c.address, `${c.id} has no address`)
})

test('wallets can be added, switched and deleted', async () => {
  const { listeners } = installFakeChrome()
  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 100))

  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const send = (action, payload) =>
    new Promise((resolve) => listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))

  const first = await send('create', { mnemonic: MNEMONIC, password: 'password-one', name: 'One' })
  assert.equal(first.error, undefined)
  const second = await send('create', { mnemonic: MNEMONIC, password: 'password-two', name: 'Two' })
  assert.equal(second.error, undefined)

  let status = await send('status', {})
  assert.equal(status.result.wallets.length, 2)

  const switched = await send('switch', { id: first.result.id })
  assert.equal(switched.error, undefined)
  status = await send('status', {})
  assert.equal(status.result.activeId, first.result.id)
  assert.equal(status.result.unlocked, false, 'switching wallets locks the current one')

  const deleted = await send('delete', { id: second.result.id })
  assert.equal(deleted.error, undefined)
  status = await send('status', {})
  assert.equal(status.result.wallets.length, 1)
  assert.equal(status.result.wallets[0].name, 'One')
})


test('chain history falls back to what each coin last answered, keyed per wallet', async () => {
  const { listeners, local } = installFakeChrome()
  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 100))

  const send = (action, payload) =>
    new Promise((resolve) => listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))

  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const created = await send('create', { mnemonic: MNEMONIC, password: 'a-long-password', name: 'Cache' })
  assert.equal(created.error, undefined, `create failed: ${created.error?.message}`)
  const walletId = (await send('status', {})).result.activeId
  assert.ok(walletId, 'the wallet has an id to key its cache with')

  const asJson = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

  // One Base row, plus silence from every other chain, so the assertions below
  // are about substitution and nothing else.
  const baseRow = {
    hash: `0x${'ab'.repeat(32)}`,
    value: '500000000000000000',
    status: 'ok',
    timestamp: '2026-12-07T05:00:00.000000Z',
    from: { hash: '0x00000000000000000000000000000000000000aa' },
    to: { hash: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94' },
  }

  // Base answers, then stops answering the way its Blockscout instance does
  // behind Cloudflare. Nothing else changes.
  let baseRefuses = false
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('mempool.space') || u.includes('litecoinspace')) return asJson([])
    if (u.includes('eth.blockscout.com')) return asJson({ items: [] })
    if (u.includes('solana-rpc')) return asJson({ jsonrpc: '2.0', id: 1, result: [] })
    if (u.includes('base.blockscout.com')) {
      if (baseRefuses) return new Response('<!doctype html><title>Just a moment...</title>', { status: 403 })
      return asJson({ items: [baseRow] })
    }
    throw new Error(`unexpected request: ${u}`)
  }

  try {
    const first = await send('chain-history', {})
    assert.equal(first.error, undefined, `chain-history failed: ${first.error?.message}`)
    assert.equal(first.result.sources.ETH_BASE, 'ok')
    assert.equal(first.result.items.filter((i) => i.coinId === 'ETH_BASE').length, 1)

    // Per wallet *and* per coin: switching wallets can never surface another
    // wallet's transactions.
    const keys = [...local.keys()]
    assert.ok(keys.includes(`historyCache:${walletId}:ETH_BASE`), `expected a per-wallet key, got ${keys.join(', ')}`)

    baseRefuses = true
    const second = await send('chain-history', {})
    assert.equal(second.result.sources.ETH_BASE, 'error', 'the refresh itself is still reported as failed')
    assert.equal(second.result.reasons.ETH_BASE, 'HTTP 403', 'and says why')
    assert.ok(Number.isFinite(Date.parse(second.result.cached.ETH_BASE)), 'the coin is named as served from cache')

    // The row that Base gave us earlier is back, unchanged, in the merged list.
    const base = second.result.items.filter((i) => i.coinId === 'ETH_BASE')
    assert.equal(base.length, 1, 'the cached Base row is substituted for the empty fetch')
    assert.equal(base[0].txid, baseRow.hash)
    assert.equal(base[0].direction, 'in')
    assert.equal(base[0].address, '0x9858EfFD232B4033E47d90003D41EC34EcaEda94')
    assert.equal(second.result.cached.BNB, undefined, 'a chain with no API at all is never "cached"')
  } finally {
    globalThis.fetch = realFetch
  }
})

test('a cached history row is re-sorted newest first and capped at the limit', async () => {
  const { listeners } = installFakeChrome()
  new Function(CODE)()
  await new Promise((resolve) => setTimeout(resolve, 100))

  const send = (action, payload) =>
    new Promise((resolve) => listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))
  const asJson = (body) => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const created = await send('create', { mnemonic: MNEMONIC, password: 'a-long-password', name: 'Merge' })
  assert.equal(created.error, undefined)

  // Three Base rows, newest first, and one much newer ETH row that answers both
  // times. The cached rows must land in time order, not appended at the end.
  const baseRows = [3, 2, 1].map((n) => ({
    hash: `0x${String(n).repeat(64)}`,
    value: '1',
    status: 'ok',
    timestamp: `2026-12-0${n}T00:00:00.000000Z`,
    from: { hash: '0x00000000000000000000000000000000000000aa' },
    to: { hash: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94' },
  }))
  const ethRow = {
    hash: `0x${'ee'.repeat(32)}`,
    value: '1',
    status: 'ok',
    timestamp: '2026-12-09T00:00:00.000000Z',
    from: { hash: '0x00000000000000000000000000000000000000aa' },
    to: { hash: '0x9858EfFD232B4033E47d90003D41EC34EcaEda94' },
  }

  let baseRefuses = false
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const u = String(url)
    if (u.includes('mempool.space') || u.includes('litecoinspace')) return asJson([])
    if (u.includes('solana-rpc')) return asJson({ jsonrpc: '2.0', id: 1, result: [] })
    if (u.includes('eth.blockscout.com')) return asJson({ items: [ethRow] })
    if (u.includes('base.blockscout.com')) {
      return baseRefuses ? new Response('nope', { status: 503 }) : asJson({ items: baseRows })
    }
    throw new Error(`unexpected request: ${u}`)
  }

  try {
    const first = await send('chain-history', { limit: 40 })
    assert.equal(first.result.items.filter((i) => i.coinId === 'ETH_BASE').length, 3)

    baseRefuses = true
    const merged = await send('chain-history', { limit: 40 })
    const order = merged.result.items.map((i) => i.at)
    assert.deepEqual(order, [...order].sort().reverse(), 'the merged list is newest first')
    assert.equal(merged.result.items[0].coinId, 'ETH', 'the fresh ETH row is still the newest')
    assert.equal(merged.result.items.filter((i) => i.coinId === 'ETH_BASE').length, 3)

    // The cap applies after substitution, not before.
    const capped = await send('chain-history', { limit: 2 })
    assert.equal(capped.result.items.length, 2)
    assert.equal(capped.result.items[0].coinId, 'ETH')
    assert.equal(capped.result.items[1].coinId, 'ETH_BASE')
    assert.equal(capped.result.items[1].txid, `0x${'3'.repeat(64)}`, 'the newest cached Base row survives the cap')
  } finally {
    globalThis.fetch = realFetch
  }
})


test('nothing that can unlock a wallet is written to the disk area', async () => {
  const world = installFakeChrome()
  new Function(CODE)()
  await new Promise((r) => setTimeout(r, 120))

  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const send = (action, payload) =>
    new Promise((resolve) => world.listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))

  const created = await send('create', { mnemonic: MNEMONIC, name: 'Session only' })
  assert.equal(created.error, undefined, `create failed: ${created.error?.message}`)

  const onDisk = [...world.local.keys()]
  assert.deepEqual(onDisk.filter((k) => k.startsWith('vault:')), [], 'no sealed phrase on disk')
  assert.equal(onDisk.includes('deviceKey'), false, 'no device key on disk')
  assert.equal(onDisk.includes('wallets'), false, 'no wallet list on disk')
  assert.equal(onDisk.includes('activeId'), false, 'no active wallet id on disk')

  const inMemory = [...world.session.keys()]
  assert.ok(inMemory.some((k) => k.startsWith('vault:')), 'the vault lives in the session area')
  assert.ok(inMemory.includes('deviceKey'), 'and so does the key that opens it')
  assert.ok(inMemory.includes('wallets'), 'and the wallet list')
})

test('closing the browser takes the phrase with it', async () => {
  const first = installFakeChrome()
  new Function(CODE)()
  await new Promise((r) => setTimeout(r, 120))
  const send1 = (action, payload) =>
    new Promise((resolve) => first.listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))

  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const created = await send1('create', { mnemonic: MNEMONIC, name: 'Gone' })
  assert.equal(created.error, undefined, `create failed: ${created.error?.message}`)
  assert.equal((await send1('status', {})).result.unlocked, true, 'usable in this session')
  assert.equal((await send1('export-phrase', {})).result.mnemonic, MNEMONIC, 'and readable here')

  // A browser restart: the same disk, and a brand-new memory area.
  const second = installFakeChrome()
  new Function(CODE)()
  await new Promise((r) => setTimeout(r, 120))
  const send2 = (action, payload) =>
    new Promise((resolve) => second.listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))

  const status = await send2('status', {})
  assert.deepEqual(status.result.wallets, [], 'the wallet list is gone with the session')
  assert.equal(status.result.unlocked, false, 'and nothing is unlocked')
  const reveal = await send2('export-phrase', {})
  assert.ok(reveal.error, 'there is no phrase left to export')
})

test('a vault written to disk by an older build is deleted at startup', async () => {
  const world = installFakeChrome()
  world.local.set('vault:abc123', { kdf: 'raw-key', cipher: 'chacha20poly1305', data: 'deadbeef' })
  world.local.set('deviceKey', 'aa'.repeat(32))
  world.local.set('wallets', [{ id: 'abc123', name: 'Old build' }])
  world.local.set('activeId', 'abc123')
  world.local.set('settings', { fiat: 'EUR' })
  world.local.set('connections', { 'https://a.test': {} })

  new Function(CODE)()
  await new Promise((r) => setTimeout(r, 200))

  const left = [...world.local.keys()]
  assert.equal(left.includes('vault:abc123'), false, 'the sealed phrase is deleted')
  assert.equal(left.includes('deviceKey'), false, 'the device key is deleted')
  assert.equal(left.includes('wallets'), false, 'the wallet list is deleted')
  assert.equal(left.includes('activeId'), false, 'the active id is deleted')
  assert.equal(left.includes('connections'), false, 'a grant for a wallet that is gone goes too')
  assert.equal(left.includes('settings'), true, 'settings are not secrets and stay')
})


test('closing the last window wipes the session even though Chrome keeps running', async () => {
  const world = installFakeChrome()
  new Function(CODE)()
  await new Promise((r) => setTimeout(r, 120))

  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const send = (action, payload) =>
    new Promise((resolve) => world.listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))

  const created = await send('create', { mnemonic: MNEMONIC, name: 'Closing' })
  assert.equal(created.error, undefined, `create failed: ${created.error?.message}`)
  assert.equal((await send('status', {})).result.unlocked, true)
  assert.ok(world.windowListeners.length >= 1, 'the worker watches for windows closing')

  // The last window closes but the process lives on, so storage.session would
  // survive on its own. The listener has to clear it explicitly. Every registered
  // window listener is fired: one of them belongs to the approval flow.
  world.state.windows = 0
  for (const fn of world.windowListeners) await fn(1)
  await new Promise((r) => setTimeout(r, 50))

  assert.deepEqual([...world.session.keys()], [], 'the session area holds nothing')
  const status = await send('status', {})
  assert.deepEqual(status.result.wallets, [], 'the wallet list is gone')
  assert.equal(status.result.unlocked, false, 'and nothing is unlocked')
  const reveal = await send('export-phrase', {})
  assert.ok(reveal.error, 'there is no phrase left to export')
})

test('a second window still open does not wipe the session', async () => {
  const world = installFakeChrome()
  new Function(CODE)()
  await new Promise((r) => setTimeout(r, 120))

  const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
  const send = (action, payload) =>
    new Promise((resolve) => world.listeners[0]({ kind: 'wallet', action, payload }, {}, resolve))

  const created = await send('create', { mnemonic: MNEMONIC, name: 'Kept' })
  assert.equal(created.error, undefined)

  // Two windows were open; one closes. That is not a request to forget.
  world.state.windows = 1
  for (const fn of world.windowListeners) await fn(1)
  await new Promise((r) => setTimeout(r, 50))

  assert.equal((await send('status', {})).result.unlocked, true, 'the wallet survives')
  assert.ok(world.session.size > 0, 'the session area is untouched')
})
