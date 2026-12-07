// net.js — the HTTP client layer: one place that knows every public endpoint,
// every timeout and every way a request can go wrong.
//
// Rules this file follows, because the UI trusts it:
//   * nothing here throws. Every failure comes back as { ok: false, err }, and
//     `err` is a short sentence a person can read: what failed, then why.
//   * a raw response body is never passed to the caller. Non-200 and non-JSON
//     bodies become "HTTP 503" / "unexpected response" plus the label we used.
//   * no API keys, no dependencies, plain fetch. Callers run in the extension
//     service worker, which has fetch.
//
// Amounts leave here as decimal strings in base units (satoshi, wei, lamport),
// never as floats, so the UI can use formatAmount() from chains.js without
// rounding anything.

import { coin, formatAmount } from './chains.js'

const TIMEOUT_MS = 15000

const BTC_API = 'https://mempool.space/api'
const LTC_API = 'https://litecoinspace.org/api'

const EVM_RPC = {
  ETH: 'https://ethereum-rpc.publicnode.com',
  ETH_BASE: 'https://mainnet.base.org',
  BNB: 'https://bsc-rpc.publicnode.com',
}

const SOL_RPC = 'https://solana-rpc.publicnode.com'

const PRICE_URL =
  'https://api.coingecko.com/api/v3/simple/price' +
  '?ids=bitcoin,ethereum,solana,litecoin,binancecoin&vs_currencies=usd'

// ---- small helpers -------------------------------------------------------

const fail = (err) => ({ ok: false, err })

/** Resolve a coin id, or throw a sentence naming the problem. */
function need(coinId) {
  try {
    return coin(coinId)
  } catch {
    throw new Error(`Unknown coin "${coinId}".`)
  }
}

/** The API root for a UTXO coin. */
function apiRoot(c) {
  if (c.id === 'BTC') return BTC_API
  if (c.id === 'LTC') return LTC_API
  throw new Error(`${c.name} has no block explorer configured.`)
}

/** A short reason for a failed fetch — never the browser's nested message. */
function reason(e) {
  const name = e && e.name
  if (name === 'AbortError' || name === 'TimeoutError') return 'timed out'
  return 'could not reach the network'
}

/** fetch with a hard timeout. Throws an Error with a short reason. */
async function http(url, init) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    return await fetch(url, { ...(init || {}), signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** GET + JSON. `label` is a sentence fragment like "Bitcoin balance lookup". */
async function getJson(url, label) {
  let res
  try {
    res = await http(url)
  } catch (e) {
    throw new Error(`${label} failed: ${reason(e)}`)
  }
  let text
  try {
    text = await res.text()
  } catch (e) {
    throw new Error(`${label} failed: ${reason(e)}`)
  }
  // Read the body even on failure: the explorer explains itself in text
  // ("Too many unspent transaction outputs"), and detail() keeps it to one line.
  if (!res.ok) throw new Error(`${label} failed: HTTP ${res.status}${detail(text)}`)
  try {
    return JSON.parse(text)
  } catch {
    throw new Error(`${label} failed: unexpected response`)
  }
}

/** GET/POST + plain text (used only where the API answers with a bare string). */
async function getText(url, label, init) {
  let res
  try {
    res = await http(url, init)
  } catch (e) {
    throw new Error(`${label} failed: ${reason(e)}`)
  }
  let text = ''
  try {
    text = (await res.text()).trim()
  } catch (e) {
    throw new Error(`${label} failed: ${reason(e)}`)
  }
  if (!res.ok) throw new Error(`${label} failed: HTTP ${res.status}${detail(text)}`)
  return text
}

/**
 * A node's error text, shortened and flattened.
 *
 * mempool.space answers in plain text but glues the Bitcoin node's JSON error
 * onto it ("sendrawtransaction RPC error: {"code":-22,...}"). So: prefer a
 * JSON "message" field if there is one, otherwise strip anything that looks
 * like an envelope, and only ever show the first line.
 */
function detail(text) {
  const raw = String(text ?? '').trim()
  if (!raw) return ''
  const quoted = /"message"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(raw)
  let s = quoted ? quoted[1] : raw
  s = s.replace(/\{[^{}]*\}/g, ' ').replace(/\s+/g, ' ').trim()
  if (!s || s.startsWith('{') || s.startsWith('[') || s.startsWith('<')) return ''
  s = s.replace(/RPC error:?\s*$/i, '').trim()
  if (!s) return ''
  return `: ${s.length > 120 ? `${s.slice(0, 117)}...` : s}`
}

/** JSON-RPC POST. `label` is a sentence fragment like "Ethereum fee lookup". */
async function rpcCall(url, label, method, params) {
  let res
  try {
    res = await http(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    })
  } catch (e) {
    throw new Error(`${label} failed: ${reason(e)}`)
  }
  let text = ''
  try {
    text = await res.text()
  } catch (e) {
    throw new Error(`${label} failed: ${reason(e)}`)
  }
  if (!res.ok) throw new Error(`${label} failed: HTTP ${res.status}${detail(text)}`)
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`${label} failed: unexpected response`)
  }
  if (body && body.error) {
    const message = String(body.error.message ?? '').replace(/\s+/g, ' ').trim()
    const short = message.length > 110 ? `${message.slice(0, 107)}...` : message
    throw new Error(`${label} failed: ${short || 'the node rejected the request'}`)
  }
  if (!body || typeof body !== 'object' || body.result === undefined) {
    throw new Error(`${label} failed: unexpected response`)
  }
  return body.result
}

const rpcUrl = (c) => {
  const url = EVM_RPC[c.id]
  if (!url) throw new Error(`${c.name} has no RPC endpoint configured.`)
  return url
}

/** accepted text/JSON amount -> decimal base-unit string. */
function hexToBase(hex) {
  if (typeof hex !== 'string' || !/^0x[0-9a-fA-F]*$/.test(hex)) {
    throw new Error('unexpected response')
  }
  return BigInt(hex === '0x' ? '0' : hex).toString()
}

/**
 * wei -> gwei as a decimal string, no floating-point drift and no lost wei:
 * wei/1e9 always terminates within nine decimal places, so nothing is rounded.
 * Public RPCs quote priority fees well below one gwei (a few thousand wei), and
 * rounding those to four places would report a tip of zero.
 */
function weiToGwei(wei) {
  const value = BigInt(wei)
  const whole = value / 1000000000n
  const frac = (value % 1000000000n).toString().padStart(9, '0').replace(/0+$/, '')
  return frac ? `${whole}.${frac}` : `${whole}`
}

const gweiZeros = { evmBaseGwei: '0', evmPriorityGwei: '0' }

// ---- balance -------------------------------------------------------------

/** UTXO balance: two API sums, confirmed and still in the mempool. */
async function utxoBalance(c, address) {
  const label = `${c.name} balance lookup`
  const body = await getJson(`${apiRoot(c)}/address/${encodeURIComponent(address)}`, label)
  const chain = body && body.chain_stats
  const pool = body && body.mempool_stats
  if (!chain || typeof chain.funded_txo_sum !== 'number' || typeof chain.spent_txo_sum !== 'number') {
    throw new Error(`${label} failed: unexpected response`)
  }
  const confirmed = BigInt(chain.funded_txo_sum) - BigInt(chain.spent_txo_sum)
  const pending =
    pool && typeof pool.funded_txo_sum === 'number' && typeof pool.spent_txo_sum === 'number'
      ? BigInt(pool.funded_txo_sum) - BigInt(pool.spent_txo_sum)
      : 0n
  const total = confirmed + pending
  return {
    ok: true,
    confirmed: confirmed.toString(),
    pending: pending.toString(),
    display: formatAmount(total, c.decimals),
    err: '',
  }
}

/** EVM balance: eth_getBalance at latest. */
async function evmBalance(c, address) {
  const label = `${c.name} balance lookup`
  const result = await rpcCall(rpcUrl(c), label, 'eth_getBalance', [address, 'latest'])
  let confirmed
  try {
    confirmed = hexToBase(result)
  } catch {
    throw new Error(`${label} failed: unexpected response`)
  }
  return {
    ok: true,
    confirmed,
    pending: '0',
    display: formatAmount(confirmed, c.decimals),
    err: '',
  }
}

/** Solana balance: getBalance in lamports. */
async function solBalance(c, address) {
  const label = `${c.name} balance lookup`
  const result = await rpcCall(SOL_RPC, label, 'getBalance', [address, { commitment: 'confirmed' }])
  const value = result && typeof result.value === 'number' ? result.value : null
  if (value === null) throw new Error(`${label} failed: unexpected response`)
  const confirmed = BigInt(value).toString()
  return {
    ok: true,
    confirmed,
    pending: '0',
    display: formatAmount(confirmed, c.decimals),
    err: '',
  }
}

/**
 * balance(coinId, address) -> { ok, confirmed, pending, display, err }
 * confirmed/pending are decimal strings in base units; display is the human one.
 */
export async function balance(coinId, address) {
  try {
    const c = need(coinId)
    const addr = String(address ?? '').trim()
    if (!addr) return fail(`No ${c.name} address to look up.`)
    if (c.kind === 'utxo') return await utxoBalance(c, addr)
    if (c.kind === 'evm') return await evmBalance(c, addr)
    return await solBalance(c, addr)
  } catch (e) {
    return fail(String((e && e.message) || 'Balance lookup failed.'))
  }
}

// ---- utxos ---------------------------------------------------------------

/**
 * utxos(coinId, address) -> { ok, utxos: [{ txid, vout, value }], err }
 * Bitcoin-family only; value is satoshi as a decimal string.
 */
export async function utxos(coinId, address) {
  try {
    const c = need(coinId)
    if (c.kind !== 'utxo') return fail(`${c.name} is not a Bitcoin-style chain.`)
    const addr = String(address ?? '').trim()
    if (!addr) return fail(`No ${c.name} address to look up.`)
    const label = `${c.name} coins lookup`
    const body = await getJson(`${apiRoot(c)}/address/${encodeURIComponent(addr)}/utxo`, label)
    if (!Array.isArray(body)) throw new Error(`${label} failed: unexpected response`)
    const out = []
    for (const u of body) {
      if (!u || typeof u.txid !== 'string' || typeof u.vout !== 'number') {
        throw new Error(`${label} failed: unexpected response`)
      }
      out.push({ txid: u.txid, vout: u.vout, value: String(BigInt(u.value ?? 0)) })
    }
    return { ok: true, utxos: out, err: '' }
  } catch (e) {
    return fail(String((e && e.message) || 'Coins lookup failed.'))
  }
}

// ---- feeRate -------------------------------------------------------------

/**
 * feeRate(coinId) ->
 *   { ok, satPerVb: number, evmBaseGwei: string, evmPriorityGwei: string, err }
 *
 * UTXO coins fill satPerVb (the explorer's half-hour estimate) and zero the EVM
 * fields; EVM coins fill the two gwei strings. Solana's fee is a flat 5000
 * lamports per signature, so every field is zero and the caller adds it.
 */
export async function feeRate(coinId) {
  try {
    const c = need(coinId)
    if (c.kind === 'utxo') {
      const label = `${c.name} fee lookup`
      const body = await getJson(`${apiRoot(c)}/v1/fees/recommended`, label)
      const pick = [body.halfHourFee, body.fastestFee, body.hourFee, body.economyFee].find(
        (v) => typeof v === 'number' && Number.isFinite(v) && v > 0,
      )
      if (pick === undefined) throw new Error(`${label} failed: unexpected response`)
      return { ok: true, satPerVb: pick, ...gweiZeros, err: '' }
    }
    if (c.kind === 'sol') {
      return { ok: true, satPerVb: 0, ...gweiZeros, err: '' }
    }
    const url = rpcUrl(c)
    const label = `${c.name} fee lookup`

    // Base fee from the latest block; fall back to feeHistory, then gasPrice.
    let baseWei = null
    try {
      const block = await rpcCall(url, label, 'eth_getBlockByNumber', ['latest', false])
      if (block && typeof block.baseFeePerGas === 'string') baseWei = BigInt(block.baseFeePerGas)
    } catch {
      // fall through to the next source
    }
    let gasPriceWei = null
    try {
      const hex = await rpcCall(url, label, 'eth_gasPrice', [])
      gasPriceWei = BigInt(hex)
    } catch {
      // gasPrice is optional if we already have a base fee
    }
    if (baseWei === null) {
      try {
        const history = await rpcCall(url, label, 'eth_feeHistory', ['0x5', 'latest', []])
        const list = history && Array.isArray(history.baseFeePerGas) ? history.baseFeePerGas : []
        const last = list[list.length - 1]
        if (typeof last === 'string') baseWei = BigInt(last)
      } catch {
        // fall through
      }
    }
    // Priority fee: the node's hint, else the tip hidden in gasPrice.
    let priorityWei = null
    try {
      const hex = await rpcCall(url, label, 'eth_maxPriorityFeePerGas', [])
      priorityWei = BigInt(hex)
    } catch {
      // fall through
    }
    if (priorityWei === null) {
      priorityWei = baseWei !== null && gasPriceWei !== null && gasPriceWei > baseWei ? gasPriceWei - baseWei : 1000000000n
    }
    if (baseWei === null) {
      if (gasPriceWei === null) throw new Error(`${label} failed: no fee data returned`)
      baseWei = gasPriceWei
    }
    return {
      ok: true,
      satPerVb: 0,
      evmBaseGwei: weiToGwei(baseWei),
      evmPriorityGwei: weiToGwei(priorityWei),
      err: '',
    }
  } catch (e) {
    return fail(String((e && e.message) || 'Fee lookup failed.'))
  }
}

// ---- evmNonce ------------------------------------------------------------

/**
 * evmNonce(address, coinId = 'ETH') -> { ok, nonce, err }
 *
 * The signature the UI calls is evmNonce(address); the optional second argument
 * exists because Base is a second EVM chain with its own nonce, and defaults to
 * Ethereum for the single-argument form. Counted at 'pending' so a second
 * transaction signed before the first confirms reuses nothing.
 */
export async function evmNonce(address, coinId = 'ETH') {
  try {
    const c = need(coinId)
    if (c.kind !== 'evm') return fail(`${c.name} is not an EVM chain.`)
    const addr = String(address ?? '').trim()
    if (!addr) return fail('No address to look up a nonce for.')
    const label = `${c.name} nonce lookup`
    let result = null
    try {
      result = await rpcCall(rpcUrl(c), label, 'eth_getTransactionCount', [addr, 'pending'])
    } catch (e) {
      // A node that will not answer for 'pending' still knows 'latest'. Do not
      // retry a timeout: that would make the caller wait twice for nothing.
      if (String((e && e.message) || '').endsWith('timed out')) throw e
      result = await rpcCall(rpcUrl(c), label, 'eth_getTransactionCount', [addr, 'latest'])
    }
    let nonce
    try {
      nonce = Number(hexToBase(result))
    } catch {
      throw new Error(`${label} failed: unexpected response`)
    }
    if (!Number.isSafeInteger(nonce) || nonce < 0) throw new Error(`${label} failed: unexpected response`)
    return { ok: true, nonce, err: '' }
  } catch (e) {
    return fail(String((e && e.message) || 'Nonce lookup failed.'))
  }
}

// ---- solBlockhash --------------------------------------------------------

/** solBlockhash() -> { ok, blockhash, err } — a recent, finalised blockhash. */
export async function solBlockhash() {
  try {
    const label = 'Solana blockhash lookup'
    const result = await rpcCall(SOL_RPC, label, 'getLatestBlockhash', [{ commitment: 'finalized' }])
    const value = result && result.value
    if (!value || typeof value.blockhash !== 'string' || !value.blockhash) {
      throw new Error(`${label} failed: unexpected response`)
    }
    return { ok: true, blockhash: value.blockhash, err: '' }
  } catch (e) {
    return fail(String((e && e.message) || 'Blockhash lookup failed.'))
  }
}

// ---- broadcast -----------------------------------------------------------

/**
 * broadcast(coinId, rawHex) -> { ok, txid, err }
 *   EVM     rawHex is 0x-hex, sent through eth_sendRawTransaction.
 *   BTC/LTC rawHex is hex bytes, POSTed as text/plain (no 0x prefix).
 *   SOL     rawHex is the base64 wire transaction, passed straight through.
 */
export async function broadcast(coinId, rawHex) {
  try {
    const c = need(coinId)
    const body = String(rawHex ?? '').trim()
    if (!body) return fail(`Nothing to broadcast: no ${c.name} transaction.`)

    if (c.kind === 'evm') {
      const label = `${c.name} broadcast`
      const hex = /^0x/i.test(body) ? body : `0x${body}`
      const result = await rpcCall(rpcUrl(c), label, 'eth_sendRawTransaction', [hex])
      if (typeof result !== 'string' || !/^0x[0-9a-fA-F]{64}$/.test(result)) {
        throw new Error(`${label} failed: unexpected response`)
      }
      return { ok: true, txid: result, err: '' }
    }

    if (c.kind === 'sol') {
      const label = 'Solana broadcast'
      // Already base64 from the signer; the node wants it declared as such.
      const result = await rpcCall(SOL_RPC, label, 'sendTransaction', [body, { encoding: 'base64' }])
      if (typeof result !== 'string' || !result) {
        throw new Error(`${label} failed: unexpected response`)
      }
      return { ok: true, txid: result, err: '' }
    }

    const label = `${c.name} broadcast`
    const hex = body.replace(/^0x/i, '')
    if (!/^[0-9a-fA-F]+$/.test(hex)) return fail(`${label} failed: the transaction is not valid hex.`)
    const text = await getText(`${apiRoot(c)}/tx`, label, {
      method: 'POST',
      headers: { 'content-type': 'text/plain' },
      body: hex,
    })
    if (!/^[0-9a-fA-F]{64}$/.test(text)) {
      throw new Error(`${label} failed: the node did not return a transaction id`)
    }
    return { ok: true, txid: text.toLowerCase(), err: '' }
  } catch (e) {
    return fail(String((e && e.message) || 'Broadcast failed.'))
  }
}

// ---- pricesUsd -----------------------------------------------------------

/**
 * pricesUsd() -> { ok, usd: { BTC, ETH, SOL, LTC }, err }
 * A coin the price API leaves out comes back as 0 rather than failing the call,
 * so one missing quote cannot blank the whole portfolio row.
 */
// CoinGecko answers all five in one request but rate-limits hard, and a wallet
// popup asks every time it opens. Coinbase spot is the fallback: keyless, one
// pair per call, and it carries BNB too.
const COINBASE_PAIRS = { BTC: 'BTC-USD', ETH: 'ETH-USD', SOL: 'SOL-USD', LTC: 'LTC-USD', BNB: 'BNB-USD' }

let priceCache = { at: 0, value: null }

/** Test-only: forget cached prices so a test can drive the fetch path. */
export function resetPriceCache() {
  priceCache = { at: 0, value: null }
}

async function pricesFromCoinGecko() {
  const label = 'Price lookup'
  const body = await getJson(PRICE_URL, label)
  if (!body || typeof body !== 'object') throw new Error(`${label} failed: unexpected response`)
  const pick = (id) => {
    const row = body[id]
    const value = row && typeof row === 'object' ? Number(row.usd) : NaN
    return Number.isFinite(value) && value > 0 ? value : 0
  }
  return {
    BTC: pick('bitcoin'),
    ETH: pick('ethereum'),
    SOL: pick('solana'),
    LTC: pick('litecoin'),
    BNB: pick('binancecoin'),
  }
}

async function pricesFromCoinbase() {
  const out = {}
  await Promise.all(
    Object.entries(COINBASE_PAIRS).map(async ([coin, pair]) => {
      try {
        const body = await getJson(`https://api.coinbase.com/v2/prices/${pair}/spot`, `${coin} price lookup`)
        const value = Number(body?.data?.amount)
        out[coin] = Number.isFinite(value) && value > 0 ? value : 0
      } catch {
        out[coin] = 0
      }
    }),
  )
  return out
}

/**
 * USD spot prices per coin. Cached for a minute, because a popup opening twice
 * must not spend two requests. Failures are not cached.
 */
export async function pricesUsd({ maxAgeMs = 60_000 } = {}) {
  const now = Date.now()
  if (priceCache.value && now - priceCache.at < maxAgeMs) return priceCache.value

  let usd = null
  let source = 'coingecko'
  try {
    usd = await pricesFromCoinGecko()
  } catch {
    usd = null
  }

  const allZero = !usd || Object.values(usd).every((v) => !v)
  if (allZero) {
    try {
      usd = await pricesFromCoinbase()
      source = 'coinbase'
    } catch (e) {
      return fail(`Price lookup failed: ${(e && e.message) || 'no source answered'}`)
    }
  }

  if (!usd || Object.values(usd).every((v) => !v)) {
    return fail('Price lookup failed: no source had a price for any coin')
  }

  const value = { ok: true, usd, source, err: '' }
  priceCache = { at: now, value }
  return value
}

// ---- selftest ------------------------------------------------------------

// Run with: FLIPPER_NET_SELFTEST=1 node --input-type=module -e "await import('./src/net.js')"
// It hits every coin once against a well-known address, prints what came back,
// and exits non-zero only if every single coin failed — one dead explorer is a
// warning, five is a broken host.
if (typeof process !== 'undefined' && process.env && process.env.FLIPPER_NET_SELFTEST) {
  void (async () => {
    const probes = [
      ['BTC', 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'],
      ['ETH', '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'],
      ['ETH_BASE', '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'],
      ['SOL', '11111111111111111111111111111111'],
      ['LTC', 'ltc1qw508d6qejxtdg4y5r3zarvary0c5xw7kgmn4n9'],
    ]
    let good = 0
    for (const [id, address] of probes) {
      const r = await balance(id, address)
      if (r.ok) {
        good += 1
        console.log(`ok   ${id} ${address} = ${r.display} (${r.confirmed} base units)`)
      } else {
        console.log(`FAIL ${id} ${address} -> ${r.err}`)
      }
    }
    console.log(`${good}/${probes.length} coins answered`)
    if (good === 0) process.exit(1)
  })()
}
