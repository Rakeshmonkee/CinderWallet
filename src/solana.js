// solana.js — sign a serialized Solana transaction with a Solana account key.
//
// A swap on an aggregator arrives as bytes, not as a friendly object, so this is
// the whole interface: take the wire format, fill the signature slot, hand back
// the same bytes. Nothing here talks to the network or to the DOM, which is what
// makes it unit-testable.
//
// Wire format (Solana "legacy" and v0 messages alike):
//   [compact-u16 signature count][64 bytes per signature][message bytes]
// The signatures are placeholders until someone signs; the signer covers only the
// message bytes, and its 64-byte ed25519 signature goes in the *first* slot,
// because this wallet is the fee payer and sole signer of what it hands over.
import { ed25519 } from '@noble/curves/ed25519.js'
import { base58 } from '@scure/base'

const SIG_LEN = 64

/** Read Solana's compact-u16: 7 bits per byte, high bit means "another follows". */
export function readCompactU16(bytes, offset = 0) {
  let value = 0
  let size = 0
  for (let i = 0; i < 3; i++) {
    const byte = bytes[offset + i]
    if (byte === undefined) throw new Error('Truncated transaction: the signature count runs off the end.')
    value |= (byte & 0x7f) << (7 * i)
    size++
    if ((byte & 0x80) === 0) return { value, size }
  }
  throw new Error('Unreadable signature count.')
}

/**
 * Sign a serialized transaction: { transaction: Uint8Array, privateKey: Uint8Array }
 *   -> { signedTransaction: Uint8Array, signature: Uint8Array }
 *
 * Throws rather than guessing when the bytes do not look like a transaction, so a
 * malformed request is refused outright instead of producing a signature over
 * something unexpected.
 */
export function signSolanaTransaction({ transaction, privateKey }) {
  if (!(transaction instanceof Uint8Array) || transaction.length === 0) {
    throw new Error('No transaction to sign.')
  }
  if (!(privateKey instanceof Uint8Array) || privateKey.length !== 32) {
    throw new Error('The Solana key must be 32 bytes.')
  }

  const { value: signatureCount, size: headerSize } = readCompactU16(transaction, 0)
  if (signatureCount < 1) throw new Error('This transaction has no signature slot to fill.')
  const messageStart = headerSize + SIG_LEN * signatureCount
  if (messageStart >= transaction.length) throw new Error('This transaction has no message to sign.')

  const message = transaction.subarray(messageStart)
  const signature = ed25519.sign(message, privateKey)
  if (signature.length !== SIG_LEN) throw new Error('The signature came out the wrong size.')

  const signedTransaction = transaction.slice()
  signedTransaction.set(signature, headerSize) // first slot: this wallet is the signer
  return { signedTransaction, signature }
}

/** base58 of an address, from the 32 raw bytes or from a hex key material string. */
export function addressFromPublicKey(publicKeyBytes) {
  return base58.encode(publicKeyBytes)
}

export function hexToBytes(hex) {
  const clean = String(hex ?? '').trim()
  if (clean.length % 2 !== 0 || (clean.length > 0 && !/^[0-9a-fA-F]+$/.test(clean))) {
    throw new Error('That is not a hex string.')
  }
  const out = new Uint8Array(clean.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  return out
}

export function bytesToBase64(bytes) {
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}

export function base64ToBytes(text) {
  const binary = atob(String(text ?? ''))
  const out = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i)
  return out
}
