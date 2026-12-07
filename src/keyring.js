// keyring.js — BIP39/BIP32 key material and the encrypted vault.
//
// Vault format is field-for-field the one the C++ desktop app writes
// (src/core/storage.cpp, "wallet file (C)" in wallet_api.h):
//
//   key  = PBKDF2-HMAC-SHA512(utf8(password), salt, kdf_iters, 32)
//   data = ChaCha20-Poly1305(key, nonce, utf8(mnemonic), aad="")   -> ct || tag16
//
//   {"version":1,"name":…,"created":…,"kdf":"pbkdf2-hmac-sha512","kdf_iters":210000,
//    "salt":"<32 hex>","cipher":"chacha20poly1305","nonce":"<24 hex>","data":"<hex>"}
//
// Same KDF iteration count and same cipher as the desktop build, so a vault
// written here opens there and the other way round.

import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { pbkdf2Async } from '@noble/hashes/pbkdf2.js'
import { sha512 } from '@noble/hashes/sha2.js'
import { HDKey } from '@scure/bip32'
import { generateMnemonic, mnemonicToSeedSync, validateMnemonic } from '@scure/bip39'
import { wordlist } from '@scure/bip39/wordlists/english.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { base58 } from '@scure/base'
import { NETWORK, p2wpkh } from '@scure/btc-signer'
import { privateKeyToAddress } from 'viem/accounts'
import { deriveEd25519 } from './slip10.js'

export const VAULT_VERSION = 1
export const KDF_NAME = 'pbkdf2-hmac-sha512'
export const CIPHER_NAME = 'chacha20poly1305'
export const KDF_ITERS = 210000
const SALT_LEN = 16
const NONCE_LEN = 12
const KEY_LEN = 32

const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')

function unhex(s) {
  if (typeof s !== 'string' || s.length === 0 || s.length % 2 !== 0) return null
  const out = new Uint8Array(s.length / 2)
  for (let i = 0; i < out.length; i++) {
    const v = Number.parseInt(s.slice(i * 2, i * 2 + 2), 16)
    if (Number.isNaN(v)) return null
    out[i] = v
  }
  return out
}

function randomBytes(n) {
  const b = new Uint8Array(n)
  crypto.getRandomValues(b)
  return b
}

const utf8 = (s) => new TextEncoder().encode(s)
const fromUtf8 = (b) => new TextDecoder().decode(b)

/** Trim, lower-case and collapse whitespace, exactly as the C++ bip39_valid does. */
export function normalizeMnemonic(m) {
  return String(m ?? '').trim().toLowerCase().replace(/\s+/g, ' ')
}

export function newMnemonic(words = 12) {
  if (words !== 12 && words !== 24) throw new Error('words must be 12 or 24')
  return generateMnemonic(wordlist, words === 24 ? 256 : 128)
}

export function isValidMnemonic(m) {
  return validateMnemonic(normalizeMnemonic(m), wordlist)
}

async function deriveKey(password, salt, iters) {
  return pbkdf2Async(sha512, utf8(password), salt, { c: iters, dkLen: KEY_LEN })
}

/**
 * Encrypt a mnemonic into the desktop-compatible vault object.
 * `salt`/`nonce` exist only so tests can pin a deterministic vector.
 */
export async function sealVault({ mnemonic, password, walletName = '', iters = KDF_ITERS, salt, nonce }) {
  const phrase = normalizeMnemonic(mnemonic)
  if (!isValidMnemonic(phrase)) throw new Error('That recovery phrase is not a valid BIP39 mnemonic.')
  if (!password) throw new Error('A password is required to save the wallet.')

  const s = salt ?? randomBytes(SALT_LEN)
  const n = nonce ?? randomBytes(NONCE_LEN)
  if (s.length !== SALT_LEN) throw new Error(`salt must be ${SALT_LEN} bytes`)
  if (n.length !== NONCE_LEN) throw new Error(`nonce must be ${NONCE_LEN} bytes`)

  const key = await deriveKey(password, s, iters)
  let blob
  try {
    blob = chacha20poly1305(key, n).encrypt(utf8(phrase))
  } finally {
    key.fill(0)
  }

  return {
    version: VAULT_VERSION,
    wallet_name: walletName,
    created: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    kdf: KDF_NAME,
    kdf_iters: iters,
    salt: hex(s),
    cipher: CIPHER_NAME,
    nonce: hex(n),
    data: hex(blob),
  }
}

/** Decrypt a vault object back to its mnemonic. Throws on a wrong password or tampering. */
export async function openVault(vault, password) {
  if (!vault || typeof vault !== 'object') throw new Error('No wallet file to open.')
  if (vault.version !== VAULT_VERSION) throw new Error(`This wallet uses format version ${vault.version}; this build understands ${VAULT_VERSION}.`)
  if (vault.kdf !== KDF_NAME) throw new Error(`Unsupported key derivation "${vault.kdf}".`)
  if (vault.cipher !== CIPHER_NAME) throw new Error(`Unsupported cipher "${vault.cipher}".`)
  if (!Number.isSafeInteger(vault.kdf_iters) || vault.kdf_iters <= 0 || vault.kdf_iters > 10_000_000) {
    throw new Error('The wallet file has an out-of-range kdf_iters.')
  }

  const salt = unhex(vault.salt)
  const nonce = unhex(vault.nonce)
  const blob = unhex(vault.data)
  if (!salt || salt.length !== SALT_LEN) throw new Error('The wallet file has an unreadable salt.')
  if (!nonce || nonce.length !== NONCE_LEN) throw new Error('The wallet file has an unreadable nonce.')
  if (!blob || blob.length <= 16) throw new Error('The wallet file has an unreadable ciphertext.')

  const key = await deriveKey(password, salt, vault.kdf_iters)
  let plain
  try {
    plain = chacha20poly1305(key, nonce).decrypt(blob)
  } catch {
    throw new Error('Wrong password, or the wallet file has been tampered with.')
  } finally {
    key.fill(0)
  }
  return normalizeMnemonic(fromUtf8(plain))
}

// Derivation paths are the desktop app's (wallet_api.h, hd_derive_key):
//   ETH/Base : m/44'/60'/0'/0/<i>     -> EIP-55 address
//   BTC/LTC  : m/84'/<0|2>'/0'/0/<i>  -> native segwit
//   SOL      : m/44'/501'/0'/<i>      -> base58 ed25519 pubkey
export const EVM_PATH = (index = 0) => `m/44'/60'/0'/0/${index}`

/** Derive one EVM account. Index 0 must equal the C++ build's ETH address. */
export function deriveEvmKey(mnemonic, index = 0) {
  const seed = mnemonicToSeedSync(normalizeMnemonic(mnemonic))
  const node = HDKey.fromMasterSeed(seed).derive(EVM_PATH(index))
  if (!node.privateKey) throw new Error('derivation produced no private key')
  const privateKey = `0x${hex(node.privateKey)}`
  seed.fill(0)
  return { index, path: EVM_PATH(index), privateKey, address: privateKeyToAddress(privateKey) }
}

/** True when this vault needs a password (the desktop-compatible format). */
export const needsPassword = (vault) => vault?.kdf === KDF_NAME

export const RAW_KEY_KDF = 'raw-key'

/**
 * Seal with a raw 32-byte key instead of a password.
 *
 * There is no password to stretch here, so no PBKDF2: the device key is already
 * full-entropy random. Same cipher and same AEAD tag as the password format, so
 * a tampered file is still refused rather than decrypted to rubbish.
 *
 * Be clear about what this buys: it keeps the phrase out of plaintext in
 * storage. It does NOT protect against someone who can read extension storage,
 * because the key lives beside the ciphertext. A password was the only defence
 * against that, and removing it is a deliberate trade.
 */
export function sealWithKey({ mnemonic, key, walletName = '' }) {
  const phrase = normalizeMnemonic(mnemonic)
  if (!isValidMnemonic(phrase)) throw new Error('That recovery phrase is not a valid BIP39 mnemonic.')
  if (!(key instanceof Uint8Array) || key.length !== KEY_LEN) throw new Error(`The device key must be ${KEY_LEN} bytes.`)

  const nonce = randomBytes(NONCE_LEN)
  const blob = chacha20poly1305(key, nonce).encrypt(utf8(phrase))

  return {
    version: VAULT_VERSION,
    wallet_name: walletName,
    created: new Date().toISOString().replace(/\.\d+Z$/, 'Z'),
    kdf: RAW_KEY_KDF,
    cipher: CIPHER_NAME,
    nonce: hex(nonce),
    data: hex(blob),
  }
}

/** Open a vault sealed with sealWithKey. Throws on a wrong key or tampering. */
export function openWithKey(vault, key) {
  if (!vault || typeof vault !== 'object') throw new Error('No wallet file to open.')
  if (vault.version !== VAULT_VERSION) throw new Error(`This wallet uses format version ${vault.version}.`)
  if (vault.kdf !== RAW_KEY_KDF) throw new Error('This wallet is password-protected; it needs the password path.')
  if (vault.cipher !== CIPHER_NAME) throw new Error(`Unsupported cipher "${vault.cipher}".`)
  if (!(key instanceof Uint8Array) || key.length !== KEY_LEN) throw new Error('The device key must be 32 bytes.')

  const nonce = unhex(vault.nonce)
  const blob = unhex(vault.data)
  if (!nonce || nonce.length !== NONCE_LEN) throw new Error('The wallet file has an unreadable nonce.')
  if (!blob || blob.length <= 16) throw new Error('The wallet file has an unreadable ciphertext.')

  let plain
  try {
    plain = chacha20poly1305(key, nonce).decrypt(blob)
  } catch {
    throw new Error('The wallet could not be opened: the device key does not match this file, or it was tampered with.')
  }
  return normalizeMnemonic(fromUtf8(plain))
}

// ---------------------------------------------------------------------------
// Bitcoin family (BIP84 native segwit) and Solana (SLIP-0010 ed25519).
// Same paths as the desktop app for BTC/LTC; Solana is the standard
// Phantom-compatible path on purpose — see the note in chains.js.
// ---------------------------------------------------------------------------

/** Litecoin mainnet. bech32 "ltc", p2pkh 0x30, p2sh 0x32, wif 0xb0. */
export const LITECOIN = { bech32: 'ltc', pubKeyHash: 0x30, scriptHash: 0x32, wif: 0xb0 }

export const BTC_PATH = (index = 0) => `m/84'/0'/0'/0/${index}`
export const LTC_PATH = (index = 0) => `m/84'/2'/0'/0/${index}`
export const SOL_PATH = () => "m/44'/501'/0'/0'"

function deriveBtcFamily(mnemonic, index, path, network) {
  const seed = mnemonicToSeedSync(normalizeMnemonic(mnemonic))
  try {
    const node = HDKey.fromMasterSeed(seed).derive(path)
    if (!node.privateKey || !node.publicKey) throw new Error('derivation produced no key material')
    const { address } = p2wpkh(node.publicKey, network)
    return {
      index,
      path,
      privateKey: `0x${hex(node.privateKey)}`,
      publicKey: hex(node.publicKey),
      address,
    }
  } finally {
    seed.fill(0)
  }
}

/** BTC, m/84'/0'/0'/0/<i>, bc1… */
export function deriveBtc(mnemonic, index = 0) {
  return deriveBtcFamily(mnemonic, index, BTC_PATH(index), NETWORK)
}

/** LTC, m/84'/2'/0'/0/<i>, ltc1… */
export function deriveLtc(mnemonic, index = 0) {
  return deriveBtcFamily(mnemonic, index, LTC_PATH(index), LITECOIN)
}

/** SOL, SLIP-0010 ed25519 at m/44'/501'/0'/0', address = base58(pubkey). */
export function deriveSol(mnemonic) {
  const seed = mnemonicToSeedSync(normalizeMnemonic(mnemonic))
  try {
    const { key } = deriveEd25519(seed, SOL_PATH())
    const pub = ed25519.getPublicKey(key)
    return {
      index: 0,
      path: SOL_PATH(),
      privateKey: hex(key),
      publicKey: hex(pub),
      address: base58.encode(pub),
    }
  } finally {
    seed.fill(0)
  }
}

/** Every address one phrase owns, in the desktop app's coin order. */
export function deriveAll(mnemonic) {
  const btc = deriveBtc(mnemonic, 0)
  const eth = deriveEvmKey(mnemonic, 0)
  const sol = deriveSol(mnemonic)
  const ltc = deriveLtc(mnemonic, 0)
  return {
    BTC: { address: btc.address, path: btc.path },
    ETH: { address: eth.address, path: eth.path },
    ETH_BASE: { address: eth.address, path: eth.path },
    BNB: { address: eth.address, path: eth.path },
    SOL: { address: sol.address, path: sol.path },
    LTC: { address: ltc.address, path: ltc.path },
  }
}
