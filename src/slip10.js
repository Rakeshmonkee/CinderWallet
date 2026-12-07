// slip10.js — SLIP-0010 ed25519 derivation.
//
// Solana (and any ed25519 chain) does NOT use BIP32 over secp256k1. SLIP-0010
// ed25519 allows hardened steps only, and every index in the path must be
// hardened. Mainstream Solana wallets all derive mnemonic -> BIP39 seed ->
// m/44'/501'/0'/0', which is what this implements.

import { hmac } from '@noble/hashes/hmac.js'
import { sha512 } from '@noble/hashes/sha2.js'

const HARDENED = 0x80000000
const CURVE_KEY = new TextEncoder().encode('ed25519 seed')

/** "m/44'/501'/0'/0'" -> [44, 501, 0, 0] as raw indices (hardening applied here). */
export function parseEd25519Path(path) {
  const text = String(path ?? '').trim()
  if (!/^m(\/\d+')+$/.test(text)) {
    throw new Error(`ed25519 paths allow hardened steps only, got "${text}".`)
  }
  return text
    .slice(2)
    .split('/')
    .map((part) => {
      const index = Number(part.slice(0, -1))
      if (!Number.isSafeInteger(index) || index < 0 || index >= HARDENED) {
        throw new Error(`Path step "${part}" is out of range.`)
      }
      return index + HARDENED
    })
}

/**
 * @param {Uint8Array} seed  BIP39 seed (64 bytes)
 * @param {string} path      e.g. "m/44'/501'/0'/0'"
 * @returns {{ key: Uint8Array, chainCode: Uint8Array }}
 */
export function deriveEd25519(seed, path) {
  if (!(seed instanceof Uint8Array) || seed.length < 16) throw new Error('deriveEd25519 needs a seed.')

  let I = hmac(sha512, CURVE_KEY, seed)
  let key = I.slice(0, 32)
  let chainCode = I.slice(32)

  for (const index of parseEd25519Path(path)) {
    const data = new Uint8Array(1 + 32 + 4)
    data[0] = 0x00
    data.set(key, 1)
    new DataView(data.buffer).setUint32(33, index, false) // big-endian, per SLIP-0010
    I = hmac(sha512, chainCode, data)
    key = I.slice(0, 32)
    chainCode = I.slice(32)
  }

  return { key, chainCode }
}

export const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
