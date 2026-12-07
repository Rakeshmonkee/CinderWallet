// The Solana signing path a swap aggregator depends on. No network, no DOM, so
// every case here is a real assertion about bytes.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readCompactU16, signSolanaTransaction, hexToBytes, bytesToBase64, base64ToBytes } from '../src/solana.js'
import { ed25519 } from '@noble/curves/ed25519.js'

// Deterministic key: 32 bytes of 0x01 is a valid ed25519 secret key.
const PRIVATE_KEY = new Uint8Array(32).fill(1)
const PUBLIC_KEY = ed25519.getPublicKey(PRIVATE_KEY)

// A plausible legacy message: 1 required signature, then header + a few bytes.
const MESSAGE = Uint8Array.from([
  0x01, 0x00, 0x01, // header: 1 required signature, 0 readonly signed, 1 readonly unsigned
  0x03, // 3 account keys
  ...PUBLIC_KEY,
  ...new Uint8Array(32).fill(2),
  ...new Uint8Array(32).fill(3),
  0x11, 0x22, 0x33, 0x44, // blockhash tail
  0x02, 0x00, 0x00, // one instruction
])

function serializeWithPlaceholders(message, signatureCount = 1) {
  const out = new Uint8Array(1 + 64 * signatureCount + message.length)
  out[0] = signatureCount
  out.set(message, 1 + 64 * signatureCount)
  return out
}

test('a signed transaction fills the first signature slot and covers only the message', () => {
  const unsigned = serializeWithPlaceholders(MESSAGE)
  const { signedTransaction, signature } = signSolanaTransaction({
    transaction: unsigned,
    privateKey: PRIVATE_KEY,
  })

  assert.equal(signedTransaction.length, unsigned.length, 'the length must not change')
  assert.deepEqual(
    signedTransaction.subarray(1 + 64),
    MESSAGE,
    'the message must be untouched — signing it must not rewrite it',
  )
  assert.deepEqual(
    signedTransaction.subarray(1, 1 + 64),
    signature,
    'the first slot holds our signature',
  )
  assert.equal(signature.length, 64)
  assert.ok(
    ed25519.verify(signature, MESSAGE, PUBLIC_KEY),
    'the signature must verify against the message bytes alone',
  )
})

test('a two-signature transaction leaves the other slot alone', () => {
  const unsigned = serializeWithPlaceholders(MESSAGE, 2)
  const { signedTransaction } = signSolanaTransaction({ transaction: unsigned, privateKey: PRIVATE_KEY })
  assert.deepEqual(
    signedTransaction.subarray(1 + 64, 1 + 128),
    new Uint8Array(64),
    'the second signature slot stays empty for the other signer',
  )
  assert.deepEqual(signedTransaction.subarray(1 + 128), MESSAGE)
})

test('compact-u16 is read the way Solana writes it', () => {
  assert.deepEqual(readCompactU16(Uint8Array.from([0x01]), 0), { value: 1, size: 1 })
  assert.deepEqual(readCompactU16(Uint8Array.from([0x80, 0x01]), 0), { value: 128, size: 2 })
  assert.deepEqual(readCompactU16(Uint8Array.from([0xff, 0x01]), 0), { value: 255, size: 2 })
  assert.throws(() => readCompactU16(Uint8Array.from([0x80, 0x80, 0x80]), 0), /Unreadable signature count/)
})

test('malformed input is refused instead of signed', () => {
  assert.throws(() => signSolanaTransaction({ transaction: new Uint8Array(0), privateKey: PRIVATE_KEY }), /No transaction/)
  assert.throws(
    () => signSolanaTransaction({ transaction: serializeWithPlaceholders(MESSAGE), privateKey: new Uint8Array(31) }),
    /32 bytes/,
  )
  // signature count 0: nothing this wallet could fill
  assert.throws(
    () => signSolanaTransaction({ transaction: Uint8Array.from([0x00, ...MESSAGE]), privateKey: PRIVATE_KEY }),
    /no signature slot/,
  )
  // header promises one signature but the buffer has no message after it
  assert.throws(
    () => signSolanaTransaction({ transaction: Uint8Array.from([0x01, ...new Uint8Array(64)]), privateKey: PRIVATE_KEY }),
    /no message/,
  )
})

test('base64 and hex round-trip, because the relay carries text', () => {
  const bytes = Uint8Array.from([0, 1, 2, 250, 255])
  assert.deepEqual(base64ToBytes(bytesToBase64(bytes)), bytes)
  assert.deepEqual(hexToBytes('00ff10'), Uint8Array.from([0, 255, 16]))
  assert.throws(() => hexToBytes('xyz'), /not a hex string/)
})
