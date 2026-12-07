// The decoding that decides what a person is told before they sign.
// Real calldata, encoded the way a dApp would encode it.
import test from 'node:test'
import assert from 'node:assert/strict'
import { encodeFunctionData, erc20Abi, parseEther } from 'viem'
import { UNLIMITED, decodeMessageForDisplay, describeTransaction } from '../src/decode.js'

const CHAIN = { id: 1, name: 'Ethereum', currency: 'ETH' }
const TOKEN = '0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48'
const SPENDER = '0x1111111254EEB25477B68fb85Ed929f73A960582'
const ALICE = '0x9858EfFD232B4033E47d90003D41EC34EcaEda94'

test('a plain native transfer is recognised as a send', () => {
  const s = describeTransaction({ to: ALICE, value: parseEther('1.5').toString(), data: '0x' }, CHAIN)
  assert.equal(s.kind, 'transfer')
  assert.equal(s.valueFormatted, '1.5')
  assert.equal(s.dataLength, 0)
  assert.equal(s.warning, null)
})

test('ERC-20 transfer shows the recipient and amount', () => {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [ALICE, 250000n] })
  const s = describeTransaction({ to: TOKEN, data }, CHAIN)
  assert.equal(s.kind, 'token-transfer')
  assert.equal(s.decoded.to, ALICE)
  assert.equal(s.decoded.amountRaw, '250000')
  assert.equal(s.warning, null)
})

test('a finite approval is not treated as unlimited', () => {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 1000n] })
  const s = describeTransaction({ to: TOKEN, data }, CHAIN)
  assert.equal(s.kind, 'token-approve')
  assert.equal(s.decoded.spender, SPENDER)
  assert.equal(s.decoded.unlimited, false)
  assert.equal(s.warning, null)
})

test('an unlimited approval is flagged, loudly', () => {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, UNLIMITED] })
  const s = describeTransaction({ to: TOKEN, data }, CHAIN)
  assert.equal(s.kind, 'token-approve')
  assert.equal(s.decoded.unlimited, true)
  assert.equal(s.decoded.amountRaw, UNLIMITED.toString())
  assert.match(s.warning, /unlimited spending permission/)
})

test('an unrecognised selector is reported as unjudgeable, not guessed at', () => {
  const s = describeTransaction({ to: TOKEN, data: '0xdeadbeef0000000000000000000000000000000000000000000000000000000000000001' }, CHAIN)
  assert.equal(s.kind, 'unrecognised')
  assert.match(s.warning, /does not recognise/)
  assert.equal(s.decoded, null)
})

test('a contract deployment is flagged', () => {
  const s = describeTransaction({ value: '0', data: '0x6080604052' }, CHAIN)
  assert.equal(s.kind, 'deploy')
  assert.match(s.warning, /deploys a new contract/)
})

test('raw calldata is carried through for the details view', () => {
  const data = encodeFunctionData({ abi: erc20Abi, functionName: 'approve', args: [SPENDER, 1n] })
  const s = describeTransaction({ to: TOKEN, data }, CHAIN)
  assert.equal(s.rawData, data)
  assert.equal(s.selector, '0x095ea7b3')
})

test('a hex message is decoded to text when it is text', () => {
  const hex = `0x${Buffer.from('Sign in to example.com', 'utf8').toString('hex')}`
  const d = decodeMessageForDisplay(hex)
  assert.equal(d.text, 'Sign in to example.com')
  assert.equal(d.byteLength, 22)
})

test('a hex message that is not text is shown as unreadable, never as mojibake', () => {
  // 0xff is never a valid UTF-8 byte, so this must not be rendered as text.
  const d = decodeMessageForDisplay('0xff80')
  assert.equal(d.byteLength, 2)
  assert.equal(d.text, null)
  assert.equal(d.hex, '0xff80')
})

test('a plain-text message passes through untouched', () => {
  const d = decodeMessageForDisplay('hello there')
  assert.equal(d.text, 'hello there')
  assert.equal(d.hex, null)
  assert.equal(d.byteLength, 11)
})
