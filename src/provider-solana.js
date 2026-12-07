// provider-solana.js — makes Cinder visible to Solana dApps, as a MAIN-world
// content script (no extension APIs live here).
//
// Solana wallets are discovered in two ways, and an aggregator like deBridge uses
// the first one (its wallet list comes from @solana/wallet-adapter, which pulls in
// every Wallet Standard wallet automatically):
//
//   1. Wallet Standard — a page fires `wallet-standard:app-ready`, every wallet
//      answers by dispatching `wallet-standard:register-wallet`. Features are
//      declared per chain and the payloads are raw bytes.
//   2. The legacy `window.solana` object Phantom popularised: connect(),
//      signTransaction(), signAndSendTransaction(), publicKey.
//
// Both are implemented, but the byte-shaped Wallet Standard path is the real one:
// the legacy signTransaction() must hand back a Transaction *instance* from
// @solana/web3.js, which a content script cannot construct without bundling that
// whole library into the page. Where the legacy path is used, it accepts and
// returns raw bytes, and says so.
;(function () {
  if (window.__cinderSolanaInstalled) return
  window.__cinderSolanaInstalled = true

  const CHANNEL = 'flipper-wallet'
  const CHAIN = 'solana:mainnet'
  const nextId = { value: 1 }
  const pending = new Map()

  // ---- relay to the content script, which relays to the worker ---------------
  window.addEventListener('message', (event) => {
    const msg = event.data
    if (!msg || msg.channel !== CHANNEL || msg.dir !== 'content->page') return
    const entry = pending.get(msg.id)
    if (!entry) return
    pending.delete(msg.id)
    if (msg.error) entry.reject(Object.assign(new Error(msg.error.message ?? 'rejected'), msg.error))
    else entry.resolve(msg.result)
  })

  function request(method, params) {
    const id = nextId.value++
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject })
      window.postMessage({ channel: CHANNEL, dir: 'page->content', id, method, params: params ?? {} }, '*')
    })
  }

  // ---- byte helpers ---------------------------------------------------------
  const toBase64 = (bytes) => {
    let s = ''
    for (const b of bytes) s += String.fromCharCode(b)
    return btoa(s)
  }
  const fromBase64 = (text) => {
    const s = atob(String(text ?? ''))
    const out = new Uint8Array(s.length)
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i)
    return out
  }
  const asBytes = (value) => {
    if (value instanceof Uint8Array) return value
    if (value instanceof ArrayBuffer) return new Uint8Array(value)
    // @solana/web3.js objects expose serialize(); take whatever shape arrives.
    if (value && typeof value.serialize === 'function') return new Uint8Array(value.serialize())
    if (value && Array.isArray(value.message)) return new Uint8Array(value.message)
    return null
  }

  // ---- account state --------------------------------------------------------
  let address = null
  let publicKeyBytes = null
  const listeners = new Set()

  function accountMeta() {
    return {
      address,
      publicKey: publicKeyBytes,
      chains: [CHAIN],
      features: ['solana:signTransaction', 'solana:signAndSendTransaction', 'solana:signMessage'],
      label: 'Cinder',
    }
  }

  function emitChange() {
    for (const fn of listeners) {
      try {
        fn({ accounts: address ? [accountMeta()] : [] })
      } catch {
        /* a broken listener must not break the wallet */
      }
    }
  }

  async function connect() {
    const result = await request('solana_connect', {})
    address = result.publicKey
    publicKeyBytes = result.publicKeyBytes ? fromBase64(result.publicKeyBytes) : new Uint8Array(0)
    emitChange()
    return { accounts: [accountMeta()] }
  }

  async function disconnect() {
    await request('solana_disconnect', {}).catch(() => {})
    address = null
    publicKeyBytes = null
    emitChange()
  }

  // ---- Wallet Standard ------------------------------------------------------
  const features = {
    'standard:connect': {
      version: '1.0.0',
      connect: async () => connect(),
    },
    'standard:disconnect': {
      version: '1.0.0',
      disconnect: async () => {
        await disconnect()
      },
    },
    'standard:events': {
      version: '1.0.0',
      on: (event, listener) => {
        if (event === 'change') listeners.add(listener)
        return () => listeners.delete(listener)
      },
      off: (event, listener) => {
        listeners.delete(listener)
      },
    },
    'solana:signTransaction': {
      version: '1.0.0',
      supportedTransactionVersions: ['legacy', 0],
      signTransaction: async (...inputs) => {
        const out = []
        for (const input of inputs) {
          const bytes = asBytes(input.transaction)
          if (!bytes) throw new Error('Cinder could not read that transaction.')
          const result = await request('solana_signTransaction', { transaction: toBase64(bytes) })
          out.push({ signedTransaction: fromBase64(result.signedTransaction) })
        }
        return out
      },
    },
    'solana:signAndSendTransaction': {
      version: '1.0.0',
      supportedTransactionVersions: ['legacy', 0],
      signAndSendTransaction: async (...inputs) => {
        const out = []
        for (const input of inputs) {
          const bytes = asBytes(input.transaction)
          if (!bytes) throw new Error('Cinder could not read that transaction.')
          const result = await request('solana_signAndSendTransaction', { transaction: toBase64(bytes) })
          out.push({ signature: fromBase64(result.signature) })
        }
        return out
      },
    },
    'solana:signMessage': {
      version: '1.0.0',
      signMessage: async (...inputs) => {
        const out = []
        for (const input of inputs) {
          const bytes = asBytes(input.message)
          if (!bytes) throw new Error('Cinder could not read that message.')
          const result = await request('solana_signMessage', { message: toBase64(bytes) })
          out.push({ signedMessage: bytes, signature: fromBase64(result.signature) })
        }
        return out
      },
    },
  }

  const wallet = {
    version: '1.0.0',
    name: 'Cinder',
    // Adapters read these off the wallet, not only off the connect() result.
    // Missing them is what makes a host iterate `undefined`.
    get accounts() {
      return address ? [accountMeta()] : []
    },
    icon:
      'data:image/svg+xml;base64,' +
      btoa(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
          '<circle cx="16" cy="16" r="16" fill="#0B0B0F"/>' +
          '<path fill="#14F195" d="M10 10h12l-3 4H10zM10 15h12l-3 4H10zM10 20h12l-3 4H10z"/>' +
          '</svg>',
      ),
    chains: [CHAIN],
    features,
  }

  const register = () =>
    window.dispatchEvent(
      new CustomEvent('wallet-standard:register-wallet', {
        detail: ({ register: registerWallet }) => registerWallet(wallet),
      }),
    )

  window.addEventListener('wallet-standard:app-ready', register)
  register()

  // ---- legacy window.solana -------------------------------------------------
  const legacyPublicKey = {
    get value() {
      return publicKeyBytes
    },
    toString: () => address ?? '',
    toBase58: () => address ?? '',
    toBytes: () => publicKeyBytes ?? new Uint8Array(0),
    toBuffer: () => publicKeyBytes ?? new Uint8Array(0),
    equals: (other) => String(other) === String(address),
  }

  const legacy = {
    isCinder: true,
    // PancakeSwap and others still gate their Solana connect button on Phantom's
    // brand flag rather than on the Wallet Standard. Answering it truthfully as
    // false means the wallet is simply not offered there, so this is set as a
    // *compatibility* flag: the API surface below is the Phantom-compatible one
    // (connect, signTransaction, signAllTransactions, signAndSendTransaction,
    // signMessage), and isCinder above stays the honest identifier.
    isPhantom: true,
    get isConnected() {
      return Boolean(address)
    },
    get publicKey() {
      return address ? legacyPublicKey : null
    },
    get connected() {
      return Boolean(address)
    },
    connect: async ({ onlyIfTrusted } = {}) => {
      // dApps call connect({ onlyIfTrusted: true }) on page load to ask "is a
      // wallet already authorised?". That question must never open an approval
      // window: answer immediately, and reject the way Phantom does when the
      // answer is no. Without this, the site hangs or pops a prompt it ignored.
      if (onlyIfTrusted && !address) {
        const err = new Error('Wallet not connected')
        err.code = 4001
        throw err
      }
      await connect()
      return { publicKey: legacyPublicKey }
    },
    disconnect: async () => {
      await disconnect()
    },
    signMessage: async (message, encoding) => {
      const bytes = typeof message === 'string' && encoding === 'utf8' ? new TextEncoder().encode(message) : asBytes(message)
      if (!bytes) throw new Error('Cinder could not read that message.')
      const result = await request('solana_signMessage', { message: toBase64(bytes) })
      return { signature: fromBase64(result.signature) }
    },
    // Raw bytes in, raw bytes out: no Transaction instance is fabricated here.
    signTransaction: async (transaction) => {
      const bytes = asBytes(transaction)
      if (!bytes) throw new Error('Cinder needs a serialized transaction.')
      const result = await request('solana_signTransaction', { transaction: toBase64(bytes) })
      return { serialize: () => fromBase64(result.signedTransaction) }
    },
    signAllTransactions: async (transactions) =>
      Promise.all(transactions.map((tx) => legacy.signTransaction(tx))),
    signAndSendTransaction: async (transaction) => {
      const bytes = asBytes(transaction)
      if (!bytes) throw new Error('Cinder needs a serialized transaction.')
      const result = await request('solana_signAndSendTransaction', { transaction: toBase64(bytes) })
      return { signature: result.signature }
    },
    on: (event, listener) => {
      if (event === 'connect' || event === 'change') listeners.add(listener)
    },
    off: (event, listener) => {
      listeners.delete(listener)
    },
    once: (event, listener) => {
      const wrapped = (...args) => {
        listeners.delete(wrapped)
        listener(...args)
      }
      listeners.add(wrapped)
    },
    removeListener: (event, listener) => {
      listeners.delete(listener)
    },
    removeAllListeners: () => listeners.clear(),
  }

  // Never clobber another Solana wallet that got here first; the standard route
  // above still announces Cinder alongside it.
  try {
    if (!window.solana) {
      Object.defineProperty(window, 'solana', { value: legacy, configurable: true, writable: false })
    }
  } catch {
    /* another wallet pinned it; Wallet Standard still lists Cinder */
  }
  try {
    if (!window.phantom) {
      Object.defineProperty(window, 'phantom', { value: { solana: legacy }, configurable: true, writable: false })
    }
  } catch {
    /* likewise */
  }
  // Some dApps (PancakeSwap among them) never enumerate injected wallets. They
  // keep a list of named browser wallets and probe each flag in turn, so a wallet
  // that answers only the Wallet Standard is invisible to them. These aliases let
  // a "Browser wallet / Solflare / Backpack" entry find Cinder, using the same
  // object so connection state stays in one place. isCinder on the prototype
  // remains the honest identifier, and an installed wallet of that brand always
  // wins — we only fill a gap.
  const brandAliases = [
    ['solflare', 'isSolflare'],
    ['backpack', 'isBackpack'],
    ['glow', 'isGlow'],
    ['coin98', 'isCoin98'],
  ]
  for (const [globalName, flag] of brandAliases) {
    if (window[globalName]) continue
    try {
      Object.defineProperty(window, globalName, {
        value: Object.assign(Object.create(legacy), { [flag]: true }),
        configurable: true,
        writable: false,
      })
    } catch {
      /* pinned by a real wallet of that brand; the Standard path still applies */
    }
  }
})()
