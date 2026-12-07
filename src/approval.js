// approval.js — the sheet a person actually reads before anything is signed.
// Everything here comes from the service worker; the only page-supplied value
// is the request id, and no string is ever rendered as HTML.

const app = document.getElementById('app')

// Firefox exposes promise-based APIs on the browser global; Chrome exposes the
// same shape on chrome. One alias keeps every call site below honest in both.
const api = globalThis.browser ?? globalThis.chrome
const chipOrigin = document.getElementById('chip-origin')
const id = new URLSearchParams(location.search).get('id')

function h(tag, attrs = {}, ...kids) {
  const node = document.createElement(tag)
  for (const [key, value] of Object.entries(attrs)) {
    if (value === null || value === undefined || value === false) continue
    if (key === 'class') node.className = value
    else if (key === 'text') node.textContent = value
    else if (key.startsWith('on') && typeof value === 'function') node.addEventListener(key.slice(2).toLowerCase(), value)
    else node.setAttribute(key, value)
  }
  for (const kid of kids.flat(4)) {
    if (kid === null || kid === undefined || kid === false) continue
    node.append(kid instanceof Node ? kid : document.createTextNode(String(kid)))
  }
  return node
}

const short = (a) => (a ? `${a.slice(0, 8)}…${a.slice(-6)}` : '—')
const kv = (k, v) => h('div', { class: 'kv' }, h('span', { class: 'k', text: k }), h('span', { class: 'v mono', text: v }))

function decide(approved) {
  api.runtime.sendMessage({ kind: 'approval-result', id, approved, data: { approved } }, () => window.close())
}

function actions(approveLabel) {
  return h('div', { class: 'row', style: 'margin-top:12px' },
    h('button', { text: 'Reject', onclick: () => decide(false) }),
    h('button', { class: 'primary', text: approveLabel, onclick: () => decide(true) }),
  )
}

function site() {
  return h('section', {},
    h('h2', { text: 'Requested by' }),
    h('div', { class: 'mono', text: (origin ?? '').replace(/^https?:\/\//, '') }),
    h('p', { class: 'muted small', style: 'margin-top:6px', text: 'Only approve this if you opened that site and expect this request.' }),
  )
}

let origin = ''

function renderConnect(p) {
  app.replaceChildren(
    site(),
    h('section', {},
      h('h2', { text: 'Connect to this site' }),
      h('p', { class: 'muted small', text: 'The site will see your address, balance and activity. It cannot move funds without a separate approval you see in full.' }),
      kv('Account', p.address),
      kv('Network', p.chain?.name ?? (p.solana ? 'Solana' : 'Unknown')),
    ),
    actions('Connect'),
  )
}

function renderMessage(p) {
  const d = p.display ?? {}
  app.replaceChildren(
    site(),
    h('section', {},
      h('h2', { text: 'Sign this message' }),
      h('p', { class: 'muted small', text: 'Signing a message does not move funds or cost gas. It proves you control this account — and can log you in to the site.' }),
      d.text !== null && d.text !== undefined
        ? h('pre', { text: d.text })
        : h('div', { class: 'warn', text: 'This message is not readable text. It may be a hash or encoded data, which a person cannot judge. Reject it unless you know exactly why.' }),
      d.text === null && d.hex ? h('details', {}, h('summary', { text: 'Raw bytes' }), h('pre', { text: d.hex })) : null,
      kv('Account', p.address),
      kv('Size', `${d.byteLength ?? 0} bytes`),
    ),
    actions('Sign'),
  )
}

function renderTypedData(p) {
  const typed = p.typed ?? {}
  const domainName = typed.domain?.name
  const message = typed.message ?? {}
  app.replaceChildren(
    site(),
    h('section', {},
      h('h2', { text: 'Sign typed data' }),
      h('div', { class: 'warn danger', text: 'Typed-data signatures are used by permits, which can authorise token transfers without another prompt. Read the fields before approving.' }),
      kv('Domain', domainName ?? '(unnamed)'),
      typed.domain?.chainId ? kv('Chain id', String(typed.domain.chainId)) : null,
      typed.domain?.verifyingContract ? kv('Contract', typed.domain.verifyingContract) : null,
      kv('Type', typed.primaryType ?? '—'),
    ),
    h('section', {},
      h('h2', { text: 'Message' }),
      h('pre', { text: JSON.stringify(message, null, 2) }),
    ),
    actions('Sign'),
  )
}

function renderTransaction(p) {
  const s = p.summary ?? {}
  const fee = p.estimatedFeeFormatted
  const what =
    s.kind === 'transfer' ? 'Send native currency'
    : s.kind === 'token-transfer' ? 'Send a token'
    : s.kind === 'token-approve' ? (s.decoded?.unlimited ? 'Unlimited token approval' : 'Token approval')
    : s.kind === 'token-transferFrom' ? 'Move tokens on someone\'s behalf'
    : s.kind === 'deploy' ? 'Deploy a contract'
    : s.kind === 'unrecognised' ? 'Unrecognised contract call'
    : 'Contract call'

  const parts = [
    site(),
    h('section', {},
      h('h2', { text: 'What this does' }),
      h('p', { text: what }),
      kv('Network', s.chain?.name ?? '—'),
      kv('From', short(p.address)),
      kv('To', s.to ? short(s.to) : '(new contract)'),
      s.kind === 'transfer' || s.kind === 'deploy' ? kv('Amount', `${s.valueFormatted} ${s.chain?.currency ?? ''}`) : null,
      s.decoded?.to ? kv('Recipient', short(s.decoded.to)) : null,
      s.decoded?.spender ? kv('Spender', short(s.decoded.spender)) : null,
      s.decoded?.amountRaw ? kv('Raw amount', s.decoded.amountRaw) : null,
      kv('Network fee (max)', `${fee} ${s.chain?.currency ?? ''}`),
      kv('Nonce', String(p.nonce ?? '—')),
    ),
  ]

  if (s.warning) parts.push(h('div', { class: `warn${s.decoded?.unlimited ? ' danger' : ''}`, text: s.warning }))

  if (s.dataLength > 0) {
    parts.push(
      h('details', {},
        h('summary', { text: `Calldata · ${s.dataLength} bytes · ${s.selector ?? ''}` }),
        h('pre', { text: s.rawData ?? '(not retained)' }),
      ),
    )
  }

  parts.push(actions('Approve and sign'))
  app.replaceChildren(...parts)
}

function renderCoinSend(p) {
  app.replaceChildren(
    h('section', {},
      h('h2', { text: `Send ${p.symbol}` }),
      kv('Network', p.network),
      kv('From', short(p.from)),
      kv('To', p.to ?? '—'),
      kv('Amount', `${p.amountFormatted} ${p.symbol}`),
      kv('Network fee', `${p.feeFormatted} ${p.symbol}`),
      p.note ? h('p', { class: 'muted small', style: 'margin-top:8px', text: p.note }) : null,
    ),
    h('div', { class: 'warn danger', text: 'This is a real mainnet transaction. It cannot be reversed, so check the recipient address character by character.' }),
    actions(`Sign and send ${p.symbol}`),
  )
}

function renderSolanaSign(p) {
  const what = p.message
    ? 'sign a message with your Solana key'
    : p.sending
      ? 'sign and send a Solana transaction'
      : 'sign a Solana transaction'
  return h('section', {},
    h('h2', { text: p.message ? 'Sign message' : 'Approve transaction' }),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: 'Network' }), h('span', { class: 'v', text: 'Solana' })),
    h('div', { class: 'kv' }, h('span', { class: 'k', text: 'Account' }), h('span', { class: 'v mono', text: p.address ?? '' })),
    h('p', { class: 'muted small', style: 'margin-top:10px', text: `${(p.origin ?? 'This site').replace(/^https?:\/\//, '')} wants to ${what} (${p.bytes} bytes).` }),
    h('p', { class: 'muted small', style: 'margin-top:6px', text: 'Cinder cannot show what a Solana transaction does before signing it. Only approve this if you started the swap yourself.' }),
    actions(p.sending ? 'Sign and send' : 'Sign'),
  )
}
function render(p) {
  origin = p.origin ?? ''
  chipOrigin.textContent = origin.replace(/^https?:\/\//, '') || 'this site'
  if (p.type === 'connect') return renderConnect(p)
  if (p.type === 'coin-send') return renderCoinSend(p)
  if (p.type === 'sign-message') return renderMessage(p)
  if (p.type === 'sign-typed-data') return renderTypedData(p)
  if (p.type === 'send-transaction') return renderTransaction(p)
  if (p.type === 'solana-sign') return renderSolanaSign(p)
  app.replaceChildren(h('section', {}, h('p', { class: 'error', text: `Unknown request type "${p.type}".` }), actions('Approve')))
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') decide(false)
})

// The promise form: the browser namespace ignores a callback argument.
api.runtime
  .sendMessage({ kind: 'approval-get', id })
  .then((res) => {
    if (!res?.result) throw new Error('gone')
    render(res.result)
  })
  .catch(() => {
    app.replaceChildren(
      h('section', {},
        h('p', { class: 'error', text: 'This request is no longer pending. It may have timed out or already been answered.' }),
        h('button', { text: 'Close', onclick: () => window.close() }),
      ),
    )
  })
