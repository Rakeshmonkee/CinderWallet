// chains.js — the coin registry, mirroring src/wallet_api.h in the desktop app:
// same coins, same order, same decimals, same derivation paths, with one
// deliberate exception marked below.

export const kCoinCount = 6

/**
 * kind: 'utxo' Bitcoin-family, 'evm' secp256k1 account, 'sol' ed25519 account.
 * path(i) returns the BIP32/SLIP-0010 path for receive index i.
 */
export const COINS = [
  {
    id: 'BTC',
    name: 'Bitcoin',
    symbol: 'BTC',
    network: 'Bitcoin',
    decimals: 8,
    kind: 'utxo',
    path: (i = 0) => `m/84'/0'/0'/0/${i}`,
    explorer: 'https://mempool.space',
  },
  {
    id: 'ETH',
    name: 'Ethereum',
    symbol: 'ETH',
    network: 'Ethereum',
    decimals: 18,
    kind: 'evm',
    chainId: 1,
    path: (i = 0) => `m/44'/60'/0'/0/${i}`,
    explorer: 'https://etherscan.io',
  },
  {
    id: 'ETH_BASE',
    name: 'Ethereum (Base)',
    symbol: 'ETH',
    network: 'Base',
    decimals: 18,
    kind: 'evm',
    chainId: 8453,
    path: (i = 0) => `m/44'/60'/0'/0/${i}`,
    explorer: 'https://basescan.org',
  },
  {
    // Added beyond the desktop app's five coins: PancakeSwap lives on BNB Smart
    // Chain, and a wallet that cannot show or send BNB is not much use there.
    // Same BIP44 path as ETH, so it is the same address, which is standard.
    id: 'BNB',
    name: 'BNB Smart Chain',
    symbol: 'BNB',
    network: 'BNB Chain',
    decimals: 18,
    kind: 'evm',
    chainId: 56,
    path: (i = 0) => `m/44'/60'/0'/0/${i}`,
    explorer: 'https://bscscan.com',
  },
  {
    id: 'SOL',
    name: 'Solana',
    symbol: 'SOL',
    network: 'Solana',
    decimals: 9,
    kind: 'sol',
    // DELIBERATE DIVERGENCE from the desktop app. hd.cpp derives Solana at
    // m/44'/501'/0'/i by reusing a secp256k1 BIP32 leaf key as an ed25519 seed,
    // and documents that the result does not match Phantom/Solflare. That makes
    // the address unrecoverable in every other wallet, so this port uses the
    // ecosystem standard: SLIP-0010 ed25519 at m/44'/501'/0'/0'.
    path: () => "m/44'/501'/0'/0'",
    explorer: 'https://solscan.io',
  },
  {
    id: 'LTC',
    name: 'Litecoin',
    symbol: 'LTC',
    network: 'Litecoin',
    decimals: 8,
    kind: 'utxo',
    path: (i = 0) => `m/84'/2'/0'/0/${i}`,
    explorer: 'https://litecoinspace.org',
  },
]

const BY_ID = new Map(COINS.map((c) => [c.id, c]))

export function coin(id) {
  const c = BY_ID.get(String(id ?? '').toUpperCase())
  if (!c) throw new Error(`Unknown coin "${id}".`)
  return c
}

export const coinIds = () => COINS.map((c) => c.id)
export const evmCoins = () => COINS.filter((c) => c.kind === 'evm')
export const isEvm = (id) => coin(id).kind === 'evm'
export const isUtxo = (id) => coin(id).kind === 'utxo'

/** Coins that share one address (ETH and Base do). */
export function sameAccount(a, b) {
  const ca = coin(a)
  const cb = coin(b)
  return ca.kind === 'evm' && cb.kind === 'evm'
}

/** Human amount string with no floating-point maths, as amount_to_decimal does. */
export function formatAmount(raw, decimals) {
  const value = BigInt(raw ?? '0')
  const negative = value < 0n
  const abs = negative ? -value : value
  const base = 10n ** BigInt(decimals)
  const whole = abs / base
  const frac = (abs % base).toString().padStart(decimals, '0').replace(/0+$/, '')
  const body = frac ? `${whole}.${frac}` : `${whole}`
  return negative ? `-${body}` : body
}

/** Parse a decimal amount string into integer base units, refusing precision loss. */
export function parseAmount(text, decimals) {
  const s = String(text ?? '').trim()
  if (!/^\d*(\.\d*)?$/.test(s) || s === '' || s === '.') throw new Error('Enter an amount as a number, like 0.5')
  const [whole = '0', frac = ''] = s.split('.')
  if (frac.length > decimals) throw new Error(`This coin takes at most ${decimals} decimal places.`)
  const padded = frac.padEnd(decimals, '0')
  const raw = BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt(padded || '0')
  if (raw <= 0n) throw new Error('The amount must be greater than zero.')
  return raw
}
