// Multi-coin derivation and the hand-rolled wire formats.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Transaction as SolTx, PublicKey, SystemProgram } from '@solana/web3.js'
import { Transaction, p2wpkh, NETWORK } from '@scure/btc-signer'
import { base58 } from '@scure/base'
import { COINS, formatAmount, parseAmount } from '../src/chains.js'
import { deriveAll, deriveBtc, deriveEvmKey, deriveLtc, deriveSol, LITECOIN } from '../src/keyring.js'
import { addressValid, buildBtcTransfer, buildSolMessage, buildSolTransfer, estimateVsize, selectUtxos } from '../src/txbuild.js'
import { ed25519 } from '@noble/curves/ed25519.js'

// src/core/hd.cpp:326,334 — kBip84Mnemonic / kBip84Addr[0]
const MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const BTC_VECTOR = 'bc1qcr8te4kr609gcawutmrza0j4xv80jy8z306fyu'
const ETH_VECTOR = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'

test('BTC index 0 matches the desktop C++ BIP84 vector', () => {
  const k = deriveBtc(MNEMONIC, 0)
  assert.equal(k.path, "m/84'/0'/0'/0/0")
  assert.equal(k.address, BTC_VECTOR)
})

test('BTC receiving indices differ and stay valid', () => {
  const a = deriveBtc(MNEMONIC, 0)
  const b = deriveBtc(MNEMONIC, 1)
  assert.notEqual(a.address, b.address)
  assert.equal(b.path, "m/84'/0'/0'/0/1")
  assert.ok(addressValid('BTC', b.address))
})

test('LTC uses BIP84 coin 2 and an ltc1 address', () => {
  const k = deriveLtc(MNEMONIC, 0)
  assert.equal(k.path, "m/84'/2'/0'/0/0")
  assert.match(k.address, /^ltc1q[a-z0-9]{38,}$/)
  assert.ok(addressValid('LTC', k.address))
  // An LTC address must not validate as BTC, and vice versa.
  assert.equal(addressValid('BTC', k.address), false)
  assert.equal(addressValid('LTC', BTC_VECTOR), false)
})

test('SOL derives at the standard SLIP-0010 path and round-trips as base58', () => {
  const k = deriveSol(MNEMONIC)
  assert.equal(k.path, "m/44'/501'/0'/0'")
  assert.equal(base58.decode(k.address).length, 32)
  assert.ok(addressValid('SOL', k.address))
  // The pubkey in the address is the pubkey the signature verifies against.
  const sig = ed25519.sign(new TextEncoder().encode('hi'), Uint8Array.from(k.privateKey.match(/../g).map((h) => parseInt(h, 16))))
  assert.ok(ed25519.verify(sig, new TextEncoder().encode('hi'), base58.decode(k.address)))
})

test('deriveAll gives every coin an address, and the EVM coins share one', () => {
  const all = deriveAll(MNEMONIC)
  assert.deepEqual(Object.keys(all), ['BTC', 'ETH', 'ETH_BASE', 'BNB', 'SOL', 'LTC'])
  assert.equal(all.ETH.address, ETH_VECTOR)
  assert.equal(all.ETH_BASE.address, all.ETH.address)
  assert.equal(all.BNB.address, all.ETH.address, 'BNB uses the same BIP44 path as ETH')
  assert.equal(all.BTC.address, BTC_VECTOR)
  assert.equal(all.SOL.address, deriveSol(MNEMONIC).address)
  for (const coin of COINS) assert.ok(all[coin.id].address, `${coin.id} has no address`)
})

test('the coin registry holds the desktop coins plus BNB', () => {
  assert.deepEqual(COINS.map((c) => c.id), ['BTC', 'ETH', 'ETH_BASE', 'BNB', 'SOL', 'LTC'])
  assert.equal(COINS.find((c) => c.id === 'BTC').decimals, 8)
  assert.equal(COINS.find((c) => c.id === 'ETH').decimals, 18)
  assert.equal(COINS.find((c) => c.id === 'SOL').decimals, 9)
  assert.equal(COINS.find((c) => c.id === 'LTC').decimals, 8)
  assert.equal(COINS.find((c) => c.id === 'BNB').decimals, 18)
  assert.equal(COINS.find((c) => c.id === 'BNB').chainId, 56)
})

test('amount formatting is exact integer maths, not floating point', () => {
  assert.equal(formatAmount('1500000000000000000', 18), '1.5')
  assert.equal(formatAmount('1', 8), '0.00000001')
  assert.equal(formatAmount('0', 9), '0')
  assert.equal(parseAmount('1.5', 18), 1500000000000000000n)
  assert.equal(parseAmount('0.00000001', 8), 1n)
  assert.throws(() => parseAmount('0', 8), /greater than zero/)
  assert.throws(() => parseAmount('1.123456789', 8), /decimal places/)
  assert.throws(() => parseAmount('abc', 8), /as a number/)
})

test('UTXO selection covers amount + fee, or refuses', () => {
  const utxos = [
    { txid: 'a'.repeat(64), vout: 0, value: '100000' },
    { txid: 'b'.repeat(64), vout: 1, value: '5000' },
  ]
  const picked = selectUtxos({ utxos, amountSat: 50000n, feeRateSatVb: 2 })
  assert.ok(picked.chosen.length >= 1)
  const sum = picked.chosen.reduce((n, u) => n + BigInt(u.value), 0n)
  assert.ok(sum >= 50000n + picked.fee)
  assert.throws(() => selectUtxos({ utxos, amountSat: 10_000_000n, feeRateSatVb: 2 }), /Not enough confirmed coins/)
})

test('vsize estimate grows with inputs and outputs', () => {
  assert.equal(estimateVsize(1, 2), 11 + 68 + 62)
  assert.ok(estimateVsize(3, 2) > estimateVsize(2, 2))
})

test('a BTC transfer builds, signs and re-parses with the same txid', () => {
  const key = deriveBtc(MNEMONIC, 0)
  const utxos = [{ txid: 'c'.repeat(64), vout: 0, value: '200000' }]
  const built = buildBtcTransfer({
    coinId: 'BTC',
    privateKeyHex: key.privateKey,
    publicKeyHex: key.publicKey,
    utxos,
    toAddress: BTC_VECTOR,
    amountSat: 50000n,
    feeRateSatVb: 2,
    changeAddress: key.address,
  })
  assert.match(built.raw, /^[0-9a-f]+$/)
  assert.equal(built.txid.length, 64)
  const reparsed = Transaction.fromRaw(Uint8Array.from(built.raw.match(/../g).map((h) => parseInt(h, 16))))
  assert.equal(reparsed.id, built.txid, 'the extracted tx must parse back to the same id')
})

test('a BTC transfer to an invalid address is refused', () => {
  const key = deriveBtc(MNEMONIC, 0)
  assert.throws(
    () =>
      buildBtcTransfer({
        coinId: 'BTC',
        privateKeyHex: key.privateKey,
        publicKeyHex: key.publicKey,
        utxos: [{ txid: 'd'.repeat(64), vout: 0, value: '200000' }],
        toAddress: 'not-an-address',
        amountSat: 1000n,
        feeRateSatVb: 2,
        changeAddress: key.address,
      }),
    /./,
  )
})

test('our Solana message is byte-identical to @solana/web3.js', () => {
  const from = deriveSol(MNEMONIC).address
  const to = '11111111111111111111111111111112'
  const blockhashB58 = base58.encode(Uint8Array.from({ length: 32 }, (_, i) => (i * 7 + 3) & 0xff))
  const lamports = 1234567n

  const mine = buildSolMessage({ from, to, lamports, recentBlockhash: blockhashB58 })

  const tx = new SolTx()
  tx.recentBlockhash = blockhashB58
  tx.feePayer = new PublicKey(from)
  tx.add(SystemProgram.transfer({ fromPubkey: new PublicKey(from), toPubkey: new PublicKey(to), lamports: Number(lamports) }))
  const theirs = tx.compileMessage().serialize()

  assert.deepEqual(Array.from(mine), Array.from(theirs))
})

test('a signed Solana transfer carries a verifiable signature and a base58 id', () => {
  const key = deriveSol(MNEMONIC)
  const to = '11111111111111111111111111111112'
  const blockhashB58 = base58.encode(Uint8Array.from({ length: 32 }, (_, i) => (i * 11 + 5) & 0xff))

  const built = buildSolTransfer({ from: key.address, to, lamports: 1000n, recentBlockhash: blockhashB58, privateKeyHex: key.privateKey })
  assert.ok(built.raw.length > 0)
  assert.equal(base58.decode(built.txid).length, 64)

  const sig = base58.decode(built.txid)
  assert.ok(ed25519.verify(sig, built.message, base58.decode(key.address)))
})
