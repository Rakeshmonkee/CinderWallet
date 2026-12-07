// Price lookup: the wallet must still show a value when the first source
// refuses, and must not spend a request every time the popup opens.
import test from 'node:test'
import assert from 'node:assert/strict'
import { pricesUsd, resetPriceCache } from '../src/net.js'

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function stubFetch(handler) {
  const original = globalThis.fetch
  globalThis.fetch = handler
  return () => {
    globalThis.fetch = original
  }
}

const COINGECKO_BODY = {
  bitcoin: { usd: 50000 },
  ethereum: { usd: 2000 },
  solana: { usd: 100 },
  litecoin: { usd: 70 },
  binancecoin: { usd: 400 },
}

test('reads all five coins from CoinGecko in one request', async () => {
  resetPriceCache()
  let calls = 0
  const restore = stubFetch(async () => {
    calls++
    return json(COINGECKO_BODY)
  })
  try {
    const result = await pricesUsd()
    assert.equal(result.ok, true)
    assert.equal(result.source, 'coingecko')
    assert.equal(calls, 1)
    assert.deepEqual(result.usd, { BTC: 50000, ETH: 2000, SOL: 100, LTC: 70, BNB: 400 })
  } finally {
    restore()
  }
})

test('falls back to Coinbase when CoinGecko rate-limits', async () => {
  resetPriceCache()
  const restore = stubFetch(async (url) => {
    const target = String(url)
    if (target.includes('coingecko')) return new Response('rate limited', { status: 429 })
    const pair = target.split('/prices/')[1]?.split('/')[0]
    const table = { 'BTC-USD': '46658.045', 'ETH-USD': '1460.695', 'SOL-USD': '61.465', 'LTC-USD': '34.718', 'BNB-USD': '449.25' }
    return json({ data: { amount: table[pair] ?? '0' } })
  })
  try {
    const result = await pricesUsd()
    assert.equal(result.ok, true, `fallback failed: ${result.err}`)
    assert.equal(result.source, 'coinbase')
    assert.equal(Math.round(result.usd.BTC), 46658)
    assert.equal(Math.round(result.usd.BNB), 449, 'BNB is priced too, not left at zero')
  } finally {
    restore()
  }
})

test('a second lookup inside the window spends no request', async () => {
  resetPriceCache()
  let calls = 0
  const restore = stubFetch(async () => {
    calls++
    return json(COINGECKO_BODY)
  })
  try {
    const first = await pricesUsd({ maxAgeMs: 60_000 })
    const second = await pricesUsd({ maxAgeMs: 60_000 })
    assert.equal(calls, 1, 'the second call is served from cache')
    assert.deepEqual(first, second)
  } finally {
    restore()
  }
})

test('a total failure is reported, not disguised as zero prices', async () => {
  resetPriceCache()
  const restore = stubFetch(async () => new Response('nope', { status: 503 }))
  try {
    const result = await pricesUsd()
    assert.equal(result.ok, false)
    assert.match(result.err, /Price lookup failed/)
  } finally {
    restore()
  }
})

test('failures are not cached, so the next open retries', async () => {
  resetPriceCache()
  let calls = 0
  const restore = stubFetch(async () => {
    calls++
    return calls === 1 ? new Response('nope', { status: 503 }) : json(COINGECKO_BODY)
  })
  try {
    const bad = await pricesUsd()
    assert.equal(bad.ok, false)
    const good = await pricesUsd()
    assert.equal(good.ok, true, 'a failure must not stick in the cache')
    assert.equal(good.usd.BTC, 50000)
  } finally {
    restore()
  }
})
