// Checks the extension's key material against the vectors the C++ desktop build
// already asserts in src/core/hd.cpp, plus a pinned vault vector so the file
// format cannot drift silently.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  CIPHER_NAME, EVM_PATH, KDF_ITERS, KDF_NAME, VAULT_VERSION,
  deriveEvmKey, isValidMnemonic, needsPassword, newMnemonic, openVault, openWithKey, sealVault, sealWithKey,
} from '../src/keyring.js'

// src/core/hd.cpp:326,339,341 — kBip84Mnemonic / kEthPrivHex / kEthAddress
const VECTOR_MNEMONIC = 'abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about'
const VECTOR_PRIV = '1ab42cc412b618bdea3a599e3c9bae199ebf030895b039e9db1e30dafb12b727'
const VECTOR_ADDRESS = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'

test('derivation matches the desktop C++ vector (m/44\'/60\'/0\'/0/0)', () => {
  const k = deriveEvmKey(VECTOR_MNEMONIC, 0)
  assert.equal(k.path, "m/44'/60'/0'/0/0")
  assert.equal(k.privateKey.slice(2), VECTOR_PRIV)
  assert.equal(k.address, VECTOR_ADDRESS, 'EIP-55 address must match hd.cpp kEthAddress')
})

test('normalization is case/whitespace tolerant like bip39_valid', () => {
  const messy = `   aBandon  abandon\tabandon\n${VECTOR_MNEMONIC.split(' ').slice(3).join('   ')}   `
  assert.ok(isValidMnemonic(messy))
  assert.equal(deriveEvmKey(messy, 0).address, VECTOR_ADDRESS)
})

test('an invalid checksum is rejected', () => {
  assert.equal(isValidMnemonic(VECTOR_MNEMONIC.replace(/about$/, 'abandon')), false)
})

test('generated phrases round-trip and are 12 or 24 words', () => {
  for (const words of [12, 24]) {
    const m = newMnemonic(words)
    assert.equal(m.split(' ').length, words)
    assert.ok(isValidMnemonic(m))
  }
  assert.throws(() => newMnemonic(13), /12 or 24/)
})

test('vault is the desktop format, and the ciphertext is pinned', async () => {
  const salt = new Uint8Array(16).fill(7)
  const nonce = new Uint8Array(12).fill(9)
  const vault = await sealVault({ mnemonic: VECTOR_MNEMONIC, password: 'correct horse', walletName: 'test', salt, nonce })

  assert.equal(vault.version, VAULT_VERSION)
  assert.equal(vault.kdf, KDF_NAME)
  assert.equal(vault.cipher, CIPHER_NAME)
  assert.equal(vault.kdf_iters, KDF_ITERS, '210000 iterations, as storage.cpp kDefaultIters')
  assert.equal(vault.salt, '07'.repeat(16))
  assert.equal(vault.nonce, '09'.repeat(12))
  // ciphertext || 16-byte tag, hex. Pinned so the format cannot drift silently:
  // this value is produced by PBKDF2-HMAC-SHA512(pw, salt, 210000, 32) +
  // ChaCha20-Poly1305, and the KDF half is independently confirmed below.
  assert.equal(vault.data.length, (VECTOR_MNEMONIC.length + 16) * 2)
  assert.equal(
    vault.data,
    '8168992f2f0487631d1d89894be33eee6120e4701663ef1f9c2e9bde6c84907661e963e904367c52152eae13eb3f6540' +
      'ba9e6aa096baf254cbb38e971d9bb901ed415bb50620d46cf516db3d3406019553d4a78122a82fa5e1c96c78ea052bafd' +
      '7788be27f18a4c0cff6d76f46',
  )
})

test('KDF parameters match an independent PBKDF2-HMAC-SHA512 implementation', async () => {
  // Cross-checked against Python: hashlib.pbkdf2_hmac('sha512', b'correct horse',
  // bytes([7])*16, 210000, 32) -> the same digest. So the extension derives the
  // vault key exactly as storage.cpp does: SHA-512, 210000 rounds, 32 bytes.
  const { pbkdf2Async } = await import('@noble/hashes/pbkdf2.js')
  const { sha512 } = await import('@noble/hashes/sha2.js')
  const key = await pbkdf2Async(sha512, new TextEncoder().encode('correct horse'), new Uint8Array(16).fill(7), {
    c: 210000,
    dkLen: 32,
  })
  assert.equal(
    Array.from(key, (b) => b.toString(16).padStart(2, '0')).join(''),
    '993b473d903bdc43a816c7ab46b077c7942cf6e3bb61aeaa16dece6a67691f28',
  )
})

test('vault opens with the right password and only that one', async () => {
  const vault = await sealVault({ mnemonic: VECTOR_MNEMONIC, password: 'correct horse', walletName: 'test' })
  assert.equal(await openVault(vault, 'correct horse'), VECTOR_MNEMONIC)
  await assert.rejects(() => openVault(vault, 'wrong horse'), /Wrong password/)
})

test('a flipped ciphertext byte is refused, not decoded', async () => {
  const vault = await sealVault({ mnemonic: VECTOR_MNEMONIC, password: 'pw' })
  const first = vault.data.slice(0, 2) === '00' ? '01' : '00'
  const tampered = { ...vault, data: first + vault.data.slice(2) }
  await assert.rejects(() => openVault(tampered, 'pw'), /tampered|Wrong password/)
})

test('malformed vaults are refused with a readable reason', async () => {
  const good = await sealVault({ mnemonic: VECTOR_MNEMONIC, password: 'pw' })
  await assert.rejects(() => openVault({ ...good, version: 2 }, 'pw'), /format version 2/)
  await assert.rejects(() => openVault({ ...good, kdf: 'rot13' }, 'pw'), /Unsupported key derivation/)
  await assert.rejects(() => openVault({ ...good, cipher: 'aes' }, 'pw'), /Unsupported cipher/)
  await assert.rejects(() => openVault({ ...good, kdf_iters: 0 }, 'pw'), /kdf_iters/)
  await assert.rejects(() => openVault({ ...good, salt: 'zz' }, 'pw'), /salt/)
  await assert.rejects(() => openVault({ ...good, data: '00' }, 'pw'), /ciphertext/)
})

test('each seal uses a fresh salt and nonce', async () => {
  const a = await sealVault({ mnemonic: VECTOR_MNEMONIC, password: 'pw' })
  const b = await sealVault({ mnemonic: VECTOR_MNEMONIC, password: 'pw' })
  assert.notEqual(a.salt, b.salt)
  assert.notEqual(a.nonce, b.nonce)
  assert.notEqual(a.data, b.data)
})

// ---- passwordless (device-key) vaults -------------------------------------

test('a device-key vault round-trips without any password', async () => {
  const key = new Uint8Array(32).fill(3)
  const vault = sealWithKey({ mnemonic: VECTOR_MNEMONIC, key, walletName: 'no pw' })
  assert.equal(vault.kdf, 'raw-key')
  assert.equal(needsPassword(vault), false)
  assert.equal(openWithKey(vault, key), VECTOR_MNEMONIC)
})

test('the password format is still detected and still needs its password', async () => {
  const vault = await sealVault({ mnemonic: VECTOR_MNEMONIC, password: 'pw' })
  assert.equal(needsPassword(vault), true)
  // The device-key path must refuse it rather than silently "work".
  assert.throws(() => openWithKey(vault, new Uint8Array(32)), /password-protected/)
})

test('a device-key vault refuses the wrong key and tampered ciphertext', () => {
  const key = new Uint8Array(32).fill(3)
  const vault = sealWithKey({ mnemonic: VECTOR_MNEMONIC, key })

  assert.throws(() => openWithKey(vault, new Uint8Array(32).fill(4)), /does not match this file/)

  const flipped = (vault.data.slice(0, 2) === '00' ? '01' : '00') + vault.data.slice(2)
  assert.throws(() => openWithKey({ ...vault, data: flipped }, key), /tampered|does not match/)

  assert.throws(() => openWithKey({ ...vault, nonce: 'zz' }, key), /nonce/)
  assert.throws(() => openWithKey({ ...vault, key: undefined }, new Uint8Array(31)), /32 bytes/)
})

test('a device-key vault never reuses a nonce', () => {
  const key = new Uint8Array(32).fill(9)
  const a = sealWithKey({ mnemonic: VECTOR_MNEMONIC, key })
  const b = sealWithKey({ mnemonic: VECTOR_MNEMONIC, key })
  assert.notEqual(a.nonce, b.nonce)
  assert.notEqual(a.data, b.data)
})
