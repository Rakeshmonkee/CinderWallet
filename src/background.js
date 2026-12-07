// background.js — the extension's service worker. It is the only context that
// ever holds key material. Pages reach it only through content.js, and nothing
// is signed without an approval window the person actually saw.

import { createPublicClient, formatEther, getAddress, http, isAddress } from 'viem'
import { arbitrum, base, bsc, mainnet, optimism, polygon } from 'viem/chains'
import { privateKeyToAccount } from 'viem/accounts'
import { coin, COINS, formatAmount, parseAmount } from './chains.js'
import { decodeMessageForDisplay, describeTransaction } from './decode.js'
import { fetchHistory } from './history.js'
import {
  deriveAll,
  deriveBtc,
  deriveEvmKey,
  deriveLtc,
  deriveSol,
  isValidMnemonic,
  needsPassword,
  newMnemonic,
  normalizeMnemonic,
  openVault,
  openWithKey,
  sealVault,
  sealWithKey,
} from './keyring.js'
import * as net from './net.js'
import { addressValid, buildBtcTransfer, buildSolTransfer, estimateVsize, selectUtxos, toBytes, toHex } from './txbuild.js'
import { signSolanaTransaction, hexToBytes as hexToSolanaBytes, bytesToBase64 as toBase64, base64ToBytes } from './solana.js'
import { ed25519 } from '@noble/curves/ed25519.js'

// Firefox exposes promise-based APIs on the browser global; Chrome exposes the
// same shape on chrome. One alias keeps every call site below honest in both.
const api = globalThis.browser ?? globalThis.chrome

// ---------------------------------------------------------------- chains ----

const CHAINS = {
  1: {
    id: 1,
    hex: '0x1',
    name: 'Ethereum',
    currency: 'ETH',
    explorer: 'https://etherscan.io',
    client: createPublicClient({ chain: mainnet, transport: http('https://ethereum-rpc.publicnode.com') }),
  },
  8453: {
    id: 8453,
    hex: '0x2105',
    name: 'Base',
    currency: 'ETH',
    explorer: 'https://basescan.org',
    client: createPublicClient({ chain: base, transport: http('https://mainnet.base.org') }),
  },
  // The chains below exist for dApp sessions, not for the popup's coin list:
  // a bridge or aggregator asks the wallet to switch before it will quote, and
  // refusing with 4902 is what makes a connect look broken. The address is the
  // same on every EVM chain.
  42161: {
    id: 42161,
    hex: '0xa4b1',
    name: 'Arbitrum One',
    currency: 'ETH',
    explorer: 'https://arbiscan.io',
    client: createPublicClient({ chain: arbitrum, transport: http('https://arbitrum-one-rpc.publicnode.com') }),
  },
  10: {
    id: 10,
    hex: '0xa',
    name: 'Optimism',
    currency: 'ETH',
    explorer: 'https://optimistic.etherscan.io',
    client: createPublicClient({ chain: optimism, transport: http('https://optimism-rpc.publicnode.com') }),
  },
  137: {
    id: 137,
    hex: '0x89',
    name: 'Polygon',
    currency: 'POL',
    explorer: 'https://polygonscan.com',
    client: createPublicClient({ chain: polygon, transport: http('https://polygon-bor-rpc.publicnode.com') }),
  },
  // PancakeSwap lives on BNB Smart Chain and opens on it, so without 56 every
  // connect there ends in a 4902 "wrong network".
  56: {
    id: 56,
    hex: '0x38',
    name: 'BNB Smart Chain',
    currency: 'BNB',
    explorer: 'https://bscscan.com',
    client: createPublicClient({ chain: bsc, transport: http('https://bsc-rpc.publicnode.com') }),
  },
}
const DEFAULT_CHAIN = 1

const chainOf = (id) => CHAINS[id] ?? CHAINS[DEFAULT_CHAIN]

const servedChains = () => Object.values(CHAINS).map((c) => `${c.hex} ${c.name}`).join(', ')

/** 4902 is the code dApps understand; the message names what was asked for. */
const unknownChain = (hex, what) =>
  walletError(4902, `Cinder does not serve chain ${hex || '(none given)'}, so ${what}. It carries: ${servedChains()}.`)

// ---------------------------------------------------------------- state ----

/** In memory while the worker lives; mirrored to session storage so a routine
 *  worker eviction does not force a password re-entry every 30 seconds.
 *  chrome.storage.session is memory-only, cleared when the browser closes, and
 *  restricted below to extension contexts — never content scripts. */
let unlocked = null // { address, privateKey, account, chainId }

const approvals = new Map() // id -> { resolve, reject, windowId }

function walletError(code, message, data) {
  const err = new Error(message)
  err.code = code
  if (data !== undefined) err.data = data
  return err
}
const rejected = () => walletError(4001, 'The request was rejected in Cinder.')
const unauthorized = () => walletError(4100, 'Connect to Cinder first: no account is authorised for this site.')

// ------------------------------------------------------------- storage ----

// Split by lifetime, on purpose.
//
//   walletDb - everything that can yield a recovery phrase: the sealed vaults,
//              the device key that opens a password-less one, the wallet list and
//              which wallet is active. chrome.storage.session is memory only and
//              is dropped when the browser closes, so a phrase entered here can
//              never outlive the session. It does survive a service-worker
//              eviction, which is why an open wallet is not re-prompted every 30
//              seconds - a browser restart is what clears it.
//
//   local    - settings and public data only: per-site grants, chain prefs, UI
//              settings, the record of what was sent, the history cache. Nothing
//              here can be turned into a key.
const walletDb = {
  async wallets() {
    const { wallets } = await api.storage.session.get('wallets')
    return Array.isArray(wallets) ? wallets : []
  },
  async setWallets(list) {
    await api.storage.session.set({ wallets: list })
  },
  async vault(id) {
    const key = `vault:${id}`
    const got = await api.storage.session.get(key)
    return got[key] ?? null
  },
  async setVault(id, vault) {
    await api.storage.session.set({ [`vault:${id}`]: vault })
  },
  async removeVault(id) {
    await api.storage.session.remove(`vault:${id}`)
  },
  async activeId() {
    const { activeId } = await api.storage.session.get('activeId')
    return activeId ?? null
  },
  async setActiveId(id) {
    await api.storage.session.set({ activeId: id })
  },
}

const local = {
  async connections() {
    const { connections } = await api.storage.local.get('connections')
    return connections && typeof connections === 'object' ? connections : {}
  },
  async setConnections(map) {
    await api.storage.local.set({ connections: map })
  },
  async prefs() {
    const { prefs } = await api.storage.local.get('prefs')
    return { chainId: DEFAULT_CHAIN, ...(prefs ?? {}) }
  },
  async setPrefs(next) {
    await api.storage.local.set({ prefs: next })
  },
}

const sessionStore = {
  async get(key) {
    const got = await api.storage.session.get(key)
    return got[key] ?? null
  },
  async set(key, value) {
    await api.storage.session.set({ [key]: value })
  },
  async remove(key) {
    await api.storage.session.remove(key)
  },
}

api.storage.session.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }).catch(() => {})

/**
 * Drop every secret the session is holding: the open wallet and the vaults.
 *
 * chrome.storage.session lives as long as the browser *process*, not as long as
 * a window is open. With background apps enabled — the Windows default — closing
 * every window leaves chrome.exe running, so a session-only vault would still be
 * there in the next window and "closing the browser" would do nothing. Whoever
 * closes the last window means it, so this runs on that event.
 */
async function wipeSessionSecrets() {
  unlocked = null
  try {
    await sessionStore.remove('unlocked')
    const all = (await api.storage.session.get(null)) ?? {}
    const keys = Object.keys(all)
    if (keys.length) await api.storage.session.remove(keys)
  } catch {
    // An event handler must not throw; nothing else can be done from here.
  }
}

api.windows?.onRemoved?.addListener(async () => {
  try {
    const left = await api.windows.getAll({ windowTypes: ['normal'] })
    if (left.length === 0) await wipeSessionSecrets()
  } catch {
    // No windows API (or it refused): the storage.session lifetime still applies.
  }
})


/**
 * Delete secrets written by builds that kept them in chrome.storage.local,
 * which is a file on disk: the sealed phrase (vault:*), the device key, the
 * wallet list and the active id. This runs at every worker start, and it is
 * what actually removes a phrase left behind by an earlier version.
 */
async function scrubDiskSecrets() {
  try {
    const all = (await api.storage.local.get(null)) ?? {}
    const stale = Object.keys(all).filter(
      (k) => k === 'deviceKey' || k === 'wallets' || k === 'activeId' || k.startsWith('vault:'),
    )
    if (stale.length) await api.storage.local.remove(stale)
    // A site grant is meaningless once the wallet it points at is gone.
    if ((await walletDb.wallets()).length === 0) await api.storage.local.remove('connections')
  } catch {
    // A storage failure must never stop the worker from booting.
  }
}
scrubDiskSecrets()

const SOL_FEE_LAMPORTS = 5000n // one signature, no priority fee
const EVM_PLAIN_TRANSFER_GAS = 21000n // a native transfer with no calldata

/**
 * Everything one phrase owns. Key material per coin is derived here and kept
 * only in the unlocked session — the mnemonic itself is never stored.
 */
function keyMaterialFor(mnemonic) {
  const eth = deriveEvmKey(mnemonic, 0)
  const btc = deriveBtc(mnemonic, 0)
  const ltc = deriveLtc(mnemonic, 0)
  const sol = deriveSol(mnemonic)
  return {
    addresses: deriveAll(mnemonic),
    keys: {
      btc: { address: btc.address, privateKey: btc.privateKey, publicKey: btc.publicKey },
      ltc: { address: ltc.address, privateKey: ltc.privateKey, publicKey: ltc.publicKey },
      sol: { address: sol.address, privateKey: sol.privateKey },
    },
    eth: { address: eth.address, privateKey: eth.privateKey },
  }
}

async function persistUnlocked() {
  if (!unlocked) {
    await sessionStore.remove('unlocked')
    return
  }
  await sessionStore.set('unlocked', {
    address: unlocked.address,
    privateKey: unlocked.privateKey,
    chainId: unlocked.chainId,
    addresses: unlocked.addresses,
    keys: unlocked.keys,
  })
}

async function restoreUnlocked() {
  if (unlocked) return unlocked
  const stored = await sessionStore.get('unlocked')
  if (!stored?.privateKey) return null
  unlocked = { ...stored, account: privateKeyToAccount(stored.privateKey) }
  return unlocked
}

const DEFAULT_SETTINGS = { fiat: 'USD', showFiat: true, autoLockMinutes: 5, defaultCoin: 'BTC' }

async function loadSettings() {
  const { settings } = await api.storage.local.get('settings')
  // The fiat currency is the only preference written to disk. Every other
  // setting is a session default, so nothing about how the wallet behaves is
  // left in the browser profile after it closes.
  return { ...DEFAULT_SETTINGS, fiat: settings?.fiat ?? DEFAULT_SETTINGS.fiat }
}

/**
 * The device key that seals wallets created without a password.
 *
 * It lives in the session area beside the vaults it opens, so the key and the
 * ciphertext share one lifetime: both are gone when the browser closes. Sealing
 * with it still keeps the phrase out of plaintext for as long as it exists.
 */
async function getDeviceKey() {
  const { deviceKey } = await api.storage.session.get('deviceKey')
  if (typeof deviceKey === 'string' && /^[0-9a-f]{64}$/.test(deviceKey)) return toBytes(deviceKey)
  const fresh = crypto.getRandomValues(new Uint8Array(32))
  await api.storage.session.set({ deviceKey: toHex(fresh) })
  return fresh
}

/**
 * With no password to ask for, a key-sealed wallet opens itself.
 * Password-sealed (desktop-format) vaults still wait for the password.
 */
async function autoUnlock() {
  await restoreUnlocked()
  if (unlocked) return true

  const wallets = await walletDb.wallets()
  const id = (await walletDb.activeId()) ?? wallets[0]?.id
  if (!id) return false

  const vault = await walletDb.vault(id)
  if (!vault || needsPassword(vault)) return false

  let mnemonic
  try {
    mnemonic = openWithKey(vault, await getDeviceKey())
  } catch {
    return false
  }

  const material = keyMaterialFor(mnemonic)
  unlocked = {
    address: material.eth.address,
    privateKey: material.eth.privateKey,
    account: privateKeyToAccount(material.eth.privateKey),
    chainId: (await local.prefs()).chainId,
    addresses: material.addresses,
    keys: material.keys,
  }
  await persistUnlocked()
  await touchAutoLock()
  return true
}

function requireUnlocked() {
  if (!unlocked) throw walletError(4100, 'Cinder is locked. Open the extension and unlock it.')
  return unlocked
}

async function lock() {
  unlocked = null
  await sessionStore.remove('unlocked')
  // no auto-lock alarm is scheduled any more
  await broadcastAll('accountsChanged', [[]])
}

async function touchAutoLock() {
  // Auto-lock used to drop the keys from memory after an idle period. With no
  // password the wallet then unlocks itself again on the next call, so it gated
  // nothing. Wallets are session only now: closing the browser is the real lock.
  return
}


// --------------------------------------------------------------- events ----

async function tabsForOrigin(origin) {
  try {
    return await api.tabs.query({ url: `${origin}/*` })
  } catch {
    return []
  }
}

async function emitToOrigin(origin, event, args) {
  for (const tab of await tabsForOrigin(origin)) {
    if (tab.id === undefined) continue
    api.tabs.sendMessage(tab.id, { kind: 'event', event, args }).catch(() => {})
  }
}

async function broadcastAll(event, args) {
  const connections = await local.connections()
  await Promise.all(Object.keys(connections).map((origin) => emitToOrigin(origin, event, args)))
}

// ------------------------------------------------------------- accounts ----

async function connectedAccount(origin) {
  const connections = await local.connections()
  const entry = connections[origin]
  if (!entry?.address) return null
  if (!unlocked || unlocked.address.toLowerCase() !== entry.address.toLowerCase()) return null
  return entry.address
}

async function setConnected(origin, address, chainId) {
  const connections = await local.connections()
  connections[origin] = { address, chainId }
  await local.setConnections(connections)
}

// ------------------------------------------------------------ approvals ----

async function ask(payload) {
  const id = crypto.randomUUID()
  await sessionStore.set(`approval:${id}`, payload)
  const win = await api.windows.create({
    url: api.runtime.getURL(`approval.html?id=${id}`),
    type: 'popup',
    width: 430,
    height: 720,
  })
  return new Promise((resolve, reject) => {
    approvals.set(id, { resolve, reject, windowId: win.id })
  })
}

async function settle(id, { approved, data, dismissReason }) {
  const entry = approvals.get(id)
  const payload = await sessionStore.get(`approval:${id}`)
  await sessionStore.remove(`approval:${id}`)
  if (!entry) return
  approvals.delete(id)
  if (entry.windowId !== undefined) api.windows.remove(entry.windowId).catch(() => {})
  if (approved) entry.resolve(data)
  else entry.reject(rejected(dismissReason))
}

api.windows.onRemoved.addListener((windowId) => {
  for (const [id, entry] of approvals) {
    if (entry.windowId !== windowId) continue
    approvals.delete(id)
    sessionStore.remove(`approval:${id}`)
    entry.reject(walletError(4001, 'The request window was closed before it was answered.'))
  }
})

// ------------------------------------------------------- request decoding ----

// Request decoding lives in decode.js: pure, and covered by its own tests.

// --------------------------------------------------------------- signing ----

async function fillTransaction(tx, chain) {
  const account = requireUnlocked().account
  const client = chain.client
  const to = tx.to ?? undefined
  const value = tx.value !== undefined ? BigInt(tx.value) : 0n
  const data = tx.data ?? tx.input ?? undefined

  const nonce = tx.nonce !== undefined ? Number(BigInt(tx.nonce)) : await client.getTransactionCount({ address: account.address })
  const gas = tx.gas !== undefined ? BigInt(tx.gas) : await client.estimateGas({ account: account.address, to, value, data })
  const fees = await client.estimateFeesPerGas()
  const maxFeePerGas = tx.maxFeePerGas !== undefined ? BigInt(tx.maxFeePerGas) : fees.maxFeePerGas
  const maxPriorityFeePerGas =
    tx.maxPriorityFeePerGas !== undefined ? BigInt(tx.maxPriorityFeePerGas) : fees.maxPriorityFeePerGas

  return {
    chainId: chain.id,
    to,
    value,
    data,
    nonce,
    gas,
    maxFeePerGas,
    maxPriorityFeePerGas,
    type: 'eip1559',
  }
}

async function sendTransaction(origin, params, chainIdOverride) {
  const account = requireUnlocked().account
  const chain = chainOf(chainIdOverride ?? requireUnlocked().chainId)
  const tx = params?.[0]
  if (!tx || typeof tx !== 'object') throw walletError(-32602, 'eth_sendTransaction needs a transaction object.')
  if (tx.to && !isAddress(tx.to)) throw walletError(-32602, 'The "to" address is not a valid address.')

  const from = tx.from ? getAddress(tx.from) : account.address
  if (from.toLowerCase() !== account.address.toLowerCase()) {
    throw walletError(4100, 'This request is for an account Cinder does not currently have unlocked.')
  }

  const summary = describeTransaction(tx, chain)
  let prepared
  try {
    prepared = await fillTransaction(tx, chain)
  } catch (err) {
    throw walletError(-32603, `This transaction could not be prepared: ${err.shortMessage ?? err.message}`)
  }

  await touchAutoLock()
  const decision = await ask({
    type: 'send-transaction',
    origin,
    address: account.address,
    summary,
    gas: prepared.gas.toString(),
    maxFeePerGasWei: prepared.maxFeePerGas.toString(),
    maxPriorityFeePerGasWei: prepared.maxPriorityFeePerGas.toString(),
    nonce: prepared.nonce,
    estimatedFeeWei: (prepared.gas * prepared.maxFeePerGas).toString(),
    estimatedFeeFormatted: formatEther(prepared.gas * prepared.maxFeePerGas),
  })

  if (!decision?.approved) throw rejected()
  await touchAutoLock()

  let serialized
  try {
    serialized = await account.signTransaction(prepared)
  } catch (err) {
    throw walletError(-32603, `Signing failed: ${err.shortMessage ?? err.message}`)
  }
  return chain.client.sendRawTransaction({ serializedTransaction: serialized })
}

async function activeWalletMeta() {
  const wallets = await walletDb.wallets()
  const id = await walletDb.activeId()
  return wallets.find((w) => w.id === id) ?? wallets[0] ?? null
}

/**
 * The address for a coin, for this wallet or for one created before that coin
 * existed. Every EVM coin shares one address, so a wallet made when Cinder only
 * knew about ETH and Base still has a usable BNB address.
 */
function addressFor(addresses, coin) {
  const direct = addresses?.[coin.id]?.address
  if (direct) return direct
  return coin.kind === 'evm' ? (addresses?.ETH?.address ?? null) : null
}

const HISTORY_LIMIT = 50

/** What the wallet has sent from this device, newest first. */
async function recordSend({ coin: c, from, to, amountFormatted, txid }) {
  const { sentTx } = await api.storage.local.get('sentTx')
  const list = Array.isArray(sentTx) ? sentTx : []
  list.unshift({
    txid,
    coinId: c.id,
    symbol: c.symbol,
    network: c.network,
    explorer: c.explorer,
    from,
    to,
    amountFormatted,
    at: new Date().toISOString(),
  })
  await api.storage.local.set({ sentTx: list.slice(0, HISTORY_LIMIT) })
}

/** Explorer URL for a transaction id, per chain family. */
const explorerTxUrl = (explorer, txid) => `${explorer}/tx/${txid}`

// ---- the last good answer, kept so a flaky explorer cannot empty the list ----

// Some public explorers now answer a Cloudflare challenge more often than they
// answer the address they were asked about, and Base has no keyless alternative
// at all. Every wallet therefore keeps the rows each coin last returned, so a
// failed refresh shows what was true an hour ago instead of an empty list under
// "couldn't reach the explorer".
//
// The key carries the wallet id as well as the coin: switching wallets must
// never show the other one's transactions.
const HISTORY_CACHE_ROWS = 40
const historyCacheKey = (walletId, coinId) => `historyCache:${walletId}:${coinId}`

/** { at: ISO string, items: [...] } for one wallet's coin, or null. */
async function readHistoryCache(walletId, coinId) {
  if (!walletId) return null
  const key = historyCacheKey(walletId, coinId)
  const got = await api.storage.local.get(key)
  const entry = got?.[key]
  if (!entry || !Array.isArray(entry.items) || typeof entry.at !== 'string') return null
  return entry
}

/** Remember one coin's rows for this wallet. Returns the time it was stored. */
async function writeHistoryCache(walletId, coinId, items) {
  if (!walletId) return null
  const at = new Date().toISOString()
  const rows = [...items]
    .sort((a, b) => String(b.at).localeCompare(String(a.at)))
    .slice(0, HISTORY_CACHE_ROWS)
  await api.storage.local.set({ [historyCacheKey(walletId, coinId)]: { at, items: rows } })
  return at
}

/** Drop every cached coin for a wallet that no longer exists. */
async function forgetHistoryCache(walletId) {
  if (!walletId) return
  await api.storage.local.remove(COINS.map((c) => historyCacheKey(walletId, c.id)))
}

/**
 * Fill the holes in a chain-history answer from the last good one.
 *
 * A coin that answered is written back — an empty answer is still an answer, and
 * it must not leave older rows lying around to be shown as current. A coin that
 * failed is served from its cache when that cache holds rows, and named in
 * `cached` so the strip can say how old those rows are. `sources` keeps its own
 * meaning (did this fetch work?), so the two facts never get mixed up.
 *
 * Returns what the popup expects: { ok, items, sources, reasons, cached }.
 */
async function withHistoryCache(walletId, result, limit) {
  const sources = result?.sources ?? {}
  const reasons = result?.reasons ?? {}
  const items = Array.isArray(result?.items) ? result.items : []
  const wanted = Number(limit)
  const cap = Number.isFinite(wanted) && wanted > 0 ? Math.floor(wanted) : HISTORY_CACHE_ROWS

  const merged = []
  const cached = {}

  // A wallet with no id (an old single-wallet file, say) has no bucket of its
  // own, and a shared "null" bucket would show one wallet's rows under another.
  // Better to lose the fallback than to mix two people's history.
  if (!walletId) return { ok: result?.ok !== false, items: items.slice(0, cap), sources, reasons, cached }
  for (const c of COINS) {
    if (!sources[c.id]) continue
    if (sources[c.id] === 'ok') {
      const rows = items.filter((i) => i && i.coinId === c.id)
      merged.push(...rows)
      await writeHistoryCache(walletId, c.id, rows).catch(() => {})
      continue
    }
    // Failed: what did this coin last say? Nothing is a valid answer too, but a
    // "cached" chip over an empty list would only add noise, so a cache with no
    // rows is not substituted.
    const entry = await readHistoryCache(walletId, c.id).catch(() => null)
    if (!entry || entry.items.length === 0) continue
    merged.push(...entry.items.filter((i) => i && typeof i === 'object'))
    cached[c.id] = entry.at
  }

  merged.sort((a, b) => String(b.at).localeCompare(String(a.at)))
  return { ok: result?.ok !== false, items: merged.slice(0, cap), sources, reasons, cached }
}

/**
 * Send on any coin. Every path ends at an approval sheet first; nothing is
 * broadcast until the person has seen the recipient, the amount and the fee.
 */
async function sendCoin(coinId, to, amountText) {
  const u = requireUnlocked()
  const c = coin(coinId)
  const raw = parseAmount(amountText, c.decimals)
  const from = addressFor(u.addresses, c) ?? addressFor((await activeWalletMeta())?.addresses, c)
  if (!from) throw walletError(-32602, `This wallet has no ${c.name} address yet.`)

  // ---- EVM: reuse the EIP-1559 path, which already opens the approval sheet.
  if (c.kind === 'evm') {
    if (!isAddress(to)) throw walletError(-32602, 'That is not a valid Ethereum address.')
    const txid = await sendTransaction('Cinder', [{ to, value: `0x${raw.toString(16)}` }], c.chainId)
    await recordSend({ coin: c, from, to, amountFormatted: formatAmount(raw, c.decimals), txid })
    return { txid, coinId: c.id, explorer: c.explorer, symbol: c.symbol, url: explorerTxUrl(c.explorer, txid) }
  }

  if (!addressValid(c.id, to)) throw walletError(-32602, `That is not a valid ${c.name} address.`)

  // ---- Bitcoin family: UTXOs from the chain, fee from the mempool, BIP143 signing.
  if (c.kind === 'utxo') {
    const key = c.id === 'BTC' ? u.keys?.btc : u.keys?.ltc
    if (!key) throw walletError(-4100, 'Unlock the wallet again to sign for this coin.')

    const [unspent, fees] = await Promise.all([net.utxos(c.id, from), net.feeRate(c.id)])
    if (!unspent.ok) throw walletError(-32603, unspent.err)
    if (!fees.ok) throw walletError(-32603, fees.err)

    let built
    try {
      built = buildBtcTransfer({
        coinId: c.id,
        privateKeyHex: key.privateKey,
        publicKeyHex: key.publicKey,
        utxos: unspent.utxos,
        toAddress: to,
        amountSat: raw,
        feeRateSatVb: fees.satPerVb,
        changeAddress: from,
      })
    } catch (err) {
      throw walletError(-32603, err.message)
    }

    await touchAutoLock()
    const decision = await ask({
      type: 'coin-send',
      origin: 'Cinder',
      coinId: c.id,
      coinName: c.name,
      symbol: c.symbol,
      network: c.network,
      from,
      to,
      amountFormatted: formatAmount(raw, c.decimals),
      feeFormatted: formatAmount(built.fee, c.decimals),
      note: `${unspent.utxos.length} coin${unspent.utxos.length === 1 ? '' : 's'} available, ${built.fee > 0n ? formatAmount(built.fee, c.decimals) : '0'} ${c.symbol} network fee.`,
    })
    if (!decision?.approved) throw rejected()

    const sent = await net.broadcast(c.id, built.raw)
    if (!sent.ok) throw walletError(-32603, sent.err)
    const amountFormatted = formatAmount(raw, c.decimals)
    await recordSend({ coin: c, from, to, amountFormatted, txid: sent.txid })
    return { txid: sent.txid, coinId: c.id, explorer: c.explorer, symbol: c.symbol, url: explorerTxUrl(c.explorer, sent.txid) }
  }

  // ---- Solana: blockhash from the cluster, ed25519 over a legacy message.
  const blockhash = await net.solBlockhash()
  if (!blockhash.ok) throw walletError(-32603, blockhash.err)

  let built
  try {
    built = buildSolTransfer({
      from,
      to,
      lamports: raw,
      recentBlockhash: blockhash.blockhash,
      privateKeyHex: u.keys?.sol?.privateKey,
    })
  } catch (err) {
    throw walletError(-32603, err.message)
  }

  await touchAutoLock()
  const decision = await ask({
    type: 'coin-send',
    origin: 'Cinder',
    coinId: 'SOL',
    coinName: c.name,
    symbol: c.symbol,
    network: c.network,
    from,
    to,
    amountFormatted: formatAmount(raw, c.decimals),
    feeFormatted: formatAmount(SOL_FEE_LAMPORTS, c.decimals),
    note: 'Solana charges a fixed 5000 lamports per signature.',
  })
  if (!decision?.approved) throw rejected()

  const sent = await net.broadcast('SOL', built.raw)
  if (!sent.ok) throw walletError(-32603, sent.err)
  await recordSend({ coin: c, from, to, amountFormatted: formatAmount(raw, c.decimals), txid: sent.txid })
  return { txid: sent.txid, coinId: 'SOL', explorer: c.explorer, symbol: c.symbol, url: explorerTxUrl(c.explorer, sent.txid) }
}

async function signMessage(origin, params) {
  const account = requireUnlocked().account
  const [a, b] = params ?? []
  const message = isAddress(b) ? a : b
  if (message === undefined) throw walletError(-32602, 'personal_sign needs a message and an account.')

  const display = decodeMessageForDisplay(message)
  await touchAutoLock()
  const decision = await ask({ type: 'sign-message', origin, address: account.address, display })
  if (!decision?.approved) throw rejected()
  await touchAutoLock()

  const messageToSign = display.hex ?? display.text
  return account.signMessage({ message: { raw: messageToSign } })
}

async function signTypedData(origin, params) {
  const account = requireUnlocked().account
  const raw = params?.find((p) => p && typeof p === 'object') ?? JSON.parse(params?.[1] ?? params?.[0])
  const typed = typeof raw === 'string' ? JSON.parse(raw) : raw
  if (!typed || typeof typed !== 'object' || !typed.domain || !typed.types || !typed.message) {
    throw walletError(-32602, 'The typed-data request is missing domain, types or message.')
  }

  await touchAutoLock()
  const decision = await ask({ type: 'sign-typed-data', origin, address: account.address, typed })
  if (!decision?.approved) throw rejected()
  await touchAutoLock()

  return account.signTypedData(typed)
}

// ------------------------------------------------------------------- rpc ----

async function handleRpc(origin, method, params) {
  await autoUnlock()

  switch (method) {
    // ---- Solana, for Wallet Standard callers and window.solana ---------------
    case 'solana_connect': {
      const u = requireUnlocked()
      const sol = u.keys?.sol
      if (!sol?.address) throw walletError(-32602, 'This wallet has no Solana account.')
      const connections = await local.connections()
      if (!connections[origin]?.solana) {
        const { approved } = await ask({ type: 'connect', origin, address: sol.address, solana: true, chain: { name: 'Solana' } })
        if (!approved) throw rejected()
        connections[origin] = { ...(connections[origin] ?? {}), solana: true, address: sol.address }
        await local.setConnections(connections)
      }
      return { publicKey: sol.address, publicKeyBytes: toBase64(hexToSolanaBytes(sol.publicKey)) }
    }
    case 'solana_disconnect': {
      const connections = await local.connections()
      if (connections[origin]?.solana) {
        delete connections[origin].solana
        await local.setConnections(connections)
      }
      return { ok: true }
    }
    case 'solana_signTransaction':
    case 'solana_signAndSendTransaction': {
      const u = requireUnlocked()
      const sol = u.keys?.sol
      if (!sol?.privateKey) throw walletError(-32602, 'This wallet has no Solana signing key.')
      const connections = await local.connections()
      if (!connections[origin]?.solana) throw unauthorized()
      const bytes = base64ToBytes(msg.params?.transaction)
      const send = msg.method === 'solana_signAndSendTransaction'
      const { approved } = await ask({
        type: 'solana-sign',
        origin,
        address: sol.address,
        sending: send,
        bytes: bytes.length,
      })
      if (!approved) throw rejected()
      const { signedTransaction, signature } = signSolanaTransaction({
        transaction: bytes,
        privateKey: hexToSolanaBytes(sol.privateKey),
      })
      if (!send) return { signedTransaction: toBase64(signedTransaction) }
      const rpcBody = await fetch('https://solana-rpc.publicnode.com', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'sendTransaction',
          params: [toBase64(signedTransaction), { encoding: 'base64', preflightCommitment: 'confirmed' }],
        }),
      }).then((r) => r.json())
      if (rpcBody?.error) throw walletError(-32603, rpcBody.error.message ?? 'The Solana cluster refused it.')
      return { signature: toBase64(signature), txid: rpcBody?.result ?? '' }
    }
    case 'solana_signMessage': {
      const u = requireUnlocked()
      const sol = u.keys?.sol
      if (!sol?.privateKey) throw walletError(-32602, 'This wallet has no Solana signing key.')
      const bytes = base64ToBytes(msg.params?.message)
      const { approved } = await ask({ type: 'solana-sign', origin, address: sol.address, message: true, bytes: bytes.length })
      if (!approved) throw rejected()
      const signature = ed25519.sign(bytes, hexToSolanaBytes(sol.privateKey))
      return { signature: toBase64(signature) }
    }    case 'eth_chainId': {
      const prefs = await local.prefs()
      return chainOf(unlocked?.chainId ?? prefs.chainId).hex
    }
    case 'net_version': {
      const prefs = await local.prefs()
      return String(unlocked?.chainId ?? prefs.chainId)
    }
    case 'eth_accounts': {
      const connected = await connectedAccount(origin)
      return connected ? [connected] : []
    }
    case 'eth_requestAccounts': {
      const account = requireUnlocked()
      const already = await connectedAccount(origin)
      if (already) return [already]

      await touchAutoLock()
      const decision = await ask({
        type: 'connect',
        origin,
        address: account.address,
        chain: chainOf(account.chainId),
      })
      if (!decision?.approved) throw rejected()
      await setConnected(origin, account.address, account.chainId)
      return [account.address]
    }
    case 'wallet_getPermissions': {
      const connected = await connectedAccount(origin)
      return connected ? [{ parentCapability: 'eth_accounts', caveats: [{ type: 'restrictReturnedAccounts', value: [connected] }] }] : []
    }
    case 'wallet_requestPermissions': {
      const accounts = await handleRpc(origin, 'eth_requestAccounts', [])
      return [{ parentCapability: 'eth_accounts', caveats: [{ type: 'restrictReturnedAccounts', value: accounts }] }]
    }
    case 'wallet_switchEthereumChain': {
      const requested = params?.[0]?.chainId
      const target = Object.values(CHAINS).find((c) => c.hex === requested || c.id === Number.parseInt(requested, 16))
      if (!target) throw unknownChain(requested, 'the network was not switched')
      if (unlocked) {
        unlocked = { ...unlocked, chainId: target.id }
        await persistUnlocked()
      }
      const prefs = await local.prefs()
      await local.setPrefs({ ...prefs, chainId: target.id })
      await broadcastAll('chainChanged', [target.hex])
      return null
    }
    case 'wallet_addEthereumChain': {
      const requested = params?.[0]
      const hex = requested?.chainId
      const target = Object.values(CHAINS).find((c) => c.hex === hex || c.id === Number.parseInt(hex, 16))
      if (!target) throw unknownChain(hex, 'the network was not added')
      // We already know the chain, so the useful answer is to switch to it.
      return handleRpc(origin, 'wallet_switchEthereumChain', [{ chainId: target.hex }])
    }
    case 'wallet_getCapabilities':
      // EIP-5792. Answer locally: a node would reject the method and wagmi
      // would surface that as a failed connect on some dApps.
      return {}
    case 'wallet_revokePermissions': {
      const connections = await local.connections()
      delete connections[origin]
      await local.setConnections(connections)
      await emitToOrigin(origin, 'accountsChanged', [[]])
      return null
    }
    case 'eth_coinbase': {
      // Legacy method some older bridges still probe before offering a connect.
      const connected = await connectedAccount(origin)
      return connected ?? null
    }
    case 'personal_sign':
      if (!(await connectedAccount(origin))) throw unauthorized()
      return signMessage(origin, params)
    case 'eth_signTypedData':
    case 'eth_signTypedData_v3':
    case 'eth_signTypedData_v4':
      if (!(await connectedAccount(origin))) throw unauthorized()
      return signTypedData(origin, params)
    case 'eth_sendTransaction':
      if (!(await connectedAccount(origin))) throw unauthorized()
      return sendTransaction(origin, params)
    case 'eth_sign':
      throw walletError(4200, 'eth_sign (blind signing of a hash) is not supported by Cinder.')
    case 'eth_getEncryptionPublicKey':
    case 'eth_decrypt':
      throw walletError(4200, 'Cinder does not implement message encryption.')
    default:
      break
  }

  // Everything else is a plain node read; a wallet that fails these breaks dApps.
  const prefs = await local.prefs()
  const chain = chainOf(unlocked?.chainId ?? prefs.chainId)
  try {
    return await chain.client.request({ method, params: params ?? [] })
  } catch (err) {
    throw walletError(err.code ?? -32603, err.shortMessage ?? err.message ?? 'The node rejected this request.')
  }
}

// ------------------------------------------------------- wallet commands ----

async function walletCommand(action, payload) {
  await autoUnlock()

  switch (action) {
    case 'status': {
      const wallets = await walletDb.wallets()
      const prefs = await local.prefs()
      const activeId = await walletDb.activeId()
      const active = wallets.find((w) => w.id === activeId) ?? wallets[0] ?? null
      return {
        wallets: wallets.map((w) => ({ id: w.id, name: w.name, created: w.created, address: w.address })),
        activeId: active?.id ?? null,
        unlocked: Boolean(unlocked),
        address: unlocked?.address ?? active?.address ?? null,
        chainId: unlocked?.chainId ?? prefs.chainId,
        chains: Object.values(CHAINS).map((c) => ({ id: c.id, hex: c.hex, name: c.name, currency: c.currency })),
        connections: await local.connections(),
        autoLockMinutes: 5,
      }
    }
    case 'switch-chain': {
      const target = CHAINS[payload?.chainId]
      if (!target) throw walletError(-32602, 'That network is not configured in Cinder.')
      if (unlocked) {
        unlocked = { ...unlocked, chainId: target.id }
        await persistUnlocked()
      }
      const prefs = await local.prefs()
      await local.setPrefs({ ...prefs, chainId: target.id })
      await broadcastAll('chainChanged', [target.hex])
      return { chainId: target.id }
    }
    case 'coins': {
      const addresses = unlocked?.addresses ?? (await activeWalletMeta())?.addresses ?? {}
      return {
        coins: COINS.map((c) => ({
          id: c.id,
          name: c.name,
          symbol: c.symbol,
          network: c.network,
          decimals: c.decimals,
          kind: c.kind,
          explorer: c.explorer,
          address: addressFor(addresses, c),
          path: addresses[c.id]?.path ?? c.path(0),
        })),
      }
    }
    case 'coin-balance': {
      const c = coin(payload?.coinId)
      const addresses = unlocked?.addresses ?? (await activeWalletMeta())?.addresses ?? {}
      const address = addressFor(addresses, c)
      if (!address) throw walletError(-32602, `This wallet has no ${c.name} address yet.`)
      const result = await net.balance(c.id, address)
      return { ...result, id: c.id, address, symbol: c.symbol, decimals: c.decimals }
    }
    case 'coin-send': {
      requireUnlocked()
      return sendCoin(payload?.coinId, payload?.to, payload?.amount)
    }
    case 'settings-get': {
      return { settings: await loadSettings(), defaults: DEFAULT_SETTINGS }
    }
    case 'settings-set': {
      const current = await loadSettings()
      const next = { ...current, ...(payload ?? {}) }
      await api.storage.local.set({ settings: { fiat: next.fiat } })
      if (next.autoLockMinutes !== current.autoLockMinutes) await touchAutoLock()
      return { settings: next }
    }
    case 'prices': {
      const settings = await loadSettings()
      const usd = await net.pricesUsd()
      if (!usd.ok) return { ...usd, fiat: settings.fiat, rate: null }

      // USD is the base; anything else needs one FX rate.
      let rate = 1
      if (settings.fiat !== 'USD') {
        try {
          const res = await fetch(`https://api.frankfurter.app/latest?from=USD&to=${encodeURIComponent(settings.fiat)}`)
          if (!res.ok) throw new Error(`HTTP ${res.status}`)
          const json = await res.json()
          const value = json?.rates?.[settings.fiat]
          rate = typeof value === 'number' ? value : null
        } catch {
          rate = null
        }
      }
      return { ok: true, usd: usd.usd, fiat: settings.fiat, rate, err: '' }
    }
    case 'history': {
      const { sentTx } = await api.storage.local.get('sentTx')
      return { items: Array.isArray(sentTx) ? sentTx : [] }
    }
    case 'chain-history': {
      // The on-chain view for the History tab: every address this wallet owns,
      // fetched in one pass. Not a replacement for 'history' above — that one
      // is what this device sent, this is what the chains say happened to us.
      //
      // A refresh that loses a chain (Base most of all) is answered from what
      // that wallet's coin last returned, so the list is never silently short.
      const meta = await activeWalletMeta()
      const addresses = unlocked?.addresses ?? meta?.addresses ?? {}
      const map = {}
      for (const c of COINS) {
        const a = addressFor(addresses, c)
        if (a) map[c.id] = a
      }
      const limit = payload?.limit ?? 40
      const fresh = await fetchHistory({ addresses: map, limit })
      return withHistoryCache(meta?.id ?? null, fresh, limit)
    }
    case 'coin-max': {
      // The most that can actually leave the wallet: the balance minus what the
      // network will charge, so "All" never throws a fee error at the user.
      const c = coin(payload?.coinId)
      const u = requireUnlocked()
      const from = addressFor(u.addresses, c)
      if (!from) throw walletError(-32602, `This wallet has no ${c.name} address yet.`)

      if (c.kind === 'evm') {
        const chain = chainOf(c.chainId)
        const [balance, fees] = await Promise.all([chain.client.getBalance({ address: from }), chain.client.estimateFeesPerGas()])
        const reserve = 21000n * fees.maxFeePerGas
        const max = balance > reserve ? balance - reserve : 0n
        return { ok: true, raw: max.toString(), formatted: formatAmount(max, c.decimals), reserveFormatted: formatAmount(reserve, c.decimals) }
      }

      if (c.kind === 'utxo') {
        const [unspent, fees] = await Promise.all([net.utxos(c.id, from), net.feeRate(c.id)])
        if (!unspent.ok) throw walletError(-32603, unspent.err)
        if (!fees.ok) throw walletError(-32603, fees.err)
        const total = unspent.utxos.reduce((sum, x) => sum + BigInt(x.value), 0n)
        if (total === 0n) return { ok: true, raw: '0', formatted: '0', reserveFormatted: '0' }
        const vsize = estimateVsize(unspent.utxos.length, 1)
        const fee = BigInt(Math.ceil(vsize * fees.satPerVb))
        const max = total > fee ? total - fee : 0n
        return { ok: true, raw: max.toString(), formatted: formatAmount(max, c.decimals), reserveFormatted: formatAmount(fee, c.decimals) }
      }

      const balance = await net.balance('SOL', from)
      if (!balance.ok) throw walletError(-32603, balance.err)
      const lamports = BigInt(balance.confirmed || '0')
      const max = lamports > SOL_FEE_LAMPORTS ? lamports - SOL_FEE_LAMPORTS : 0n
      return { ok: true, raw: max.toString(), formatted: formatAmount(max, c.decimals), reserveFormatted: formatAmount(SOL_FEE_LAMPORTS, c.decimals) }
    }
    case 'coin-fee-preview': {
      // A preview must not need the sender to be able to afford the amount.
      // estimateGas answers OutOfFunds the moment the typed figure exceeds the
      // balance, and selectUtxos throws when the coins cannot cover it - which is
      // precisely when someone wants to know what the network will charge. Every
      // branch therefore falls back to a nominal transfer and says so with `approx`.
      const c = coin(payload?.coinId)
      const to = payload?.to
      const amountText = payload?.amount
      const u = requireUnlocked()
      const from = addressFor(u.addresses, c)
      if (!from) return { ok: false, err: '' }
      try {
        if (c.kind === 'evm') {
          const chain = chainOf(c.chainId)
          const fees = await chain.client.estimateFeesPerGas()
          let gas = EVM_PLAIN_TRANSFER_GAS
          let approx = true
          if (to && isAddress(to)) {
            try {
              gas = await chain.client.estimateGas({
                account: from,
                to,
                value: amountText ? parseAmount(amountText, c.decimals) : 0n,
              })
              approx = false
            } catch {
              // Unfunded sender or a reverting recipient: price a plain transfer.
            }
          }
          return { ok: true, feeFormatted: formatAmount(gas * fees.maxFeePerGas, c.decimals), symbol: c.symbol, approx }
        }
        if (c.kind === 'utxo') {
          const fees = await net.feeRate(c.id)
          if (!fees.ok) return { ok: false, err: '' }
          let fee = BigInt(Math.ceil(estimateVsize(1, 2) * fees.satPerVb))
          let approx = true
          if (amountText) {
            const amount = parseAmount(amountText, c.decimals)
            const unspent = await net.utxos(c.id, from)
            if (unspent.ok) {
              try {
                fee = selectUtxos({ utxos: unspent.utxos, amountSat: amount, feeRateSatVb: fees.satPerVb }).fee
                approx = false
              } catch {
                // Not enough confirmed coins: the nominal fee is still honest.
              }
            }
          }
          return { ok: true, feeFormatted: formatAmount(fee, c.decimals), symbol: c.symbol, approx }
        }
        return { ok: true, feeFormatted: formatAmount(SOL_FEE_LAMPORTS, c.decimals), symbol: c.symbol, approx: false }
      } catch {
        return { ok: false, err: '' }
      }
    }
    case 'generate': {
      return { mnemonic: newMnemonic(payload?.words === 24 ? 24 : 12) }
    }
    case 'validate': {
      return { valid: isValidMnemonic(payload?.mnemonic) }
    }
    case 'create': {
      const mnemonic = normalizeMnemonic(payload?.mnemonic)
      if (!isValidMnemonic(mnemonic)) throw walletError(-32602, 'That recovery phrase is not a valid BIP39 mnemonic.')
      const { password, name, words } = payload ?? {}
      const material = keyMaterialFor(mnemonic)
      // No password asked for: seal with the device key instead.
      const vault = password
        ? await sealVault({ mnemonic, password, walletName: name ?? 'Wallet' })
        : sealWithKey({ mnemonic, key: await getDeviceKey(), walletName: name ?? 'Wallet' })
      const id = crypto.randomUUID()
      const meta = {
        id,
        name: (name && String(name).slice(0, 40)) || `Wallet ${(await walletDb.wallets()).length + 1}`,
        created: vault.created,
        address: material.addresses.ETH.address,
        addresses: material.addresses,
        words: words ?? mnemonic.split(' ').length,
      }
      const wallets = await walletDb.wallets()
      wallets.push(meta)
      await walletDb.setWallets(wallets)
      await walletDb.setVault(id, vault)
      await walletDb.setActiveId(id)

      unlocked = {
        address: material.eth.address,
        privateKey: material.eth.privateKey,
        account: privateKeyToAccount(material.eth.privateKey),
        chainId: (await local.prefs()).chainId,
        addresses: material.addresses,
        keys: material.keys,
      }
      await persistUnlocked()
      await touchAutoLock()
      return { id, address: material.eth.address, addresses: material.addresses }
    }
    case 'unlock': {
      const { password, id } = payload ?? {}
      const wallets = await walletDb.wallets()
      const target = id ?? (await walletDb.activeId()) ?? wallets[0]?.id
      if (!target) throw walletError(-32602, 'There is no wallet on this device yet.')
      const vault = await walletDb.vault(target)
      if (!vault) throw walletError(-32602, 'That wallet has no vault file; it may have been removed.')
      const mnemonic = needsPassword(vault) ? await openVault(vault, password ?? '') : openWithKey(vault, await getDeviceKey())
      const material = keyMaterialFor(mnemonic)
      const prefs = await local.prefs()
      unlocked = {
        address: material.eth.address,
        privateKey: material.eth.privateKey,
        account: privateKeyToAccount(material.eth.privateKey),
        chainId: prefs.chainId,
        addresses: material.addresses,
        keys: material.keys,
      }
      await walletDb.setActiveId(target)
      await persistUnlocked()
      await touchAutoLock()
      await broadcastAll('accountsChanged', [[material.eth.address]])
      return { id: target, address: material.eth.address, addresses: material.addresses }
    }
    case 'lock': {
      await lock()
      return { locked: true }
    }
    case 'switch': {
      const { id } = payload ?? {}
      const wallets = await walletDb.wallets()
      const target = wallets.find((w) => w.id === id)
      if (!target) throw walletError(-32602, 'That wallet is not on this device.')
      await lock()
      await walletDb.setActiveId(id)
      return { id }
    }
    case 'rename': {
      const { id, name } = payload ?? {}
      const wallets = await walletDb.wallets()
      const target = wallets.find((w) => w.id === id)
      if (!target) throw walletError(-32602, 'That wallet is not on this device.')
      target.name = String(name ?? '').slice(0, 40) || target.name
      await walletDb.setWallets(wallets)
      return { id, name: target.name }
    }
    case 'delete': {
      const { id } = payload ?? {}
      const wallets = (await walletDb.wallets()).filter((w) => w.id !== id)
      await walletDb.setWallets(wallets)
      await walletDb.removeVault(id)
      // A deleted wallet's transactions must not linger in local storage either.
      await forgetHistoryCache(id).catch(() => {})
      if ((await walletDb.activeId()) === id) {
        await lock()
        await walletDb.setActiveId(wallets[0]?.id ?? null)
      }
      return { deleted: id }
    }
    case 'export-phrase': {
      const { password, id } = payload ?? {}
      const target = id ?? (await walletDb.activeId())
      const vault = await walletDb.vault(target)
      if (!vault) throw walletError(-32602, 'That wallet has no vault file.')
      const mnemonic = needsPassword(vault) ? await openVault(vault, password ?? '') : openWithKey(vault, await getDeviceKey())
      return { mnemonic, needsPassword: needsPassword(vault) }
    }
    case 'connections': {
      return { connections: await local.connections() }
    }
    case 'disconnect': {
      const { origin } = payload ?? {}
      const connections = await local.connections()
      delete connections[origin]
      await local.setConnections(connections)
      if (origin) await emitToOrigin(origin, 'accountsChanged', [[]])
      return { connections }
    }
    case 'balance': {
      const address = unlocked?.address
      if (!address) return { wei: '0', formatted: '0' }
      const prefs = await local.prefs()
      const chain = chainOf(unlocked?.chainId ?? prefs.chainId)
      const wei = await chain.client.getBalance({ address })
      return { wei: wei.toString(), formatted: formatEther(wei) }
    }
    default:
      throw walletError(-32602, `Unknown wallet command "${action}".`)
  }
}

// --------------------------------------------------------- message router ----

api.runtime.onMessage.addListener((msg, sender, respond) => {
  if (!msg || typeof msg !== 'object') return false

  if (msg.kind === 'rpc') {
    const origin = sender.origin ?? (sender.url ? new URL(sender.url).origin : null)
    if (!origin) {
      respond({ error: { code: 4100, message: 'This request did not come from a web page.' } })
      return false
    }
    handleRpc(origin, msg.method, msg.params).then(
      (result) => respond({ result }),
      (err) => respond({ error: { code: err?.code ?? -32603, message: err?.message ?? 'Request failed.' } }),
    )
    return true
  }

  if (msg.kind === 'wallet') {
    walletCommand(msg.action, msg.payload).then(
      (result) => respond({ result }),
      (err) => respond({ error: { code: err?.code ?? -32603, message: err?.message ?? 'Command failed.' } }),
    )
    return true
  }

  if (msg.kind === 'approval-get') {
    sessionStore.get(`approval:${msg.id}`).then((payload) => respond({ result: payload }))
    return true
  }

  if (msg.kind === 'approval-result') {
    settle(msg.id, { approved: Boolean(msg.approved), data: msg.data }).catch(() => {})
    respond({ result: { ok: true } })
    return false
  }

  return false
})

// Crypto, so say so plainly on install rather than after the first surprise.
api.runtime.onInstalled.addListener(() => {
  api.storage.local.get('connections').then(({ connections }) => {
    if (!connections) api.storage.local.set({ connections: {} })
  })
})
