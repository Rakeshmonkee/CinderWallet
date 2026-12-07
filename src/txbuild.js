// txbuild.js — signing and serialising for the non-EVM coins.
// EVM transactions are built by viem in background.js; these are the chains
// that need hand-rolled wire formats: Bitcoin-family P2WPKH and Solana's
// legacy message format.

import { ed25519 } from '@noble/curves/ed25519.js'
import { base58 } from '@scure/base'
import { Address, NETWORK, Transaction, p2wpkh } from '@scure/btc-signer'
import { LITECOIN } from './keyring.js'

const SYSTEM_PROGRAM = new Uint8Array(32) // 11111111111111111111111111111111
const DUST = 546n

export const toBytes = (hex) => Uint8Array.from((hex.startsWith?.('0x') ? hex.slice(2) : hex).match(/../g)?.map((b) => parseInt(b, 16)) ?? [])
export const toHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
export const toBase64 = (bytes) => btoa(String.fromCharCode(...bytes))

/** Compact-u16 ("shortvec") length prefix, little-endian base-128. */
export function shortVec(value) {
  const out = []
  let v = value
  for (;;) {
    const byte = v & 0x7f
    v >>= 7
    if (v === 0) {
      out.push(byte)
      return Uint8Array.from(out)
    }
    out.push(byte | 0x80)
  }
}

function concat(parts) {
  const length = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(length)
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

// ------------------------------------------------------------------ solana ----

/**
 * Solana legacy message for a single System Program transfer.
 * Layout: header | accountKeys | recentBlockhash | instructions.
 */
export function buildSolMessage({ from, to, lamports, recentBlockhash }) {
  const fromKey = base58.decode(from)
  const toKey = base58.decode(to)
  if (fromKey.length !== 32 || toKey.length !== 32) throw new Error('A Solana address must decode to 32 bytes.')

  const blockhash = recentBlockhash.startsWith('0x')
    ? toBytes(recentBlockhash)
    : base58.decode(recentBlockhash)
  if (blockhash.length !== 32) throw new Error('The recent blockhash must be 32 bytes.')

  // SystemInstruction::Transfer = 2, as u32 LE, then the lamports as u64 LE.
  const data = new Uint8Array(12)
  const view = new DataView(data.buffer)
  view.setUint32(0, 2, true)
  view.setBigUint64(4, BigInt(lamports), true)

  return concat([
    Uint8Array.from([1, 0, 1]), // 1 required signature, 0 readonly signed, 1 readonly unsigned
    shortVec(3),
    fromKey,
    toKey,
    SYSTEM_PROGRAM,
    blockhash,
    shortVec(1),
    Uint8Array.from([2]), // programIdIndex -> SYSTEM_PROGRAM
    shortVec(2),
    Uint8Array.from([0, 1]), // accounts: from, to
    shortVec(data.length),
    data,
  ])
}

/** Sign a legacy transfer. Returns the wire transaction (base64) and its id. */
export function buildSolTransfer({ from, to, lamports, recentBlockhash, privateKeyHex }) {
  const message = buildSolMessage({ from, to, lamports, recentBlockhash })
  const signature = ed25519.sign(message, toBytes(privateKeyHex))
  if (!ed25519.verify(signature, message, ed25519.getPublicKey(toBytes(privateKeyHex)))) {
    throw new Error('Solana signature did not verify against the derived public key.')
  }
  const raw = concat([shortVec(1), signature, message])
  // A Solana transaction id is the plain base58 of the first signature.
  return { raw: toBase64(raw), txid: base58.encode(signature), message }
}

// --------------------------------------------------------- bitcoin family ----

const networkFor = (coinId) => (coinId === 'LTC' ? LITECOIN : NETWORK)

/** Virtual size of a P2WPKH tx: 11 + 68 per input + 31 per output, rounded up. */
export function estimateVsize(inputs, outputs) {
  return 11 + 68 * inputs + 31 * outputs
}

/**
 * Pick UTXOs until amount + fee is covered. Simple largest-first selection:
 * good enough, and it never silently overpays when a smaller set would do.
 * @returns {{ chosen: Array, fee: bigint, change: bigint, vsize: number }}
 */
export function selectUtxos({ utxos, amountSat, feeRateSatVb }) {
  const sorted = [...utxos].sort((a, b) => (BigInt(b.value) > BigInt(a.value) ? 1 : BigInt(b.value) < BigInt(a.value) ? -1 : 0))
  const chosen = []
  let total = 0n

  for (const utxo of sorted) {
    chosen.push(utxo)
    total += BigInt(utxo.value)
    // Assume a change output while the remainder could still be one.
    const vsize = estimateVsize(chosen.length, 2)
    const fee = BigInt(Math.ceil(vsize * feeRateSatVb))
    if (total >= amountSat + fee) {
      const change = total - amountSat - fee
      if (change > DUST) return { chosen, fee, change, vsize }
      // The remainder cannot pay for its own output: drop change, pay it as fee.
      const noChangeVsize = estimateVsize(chosen.length, 1)
      const noChangeFee = BigInt(Math.ceil(noChangeVsize * feeRateSatVb))
      if (total >= amountSat + noChangeFee) {
        return { chosen, fee: total - amountSat, change: 0n, vsize: noChangeVsize }
      }
    }
  }
  throw new Error('Not enough confirmed coins to cover the amount and the network fee.')
}

/**
 * Build, sign and finalise a P2WPKH transfer (BIP84 native segwit).
 * @returns {{ raw: string (hex), txid: string, fee: bigint }}
 */
export function buildBtcTransfer({ coinId, privateKeyHex, publicKeyHex, utxos, toAddress, amountSat, feeRateSatVb, changeAddress }) {
  const network = networkFor(coinId)
  const payment = p2wpkh(toBytes(publicKeyHex), network)
  const { chosen, fee, change } = selectUtxos({ utxos, amountSat, feeRateSatVb })

  const tx = new Transaction()
  for (const utxo of chosen) {
    tx.addInput({
      txid: toBytes(utxo.txid),
      index: utxo.vout,
      witnessUtxo: { script: payment.script, amount: BigInt(utxo.value) },
    })
  }
  tx.addOutputAddress(toAddress, BigInt(amountSat), network)
  if (change > 0n) tx.addOutputAddress(changeAddress, change, network)

  tx.sign(toBytes(privateKeyHex))
  tx.finalize()

  const raw = tx.extract()
  return { raw: toHex(raw), txid: tx.id, fee }
}

/** Address format check, per coin family. Never throws. */
export function addressValid(coinId, address) {
  const text = String(address ?? '').trim()
  if (!text) return false

  if (coinId === 'SOL') {
    try {
      return base58.decode(text).length === 32
    } catch {
      return false
    }
  }

  if (coinId === 'BTC' || coinId === 'LTC') {
    try {
      // Decoding validates the bech32 checksum and tells us the script type.
      return Address(networkFor(coinId)).decode(text)?.type === 'wpkh'
    } catch {
      return false
    }
  }

  return false
}
