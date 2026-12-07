// decode.js — turn a dApp's request into facts a person can judge.
// Pure functions, no chrome.* and no key material, so they can be tested
// directly. This is the part of a wallet that decides whether "approve" means
// "let this contract move one token once" or "let it take everything, forever".

import { decodeFunctionData, erc20Abi, formatEther } from 'viem'

export const UNLIMITED = (1n << 256n) - 1n

/**
 * @param {{ to?: string, value?: string, data?: string, input?: string }} tx
 * @param {{ name?: string, currency?: string, id?: number }} chain
 */
export function describeTransaction(tx, chain) {
  const value = tx.value ? BigInt(tx.value) : 0n
  const data = tx.data ?? tx.input ?? '0x'
  const summary = {
    kind: 'call',
    chain,
    to: tx.to ?? null,
    valueWei: value.toString(),
    valueFormatted: formatEther(value),
    dataLength: Math.max(0, (data.length - 2) / 2),
    selector: data.length >= 10 ? data.slice(0, 10) : null,
    rawData: data,
    decoded: null,
    warning: null,
  }

  if (!summary.to) {
    summary.kind = 'deploy'
    summary.warning = 'This transaction deploys a new contract. Contracts can spend anything you send them, and the source is not shown here.'
    return summary
  }
  if (summary.dataLength === 0) {
    summary.kind = 'transfer'
    return summary
  }

  try {
    const { functionName, args } = decodeFunctionData({ abi: erc20Abi, data })

    if (functionName === 'transfer' && args?.length === 2) {
      summary.kind = 'token-transfer'
      summary.decoded = { functionName, to: args[0], amountRaw: args[1].toString() }
      return summary
    }

    if (functionName === 'approve' && args?.length === 2) {
      const amount = args[1]
      const unlimited = amount === UNLIMITED
      summary.kind = 'token-approve'
      summary.decoded = { functionName, spender: args[0], amountRaw: amount.toString(), unlimited }
      if (unlimited) {
        summary.warning =
          'This grants unlimited spending permission to that address. It can move that token out of your wallet at any time, without asking again. Grant a specific amount instead unless you trust this contract.'
      }
      return summary
    }

    if (functionName === 'transferFrom' && args?.length === 3) {
      summary.kind = 'token-transferFrom'
      summary.decoded = { functionName, from: args[0], to: args[1], amountRaw: args[2].toString() }
      return summary
    }

    summary.kind = 'token-other'
    summary.decoded = { functionName, args: (args ?? []).map((a) => String(a)) }
    return summary
  } catch {
    summary.kind = 'unrecognised'
    summary.warning =
      'Cinder does not recognise this contract call. A person cannot check what it does from this screen. Approve only if you trust the site and know the contract.'
    return summary
  }
}

/** personal_sign takes a message as text or as hex bytes; show whichever is readable. */
export function decodeMessageForDisplay(message) {
  const text = String(message ?? '')
  if (/^0x([0-9a-fA-F]{2})*$/.test(text)) {
    const bytes = new Uint8Array((text.length - 2) / 2)
    for (let i = 0; i < bytes.length; i++) bytes[i] = Number.parseInt(text.slice(2 + i * 2, 4 + i * 2), 16)
    let utf8 = null
    try {
      utf8 = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    } catch {
      utf8 = null
    }
    const printable = utf8 !== null && /^[\t\n\r\x20-\x7e\u00a0-\uffff]*$/.test(utf8)
    return { hex: text, text: printable ? utf8 : null, byteLength: bytes.length }
  }
  return { hex: null, text, byteLength: new TextEncoder().encode(text).length }
}
