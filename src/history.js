// history.js — recent transaction history for every coin, from keyless public
// sources. One function, one flat list, and a per-coin record of what worked.
//
// The primary source is Blockchair: one API, one response shape, every chain it
// carries. Its dashboard endpoint reduces each transaction to `balance_change`,
// the net effect on this address in base units — the only number a row needs.
//   https://api.blockchair.com/<chain>/dashboards/address/<addr>?transaction_details=true
//   BTC -> bitcoin, LTC -> litecoin, ETH -> ethereum, SOL -> solana
//
// Blockchair carries neither Base nor BNB Chain, and its free tier answers HTTP
// 430 ("temporary blacklisted") once it has had enough of an IP, so every chain
// keeps the public explorer that was verified live on 2026-12-07 as a fallback:
//   BTC       https://mempool.space/api/address/<addr>/txs                (answered)
//   LTC       https://litecoinspace.org/api/address/<addr>/txs            (same API shape)
//   ETH       https://eth.blockscout.com/api/v2/addresses/<addr>/transactions (answered)
//   ETH_BASE  https://base.blockscout.com/api/v2/addresses/<addr>/transactions(403s at random)
//   SOL       https://solana-rpc.publicnode.com  getSignaturesForAddress  (answered)
//   BNB       none. No keyless public BNB Chain history exists, so it simply
//             contributes no rows; its reason stays internal.
//
// Rules this file follows, matching net.js:
//   * nothing here throws. fetchHistory always resolves to
//     { ok: true, items, sources, reasons }, even when every source is down.
//   * one dead source must not cost the user the other five: each coin is
//     fetched independently and its failure lands in `sources`, not in a throw.
//   * amounts are exact integers in base units formatted with formatAmount()
//     from chains.js. No floats, so 0.0007 BTC never becomes 0.000699999.

import { COINS, formatAmount } from './chains.js'

const TIMEOUT_MS = 15000

// A Cloudflare "Just a moment..." page on a public explorer is probabilistic bot
// scoring, not a verdict: the same request a moment later is often served. One
// retry, half a second apart, therefore rescues a coin the first attempt lost.
// Two attempts is the limit — a genuinely dead explorer must not stall the list.
const RETRY_ATTEMPTS = 2
const RETRY_DELAY_MS = 500

const UTXO_API = {
  BTC: 'https://mempool.space/api',
  LTC: 'https://litecoinspace.org/api',
}

const EVM_API = {
  ETH: 'https://eth.blockscout.com/api/v2',
  ETH_BASE: 'https://base.blockscout.com/api/v2',
}

const SOL_RPC = 'https://solana-rpc.publicnode.com'

// Blockchair chains, by the id this wallet uses for them. Blockchair carries
// neither Base nor BNB Chain, so those two fall straight through to the
// per-chain explorers below.
const BLOCKCHAIR = {
  BTC: 'bitcoin',
  LTC: 'litecoin',
  ETH: 'ethereum',
  SOL: 'solana',
}

// HTTP 430 is a time-based ban, not a per-request verdict. Once seen, stop
// asking for a while: hammering a blacklisted IP neither helps nor shortens it.
const BLOCKCHAIR_BACKOFF_MS = 10 * 60 * 1000
let blockchairPausedUntil = 0

// ---- small helpers -------------------------------------------------------

/** fetch + JSON with a hard timeout. Throws a short, one-line reason. */
async function getJson(fetchImpl, url, init) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const res = await fetchImpl(url, { ...(init || {}), signal: controller.signal })
    if (!res || !res.ok) throw new Error(`HTTP ${res ? res.status : 'no response'}`)
    const text = await res.text()
    try {
      return JSON.parse(text)
    } catch {
      throw new Error('unexpected response')
    }
  } finally {
    clearTimeout(timer)
  }
}

/** JSON-RPC POST that returns `result`, or throws a one-line reason. */
async function rpc(fetchImpl, url, method, params) {
  const body = await getJson(fetchImpl, url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  if (body && body.error) throw new Error('the node rejected the request')
  if (!body || typeof body !== 'object' || body.result === undefined) {
    throw new Error('unexpected response')
  }
  return body.result
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * One short line saying why a coin failed, for the strip's tooltip. It reports
 * what the fetch actually said — an HTTP status, a timeout, nonsense, or nothing
 * at all — because "the explorer did not answer" is the sentence that made the
 * person file a bug in the first place.
 */
function reasonFor(err) {
  const name = String(err?.name ?? '')
  const message = String(err?.message ?? err ?? '').trim()
  if (name === 'AbortError' || /abort|timed?\s?out/i.test(message)) return 'timed out'
  if (/^HTTP \d{3}$/.test(message)) return message
  if (/^unexpected response/i.test(message)) return 'unexpected response'
  if (/rejected the request/i.test(message)) return 'the node rejected the request'
  if (/no explorer/i.test(message)) return 'no explorer configured'
  return 'network error'
}

/**
 * True when two addresses name the same account.
 *
 * EVM addresses are hex and case-insensitive (Blockscout returns checksummed
 * ones, the wallet may hold lowercase). Bitcoin-family addresses are only
 * case-insensitive when they are bech32; a legacy base58 address changes
 * meaning if you fold its case, so those must match exactly.
 */
const BECH32 = /^(bc1|tb1|ltc1|tltc1)/i

function sameAddress(a, b) {
  const x = String(a ?? '').trim()
  const y = String(b ?? '').trim()
  if (!x || !y) return false
  if (x === y) return true
  if (x.toLowerCase() === y.toLowerCase()) {
    return /^0x/i.test(x) || (BECH32.test(x) && BECH32.test(y))
  }
  return false
}

/** Unix seconds -> ISO 8601. Unconfirmed rows fall back to "just now". */
function isoFromSeconds(sec) {
  const n = Number(sec)
  return Number.isFinite(n) && n > 0 ? new Date(n * 1000).toISOString() : new Date().toISOString()
}

/** An explorer timestamp -> ISO 8601. Blockscout sends six fractional digits. */
function isoFromStamp(stamp) {
  const s = String(stamp ?? '').trim()
  if (!s) return new Date().toISOString()
  const trimmed = s.replace(/(\.\d{3})\d+/, '$1')
  const ms = Date.parse(trimmed)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString()
}

const txUrl = (c, txid) => `${String(c.explorer).replace(/\/+$/, '')}/tx/${txid}`

function entry(c, address, txid, direction, amountFormatted, at, status) {
  return {
    coinId: c.id,
    symbol: c.symbol,
    network: c.network,
    explorer: c.explorer,
    txid,
    url: txUrl(c, txid),
    // The address this row was fetched for. The list mixes every coin the
    // wallet owns, so a row is only meaningful next to its own address.
    address,
    direction,
    amountFormatted,
    at,
    status,
  }
}

// ---- per-chain parsers ---------------------------------------------------

/**
 * BTC/LTC: one row per tx. The figure shown is the net effect on this address,
 * which is what a person means by "how much moved": outputs paying us minus
 * inputs we signed. A spend of 100000 sat with 30000 sat change is therefore
 * 0.0007 out, because the fee left the wallet too.
 */
async function utxoHistory(c, address, fetchImpl) {
  const root = UTXO_API[c.id]
  if (!root) throw new Error(`No explorer is configured for ${c.name}.`)
  const body = await getJson(fetchImpl, `${root}/address/${encodeURIComponent(address)}/txs`)
  if (!Array.isArray(body)) throw new Error('unexpected response')

  const items = []
  for (const tx of body) {
    if (!tx || typeof tx.txid !== 'string' || !tx.txid) continue
    let sent = 0n
    let received = 0n
    for (const v of Array.isArray(tx.vin) ? tx.vin : []) {
      const prev = v && v.prevout
      if (prev && sameAddress(prev.scriptpubkey_address, address)) {
        sent += BigInt(prev.value ?? 0)
      }
    }
    for (const o of Array.isArray(tx.vout) ? tx.vout : []) {
      if (o && sameAddress(o.scriptpubkey_address, address)) {
        received += BigInt(o.value ?? 0)
      }
    }
    const net = received - sent
    const confirmed = Boolean(tx.status && tx.status.confirmed)
    const at = confirmed ? isoFromSeconds(tx.status.block_time) : new Date().toISOString()
    // net === 0 is a self-send or a sweep to our own change address; it spent
    // our coins, so report it as an outgoing move of zero rather than "in".
    const direction = net < 0n ? 'out' : net > 0n ? 'in' : sent > 0n ? 'out' : 'in'
    const magnitude = net < 0n ? -net : net
    items.push(
      entry(c, address, tx.txid, direction, formatAmount(magnitude, c.decimals), at, confirmed ? 'confirmed' : 'pending'),
    )
  }
  return items
}

/**
 * ETH/Base: Blockscout v2 item list. `value` is a wei string; `from.hash`
 * decides direction. A row still in the mempool has status 'pending'; 'error'
 * means the transaction landed and reverted, which is still confirmed on-chain.
 */
async function evmHistory(c, address, fetchImpl) {
  const root = EVM_API[c.id]
  if (!root) throw new Error(`No explorer API is configured for ${c.name}.`)
  const body = await getJson(fetchImpl, `${root}/addresses/${encodeURIComponent(address)}/transactions`)
  const rows = body && Array.isArray(body.items) ? body.items : null
  if (!rows) throw new Error('unexpected response')

  const mine = String(address).toLowerCase()
  const items = []
  for (const row of rows) {
    if (!row || typeof row.hash !== 'string' || !row.hash) continue
    const from = row.from && typeof row.from.hash === 'string' ? row.from.hash : ''
    const direction = from.toLowerCase() === mine ? 'out' : 'in'
    const wei = typeof row.value === 'string' && /^\d+$/.test(row.value) ? row.value : '0'
    const status = row.status === 'pending' ? 'pending' : 'confirmed'
    const at = isoFromStamp(row.timestamp)
    items.push(entry(c, address, row.hash, direction, formatAmount(BigInt(wei), c.decimals), at, status))
  }
  return items
}

/**
 * Solana: signature list only. The RPC hands back no amounts, so
 * `amountFormatted` stays empty rather than being invented, and the signature
 * API does not say which side of the transfer this address was on, so entries
 * are marked 'out' (the common case: we paid). A signature carrying a non-null
 * `err` was processed by the cluster and reverted: it is on-chain and final, so
 * it is reported as 'failed' — calling it 'pending' would leave an hours-old
 * failure looking like it might still land.
 */
async function solHistory(c, address, limit, fetchImpl) {
  const result = await rpc(fetchImpl, SOL_RPC, 'getSignaturesForAddress', [address, { limit }])
  if (!Array.isArray(result)) throw new Error('unexpected response')
  const items = []
  for (const row of result) {
    if (!row || typeof row.signature !== 'string' || !row.signature) continue
    const status = row.err ? 'failed' : 'confirmed'
    items.push(entry(c, address, row.signature, 'out', '', isoFromSeconds(row.blockTime), status))
  }
  return items
}

// ---- Blockchair ----------------------------------------------------------

/** Blockchair sends `time` as "YYYY-MM-DD HH:MM:SS" in UTC, not ISO 8601. */
function isoFromBlockchairTime(value) {
  const s = String(value ?? '').trim()
  if (!s) return new Date().toISOString()
  const iso = s.includes('T') ? s : `${s.replace(' ', 'T')}Z`
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? new Date(ms).toISOString() : new Date().toISOString()
}

/**
 * One chain from Blockchair.
 *
 * Every transaction carries `balance_change`: the net effect on this address in
 * base units, signed. That single field is why this needs no per-chain branch —
 * satoshis and wei are both integers, and the sign gives the direction.
 */
async function blockchairHistory(c, address, cap, fetchImpl) {
  const chain = BLOCKCHAIR[c.id]
  if (!chain) throw new Error('no Blockchair chain')
  const url =
    `https://api.blockchair.com/${chain}/dashboards/address/` +
    `${encodeURIComponent(address)}?transaction_details=true&limit=${cap}`

  let body
  try {
    body = await getJson(fetchImpl, url)
  } catch (err) {
    // Remember the ban so every coin stops paying for the same 430.
    if (String(err && err.message).includes('430')) {
      blockchairPausedUntil = Date.now() + BLOCKCHAIR_BACKOFF_MS
    }
    throw err
  }

  // `data` is keyed by the matched address, whose case varies by chain.
  const bucket =
    body && body.data && typeof body.data === 'object' ? Object.values(body.data)[0] : null
  const rows = bucket && Array.isArray(bucket.transactions) ? bucket.transactions : null
  if (!rows) throw new Error('unexpected response')

  const items = []
  for (const tx of rows) {
    if (!tx || typeof tx.hash !== 'string' || !tx.hash) continue
    let net
    try {
      net = BigInt(String(tx.balance_change ?? '').trim())
    } catch {
      continue
    }
    const outgoing = net < 0n
    items.push(
      entry(
        c,
        address,
        tx.hash,
        outgoing ? 'out' : 'in',
        formatAmount(outgoing ? -net : net, c.decimals),
        isoFromBlockchairTime(tx.time),
        'confirmed',
      ),
    )
  }
  // Rows we could not read at all mean the shape surprised us: let the chain's
  // own explorer answer rather than report an empty history.
  if (rows.length > 0 && items.length === 0) throw new Error('unexpected response')
  return items
}

// ---- fetchHistory --------------------------------------------------------

/**
 * One coin, with one retry. Never throws: a coin that fails twice comes back
 * with an empty row list and the reason it failed.
 */
async function fetchCoin(c, address, cap, fetchImpl) {
  let reason = ''
  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      return { rows: await coinHistory(c, address, cap, fetchImpl), reason: '' }
    } catch (err) {
      reason = reasonFor(err)
      // A challenge page or a rate-limit ban is a coin flip, so ask once more
      // before giving up on this coin.
      if (attempt < RETRY_ATTEMPTS) await sleep(RETRY_DELAY_MS)
    }
  }
  return { rows: [], reason }
}

/**
 * Where a coin's rows come from: Blockchair when it carries that chain and has
 * not just banned this IP, otherwise the explorer that chain has always used.
 * A Blockchair miss is never fatal — the fallback simply answers instead.
 */
async function coinHistory(c, address, cap, fetchImpl) {
  if (BLOCKCHAIR[c.id] && Date.now() >= blockchairPausedUntil) {
    try {
      return await blockchairHistory(c, address, cap, fetchImpl)
    } catch {
      // Fall through: the fallback's own error is the one that matters.
    }
  }
  if (c.kind === 'utxo') return utxoHistory(c, address, fetchImpl)
  if (c.kind === 'evm') return evmHistory(c, address, fetchImpl)
  return solHistory(c, address, cap, fetchImpl)
}

/**
 * fetchHistory({ addresses, limit, fetchImpl }) ->
 *   { ok: true, items: [...], sources: {...}, reasons: {...} }
 *
 * `addresses` is keyed by coin id; a coin with no address is skipped entirely
 * and does not appear in `sources`. `items` is newest first and capped at
 * `limit`. Every item is
 *   { coinId, symbol, network, explorer, txid, url, address, direction,
 *     amountFormatted, at, status }
 * with `address` the wallet address that row was fetched for, direction
 * 'in'|'out', at an ISO 8601 string, and status 'confirmed'|'pending'|'failed'
 * ('failed' only from Solana, where a reverted signature is final).
 *
 * `sources` maps coin id -> 'ok'|'error' and keeps that meaning exactly: did
 * this fetch succeed? `reasons` maps a failed coin id -> a line short enough for
 * a tooltip ('HTTP 403', 'timed out', 'unexpected response'), and carries no
 * entry for a coin that answered.
 *
 * Never throws: a coin whose explorer is dead, rate-limited or talking nonsense
 * is marked 'error' in `sources` after a retry and contributes no items.
 */
export async function fetchHistory({ addresses, limit = 25, fetchImpl = fetch } = {}) {
  const wanted = Number(limit)
  const cap = Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : 25
  const given = addresses && typeof addresses === 'object' ? addresses : {}

  const sources = {}
  const reasons = {}

  try {
    const jobs = []
    for (const c of COINS) {
      const address = String(given[c.id] ?? '').trim()
      if (!address) continue
      // Assume failure until the fetch proves otherwise, so the map is already
      // complete (and in coin order) when the UI reads it.
      sources[c.id] = 'error'
      jobs.push(
        (async () => {
          const { rows, reason } = await fetchCoin(c, address, cap, fetchImpl)
          if (reason) {
            sources[c.id] = 'error'
            reasons[c.id] = reason
            return []
          }
          sources[c.id] = 'ok'
          delete reasons[c.id]
          return rows
        })(),
      )
    }

    const lists = await Promise.all(jobs)
    const items = lists.flat()
    // ISO 8601 UTC strings sort correctly as text; a row with an unparseable
    // timestamp falls back to its position rather than dropping out.
    items.sort((a, b) => String(b.at).localeCompare(String(a.at)))
    return { ok: true, items: items.slice(0, cap), sources, reasons }
  } catch {
    // Belt and braces: never let a parser bug become an unhandled rejection in
    // the popup's render pass.
    return { ok: true, items: [], sources, reasons }
  }
}
