// Recent history: one dead explorer must not cost the user the ones that work,
// amounts must be exact, and the list must read newest first.
import test from 'node:test'
import assert from 'node:assert/strict'
import { fetchHistory } from '../src/history.js'

const json = (body) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })

const BTC = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const EVM = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'
const SOL = 'HAgk14JpMQLgt6rVgv7cBQFJWFto5Dqxi472uT3DKpqk'

const byTxid = (items, txid) => items.find((i) => i.txid === txid)

test('BTC: net effect decides direction and amount, change is not income', async () => {
  const txs = [
    {
      // 100000 sat in from us, 60000 to someone, 30000 change back: 0.0007 out.
      txid: 'aa'.repeat(32),
      vin: [{ prevout: { scriptpubkey_address: BTC, value: 100000 } }],
      vout: [
        { scriptpubkey_address: 'bc1qsomeoneelse000000000000000000000000000', value: 60000 },
        { scriptpubkey_address: BTC, value: 30000 },
      ],
      status: { confirmed: true, block_time: 1700000000 },
    },
    {
      txid: 'bb'.repeat(32),
      vin: [{ prevout: { scriptpubkey_address: 'bc1qsender0000000000000000000000000000000', value: 50000 } }],
      vout: [
        { scriptpubkey_address: BTC, value: 45000 },
        { scriptpubkey_address: 'bc1qsender0000000000000000000000000000000', value: 5000 },
      ],
      status: { confirmed: true, block_time: 1700001000 },
    },
  ]

  const out = await fetchHistory({
    addresses: { BTC },
    fetchImpl: async (url) => {
      assert.match(String(url), /mempool\.space\/api\/address\/.+\/txs/)
      return json(txs)
    },
  })

  assert.equal(out.ok, true)
  assert.equal(out.sources.BTC, 'ok')
  assert.equal(out.items.length, 2)

  const outgoing = byTxid(out.items, 'aa'.repeat(32))
  assert.equal(outgoing.direction, 'out')
  assert.equal(outgoing.amountFormatted, '0.0007')

  const incoming = byTxid(out.items, 'bb'.repeat(32))
  assert.equal(incoming.direction, 'in')
  assert.equal(incoming.amountFormatted, '0.00045')

  // Every row carries the address it was fetched for: one list mixes all coins,
  // so a row is only readable next to its own address.
  assert.equal(outgoing.address, BTC)
  assert.equal(incoming.address, BTC)

  assert.equal(outgoing.at, '2023-11-14T22:13:20.000Z')
  assert.equal(outgoing.status, 'confirmed')
  assert.equal(outgoing.url, `https://mempool.space/tx/${'aa'.repeat(32)}`)
  assert.equal(outgoing.symbol, 'BTC')
  assert.equal(outgoing.network, 'Bitcoin')
})

test('EVM (Blockcout v2): 18 decimals, direction from from.hash, case-insensitive', async () => {
  const items = [
    {
      hash: '0x' + '11'.repeat(32),
      value: '1500000000000000', // 0.0015 ETH
      status: 'ok',
      timestamp: '2026-12-07T04:36:47.000000Z',
      from: { hash: EVM.toLowerCase() }, // wallet holds a checksummed address
      to: { hash: '0x0000000000000000000000000000000000000001' },
    },
    {
      hash: '0x' + '22'.repeat(32),
      value: '2000000000000000000', // 2 ETH
      status: 'ok',
      timestamp: '2026-12-07T04:30:00.000000Z',
      from: { hash: '0x0000000000000000000000000000000000000002' },
      to: { hash: EVM.toUpperCase().replace('0X', '0x') },
    },
    {
      hash: '0x' + '33'.repeat(32),
      value: '1', // one wei, to prove the 18th decimal survives
      status: 'ok',
      timestamp: '2026-12-07T04:20:00.000000Z',
      from: { hash: '0x0000000000000000000000000000000000000003' },
      to: { hash: EVM },
    },
    {
      hash: '0x' + '44'.repeat(32),
      value: '500000000000000000',
      status: 'pending',
      timestamp: '2026-12-07T04:40:00.000000Z',
      from: { hash: EVM },
      to: { hash: '0x0000000000000000000000000000000000000004' },
    },
  ]

  const out = await fetchHistory({
    addresses: { ETH: EVM },
    fetchImpl: async (url) => {
      assert.match(String(url), /eth\.blockscout\.com\/api\/v2\/addresses\/.+\/transactions/)
      return json({ items, next_page_params: null })
    },
  })

  assert.equal(out.sources.ETH, 'ok')
  assert.equal(out.items.length, 4)

  const sent = byTxid(out.items, '0x' + '11'.repeat(32))
  assert.equal(sent.direction, 'out')
  assert.equal(sent.amountFormatted, '0.0015')
  assert.equal(sent.address, EVM, 'the EVM row carries the address it was fetched for')

  const got = byTxid(out.items, '0x' + '22'.repeat(32))
  assert.equal(got.direction, 'in', 'checksummed to-address still matches')
  assert.equal(got.amountFormatted, '2')

  assert.equal(byTxid(out.items, '0x' + '33'.repeat(32)).amountFormatted, '0.000000000000000001')

  const pending = byTxid(out.items, '0x' + '44'.repeat(32))
  assert.equal(pending.status, 'pending')
  assert.equal(pending.direction, 'out')
  assert.equal(pending.at, '2026-12-07T04:40:00.000Z')
})

test('EVM: Base goes to the Base explorer, not Ethereum', async () => {
  let seen = ''
  const out = await fetchHistory({
    addresses: { ETH_BASE: EVM },
    fetchImpl: async (url) => {
      seen = String(url)
      return json({ items: [] })
    },
  })
  assert.match(seen, /base\.blockscout\.com/)
  assert.equal(out.sources.ETH_BASE, 'ok')
  assert.deepEqual(out.items, [])
})

test('SOL: signatures come back with no amount, status from err', async () => {
  const rows = [
    { signature: 'Sig'.repeat(10) + 'one', blockTime: 1796627991, err: null, confirmationStatus: 'finalized' },
    { signature: 'Sig'.repeat(10) + 'two', blockTime: 1796613294, err: { InstructionError: [0, 'X'] } },
  ]

  const out = await fetchHistory({
    addresses: { SOL },
    fetchImpl: async (url, init) => {
      assert.match(String(url), /solana-rpc\.publicnode\.com/)
      const sent = JSON.parse(init.body)
      assert.equal(sent.method, 'getSignaturesForAddress')
      assert.equal(sent.params[0], SOL)
      assert.equal(sent.params[1].limit, 25)
      return json({ jsonrpc: '2.0', id: 1, result: rows })
    },
  })

  assert.equal(out.sources.SOL, 'ok')
  assert.equal(out.items.length, 2)
  for (const item of out.items) assert.equal(item.amountFormatted, '', 'the RPC gives no amount')
  for (const item of out.items) assert.equal(item.address, SOL, 'the Solana row carries the Solana address')
  assert.equal(byTxid(out.items, rows[0].signature).status, 'confirmed')
  assert.equal(byTxid(out.items, rows[1].signature).status, 'failed', 'a reverted signature is final, not pending')
  assert.equal(byTxid(out.items, rows[0].signature).at, '2026-12-07T07:19:51.000Z')
  assert.equal(byTxid(out.items, rows[0].signature).url, `https://solscan.io/tx/${rows[0].signature}`)
})

test('a dead explorer is reported per coin and the promise still resolves', async () => {
  const ok = {
    items: [
      {
        hash: '0x' + '55'.repeat(32),
        value: '1000000000000000000',
        status: 'ok',
        timestamp: '2026-12-07T00:00:00.000000Z',
        from: { hash: '0x0000000000000000000000000000000000000009' },
        to: { hash: EVM },
      },
    ],
  }

  const out = await fetchHistory({
    addresses: { BTC, ETH: EVM },
    fetchImpl: async (url) => {
      if (String(url).includes('mempool.space')) throw new Error('could not reach the network')
      return json(ok)
    },
  })

  assert.equal(out.ok, true)
  assert.equal(out.sources.BTC, 'error')
  assert.equal(out.sources.ETH, 'ok')
  assert.equal(out.items.length, 1)
  assert.equal(out.items[0].coinId, 'ETH')
})

test('an explorer answering garbage is an error, not a crash', async () => {
  const out = await fetchHistory({
    addresses: { BTC },
    fetchImpl: async () => new Response('<html>down</html>', { status: 503 }),
  })
  assert.equal(out.ok, true)
  assert.equal(out.sources.BTC, 'error')
  assert.deepEqual(out.items, [])
})

test('BNB is always reported as unsupported and emits nothing', async () => {
  let called = 0
  const out = await fetchHistory({
    addresses: { BNB: EVM },
    fetchImpl: async () => {
      called++
      return json({ items: [] })
    },
  })
  assert.equal(called, 0, 'no endpoint is invented for BNB')
  assert.equal(out.sources.BNB, 'error')
  assert.deepEqual(out.items, [])
})

test('coins with no address are skipped, not reported as failed', async () => {
  const out = await fetchHistory({ addresses: { BTC }, fetchImpl: async () => json([]) })
  assert.deepEqual(Object.keys(out.sources), ['BTC'], 'BNB has no address here, so it is not attempted at all')
})

test('items are newest first and capped at limit', async () => {
  const btcTxs = [1, 2, 3].map((n) => ({
    txid: String(n).repeat(64),
    vin: [{ prevout: { scriptpubkey_address: 'bc1qsender0000000000000000000000000000000', value: 1000 } }],
    vout: [{ scriptpubkey_address: BTC, value: 1000 }],
    status: { confirmed: true, block_time: 1700000000 + n * 600 },
  }))
  const evmItems = [1, 2, 3].map((n) => ({
    hash: '0x' + String(n).repeat(64),
    value: '1',
    status: 'ok',
    timestamp: `2026-12-07T0${n}:00:00.000000Z`,
    from: { hash: EVM },
    to: { hash: '0x0000000000000000000000000000000000000007' },
  }))

  const out = await fetchHistory({
    addresses: { BTC, ETH: EVM },
    limit: 2,
    fetchImpl: async (url) => (String(url).includes('mempool.space') ? json(btcTxs) : json({ items: evmItems })),
  })

  assert.equal(out.items.length, 2)
  assert.equal(out.items[0].coinId, 'ETH', '2026 rows are newer than the 2023 ones')
  assert.equal(out.items[0].txid, '0x' + '3'.repeat(64))
  assert.equal(out.items[1].txid, '0x' + '2'.repeat(64))
  assert.ok(Date.parse(out.items[0].at) >= Date.parse(out.items[1].at))

  const all = await fetchHistory({
    addresses: { BTC, ETH: EVM },
    limit: 100,
    fetchImpl: async (url) => (String(url).includes('mempool.space') ? json(btcTxs) : json({ items: evmItems })),
  })
  assert.equal(all.items.length, 6)
  for (let i = 1; i < all.items.length; i++) {
    assert.ok(
      Date.parse(all.items[i - 1].at) >= Date.parse(all.items[i].at),
      `item ${i} is newer than item ${i - 1}`,
    )
  }
})

test('a missing addresses object is not a crash', async () => {
  const out = await fetchHistory({ fetchImpl: async () => json([]) })
  assert.equal(out.ok, true)
  assert.deepEqual(out.items, [])
  assert.deepEqual(Object.keys(out.sources), [], 'no addresses means nothing is attempted, BNB included')
})

test('a coin refused once is retried, and the second answer is the one that counts', async () => {
  const txs = [
    {
      txid: 'cc'.repeat(32),
      vin: [{ prevout: { scriptpubkey_address: 'bc1qsender0000000000000000000000000000000', value: 70000 } }],
      vout: [{ scriptpubkey_address: BTC, value: 65000 }],
      status: { confirmed: true, block_time: 1700000000 },
    },
  ]

  let attempts = 0
  const out = await fetchHistory({
    addresses: { BTC },
    fetchImpl: async (url) => {
      attempts++
      assert.match(String(url), /mempool\.space\/api\/address\/.+\/txs/)
      // The first answer is the Cloudflare interstitial a public explorer sends
      // when its bot score is unhappy; the same request a moment later is served.
      if (attempts === 1) return new Response('<!doctype html><title>Just a moment...</title>', { status: 403 })
      return json(txs)
    },
  })

  assert.equal(attempts, 2, 'exactly two requests for that coin: one retry, not a loop')
  assert.equal(out.sources.BTC, 'ok', 'the retry turns the coin green')
  assert.equal(out.reasons.BTC, undefined, 'a coin that answered carries no reason')
  assert.equal(out.items.length, 1)
  assert.equal(out.items[0].txid, 'cc'.repeat(32))
  assert.equal(out.items[0].direction, 'in')
})

test('a coin that fails twice keeps the reason, so the UI can stop being vague', async () => {
  const out = await fetchHistory({
    addresses: { ETH_BASE: EVM, BNB: EVM },
    fetchImpl: async () => new Response('<!doctype html><title>Just a moment...</title>', { status: 403 }),
  })

  assert.equal(out.sources.ETH_BASE, 'error')
  assert.equal(out.reasons.ETH_BASE, 'HTTP 403', 'the real status, not a vague sentence')
  assert.deepEqual(out.items, [])

  // A transport that never answers reads differently from an HTTP status, and
  // BNB's permanent gap differs from both: none of them is "the explorer is up".
  const LTC = 'ltc1qjmxnz78nmc8nq77wuxh25n2es7rzm5c2rkk4wh'
  const timedOut = await fetchHistory({
    addresses: { LTC },
    fetchImpl: async () => {
      const err = new Error('The operation was aborted')
      err.name = 'AbortError'
      throw err
    },
  })
  assert.equal(timedOut.sources.LTC, 'error')
  assert.equal(timedOut.reasons.LTC, 'timed out')

  assert.match(out.reasons.BNB, /no explorer configured/i, 'BNB says why it can never answer')
  assert.equal(out.sources.BNB, 'error', 'BNB is still reported as an error, it just has no UI surface')
})

test('Blockchair answers first, and its balance_change sets direction and amount', async () => {
  const seen = []
  const out = await fetchHistory({
    addresses: { BTC },
    limit: 5,
    fetchImpl: async (url) => {
      seen.push(String(url))
      return json({
        data: {
          [BTC]: {
            address: { type: 'pubkeyhash', balance: 1 },
            transactions: [
              { hash: 'a'.repeat(64), time: '2026-12-07 09:00:00', balance_change: 250000 },
              { hash: 'b'.repeat(64), time: '2026-12-07 08:00:00', balance_change: -70000 },
            ],
          },
        },
        context: { code: 200 },
      })
    },
  })

  assert.equal(seen.length, 1, 'one request, to Blockchair alone')
  assert.match(seen[0], /^https:\/\/api\.blockchair\.com\/bitcoin\/dashboards\/address\//)
  assert.equal(out.sources.BTC, 'ok')
  assert.equal(out.items.length, 2)
  assert.equal(out.items[0].direction, 'in', 'a positive balance_change came in')
  assert.equal(out.items[0].amountFormatted, '0.0025')
  assert.equal(out.items[1].direction, 'out', 'a negative balance_change went out')
  assert.equal(out.items[1].amountFormatted, '0.0007')
  assert.equal(out.items[0].at, '2026-12-07T09:00:00.000Z', 'Blockchair time is UTC, not local')
  assert.equal(out.items[0].url, `https://mempool.space/tx/${'a'.repeat(64)}`, 'the explorer link still works')
})

test('a Blockchair refusal falls back to the chain explorer instead of losing the coin', async () => {
  const seen = []
  const out = await fetchHistory({
    addresses: { BTC },
    fetchImpl: async (url) => {
      seen.push(String(url))
      if (String(url).includes('api.blockchair.com')) return new Response('upstream trouble', { status: 500 })
      return json([
        {
          txid: 'c'.repeat(64),
          vin: [{ prevout: { scriptpubkey_address: BTC, value: 5000 } }],
          vout: [{ scriptpubkey_address: 'bc1qother000000000000000000000000000000000', value: 4000 }],
          status: { confirmed: true, block_time: 1700000000 },
        },
      ])
    },
  })

  assert.ok(seen.some((u) => u.includes('api.blockchair.com')), 'Blockchair is tried first')
  assert.ok(seen.some((u) => u.includes('mempool.space')), 'then the explorer that chain has always used')
  assert.equal(out.sources.BTC, 'ok')
  assert.equal(out.items.length, 1, 'the coin is not lost to a Blockchair outage')
  assert.equal(out.items[0].direction, 'out')
})

test('a 430 from Blockchair is remembered, so the next refresh does not pay for it again', async () => {
  const seen = []
  const banned = async (url) => {
    seen.push(String(url))
    if (String(url).includes('api.blockchair.com')) return new Response('banned', { status: 430 })
    return json([])
  }

  await fetchHistory({ addresses: { ETH: EVM }, fetchImpl: banned })
  const first = seen.filter((u) => u.includes('api.blockchair.com')).length
  seen.length = 0
  await fetchHistory({ addresses: { ETH: EVM }, fetchImpl: banned })
  const second = seen.filter((u) => u.includes('api.blockchair.com')).length

  assert.ok(first >= 1, 'the first call tried Blockchair')
  assert.equal(second, 0, 'the second call skipped it entirely while the ban stands')
})
