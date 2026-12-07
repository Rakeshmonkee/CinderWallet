// provider.js — injected into the page's MAIN world as window.ethereum.
//
// This file runs with the page's own privileges, so it holds no secrets and
// makes no decisions: every request is forwarded to the service worker, which
// owns the keys and asks the person. Nothing here may trust page input.

;(function () {
  const CHANNEL = 'flipper-wallet'
  if (window.__flipperProviderInstalled) return
  window.__flipperProviderInstalled = true

  let nextId = 1
  const pending = new Map()
  const listeners = new Map()

  function emit(event, ...args) {
    const set = listeners.get(event)
    if (!set) return
    for (const fn of [...set]) {
      try {
        fn(...args)
      } catch (err) {
        console.error('[flipper] listener for', event, 'threw', err)
      }
    }
  }

  // Only structured-cloneable data can cross window.postMessage, and dApps do put
// functions, promises and AbortSignals into `params` — viem/wagmi attach an
// abort callback to some requests. Those are transport plumbing, not request
// data, so strip them instead of letting the whole call die with
// "DataCloneError: Function object could not be cloned."
function cloneableParams(value, depth = 0) {
  if (depth > 8) return undefined
  if (value === null || typeof value !== 'object') {
    return typeof value === 'function' || typeof value === 'symbol' ? undefined : value
  }
  if (Array.isArray(value)) {
    return value.map((item) => cloneableParams(item, depth + 1)).filter((item) => item !== undefined)
  }
  if (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal) return undefined
  if (typeof Promise !== 'undefined' && value instanceof Promise) return undefined
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    const clean = cloneableParams(item, depth + 1)
    if (clean !== undefined) out[key] = clean
  }
  return out
}
function request({ method, params } = {}) {
    return new Promise((resolve, reject) => {
      if (typeof method !== 'string') {
        reject(providerError(-32600, 'Invalid request: method must be a string.'))
        return
      }
      const id = nextId++
      pending.set(id, { resolve, reject, method })
      window.postMessage({ channel: CHANNEL, dir: 'page->content', id, method, params: cloneableParams(params) }, '*')
    })
  }

  function providerError(code, message, data) {
    const err = new Error(message)
    err.code = code
    if (data !== undefined) err.data = data
    return err
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return
    const msg = event.data
    if (!msg || msg.channel !== CHANNEL || msg.dir !== 'content->page') return

    if (typeof msg.id === 'number') {
      const entry = pending.get(msg.id)
      if (!entry) return
      pending.delete(msg.id)
      if (msg.error) {
        // One line per failure, naming the method: this is what makes a dApp
        // that hides the wallet's error visible in the page console.
        try {
          console.warn('[cinder]', entry.method, 'failed', { code: msg.error.code, message: msg.error.message })
        } catch {
          /* ignore */
        }
        entry.reject(providerError(msg.error.code, msg.error.message, msg.error.data))
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    if (msg.event) {
      if (msg.event === 'accountsChanged') {
        provider.selectedAddress = Array.isArray(msg.args) && msg.args.length ? msg.args[0] : null
      }
      if (msg.event === 'chainChanged' && typeof msg.args[0] === 'string') {
        provider.chainId = msg.args[0]
      }
      emit(msg.event, ...(msg.args ?? []))
    }
  })

  const provider = {
    isCinder: true,
    // Compatibility, not identity: a number of dApps (and older wagmi setups)
    // only offer a browser-wallet option when this flag is present. Coinbase and
    // Rainbow set it for the same reason.
    isMetaMask: true,
    _metamask: { isUnlocked: () => Promise.resolve(true) },

    chainId: '0x1',
    networkVersion: '1',
    selectedAddress: null,

    request,

    on(event, handler) {
      if (typeof handler !== 'function') return provider
      if (!listeners.has(event)) listeners.set(event, new Set())
      listeners.get(event).add(handler)
      return provider
    },
    addListener(event, handler) {
      return provider.on(event, handler)
    },
    removeListener(event, handler) {
      listeners.get(event)?.delete(handler)
      return provider
    },
    off(event, handler) {
      return provider.removeListener(event, handler)
    },
    once(event, handler) {
      const wrapped = (...args) => {
        provider.removeListener(event, wrapped)
        handler(...args)
      }
      return provider.on(event, wrapped)
    },

    // Legacy interface, still called by older dApps.
    enable() {
      return request({ method: 'eth_requestAccounts' })
    },
    send(methodOrPayload, paramsOrCallback) {
      if (typeof methodOrPayload === 'string') {
        if (typeof paramsOrCallback === 'function') {
          provider.sendAsync({ jsonrpc: '2.0', id: nextId++, method: methodOrPayload, params: [] }, paramsOrCallback)
          return undefined
        }
        return request({ method: methodOrPayload, params: paramsOrCallback })
      }
      if (typeof paramsOrCallback === 'function') {
        provider.sendAsync(methodOrPayload, paramsOrCallback)
        return undefined
      }
      return request({ method: methodOrPayload.method, params: methodOrPayload.params })
    },
    sendAsync(payload, callback) {
      request({ method: payload.method, params: payload.params }).then(
        (result) => callback(null, { jsonrpc: '2.0', id: payload.id, result }),
        (err) => callback(err, { jsonrpc: '2.0', id: payload.id, error: { code: err.code ?? -32603, message: err.message } }),
      )
    },
  }

  // --- Discovery first ------------------------------------------------------
  // EIP-6963 is how modern dApps list several wallets at once, and it must not
  // depend on us being able to claim `window.ethereum` too. Another installed
  // wallet (Phantom, Rainbow, Trust) may own that property non-configurably, so
  // the defineProperty below throws. When the announcement came after that
  // call, the throw killed the whole script and Cinder was never listed at all.
  const info = Object.freeze({
    uuid: '9f1c02b7-3a4d-4b6e-8f0a-1d5c7e2b6a41',
    name: 'Cinder',
    rdns: 'dev.stormdc.cinder',
    icon:
      'data:image/svg+xml;base64,' +
      btoa(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32">' +
          '<rect width="32" height="32" rx="8" fill="#0c0c0e"/>' +
          '<path d="M21.5 11.2a7 7 0 100 9.6" stroke="#3ddc97" stroke-width="3.4" fill="none" stroke-linecap="round"/></svg>',
      ),
  })
  const detail = Object.freeze({ info, provider })
  const announce = () => {
    try {
      window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail }))
    } catch {
      /* discovery must never be fatal */
    }
  }

  window.addEventListener('eip6963:requestProvider', announce)
  announce()
  // A page that attached its listener after this script never asks again, so
  // say it once more as the document settles.
  try {
    document.addEventListener('DOMContentLoaded', announce, { once: true })
  } catch {
    /* ignore */
  }
  try {
    window.addEventListener('load', announce, { once: true })
  } catch {
    /* ignore */
  }

  // --- window.ethereum, best effort -----------------------------------------
  let ownsEthereum = false
  try {
    Object.defineProperty(window, 'ethereum', { value: provider, configurable: true, writable: false })
    ownsEthereum = true
  } catch {
    // Taken by another wallet that will not give it up. EIP-6963 still works.
  }
  if (!ownsEthereum) {
    try {
      if (!window.ethereum) {
        window.ethereum = provider
        ownsEthereum = true
      }
    } catch {
      /* ignore */
    }
  }

  // A marker in the shared DOM. content.js runs in the isolated world but sees
  // the same document, so this is how it knows the declared MAIN-world script
  // already ran and that its fallback injection would be a second copy.
  try {
    document.documentElement.dataset.cinderProvider = 'main'
  } catch {
    /* ignore */
  }

  // One line in the page console, so "is it running at all?" needs no typing.
  try {
    console.info('[cinder] provider installed', { eip6963: true, ethereum: ownsEthereum })
  } catch {
    /* ignore */
  }

  // A fingerprint to check from the page console: window.__cinder
  try {
    Object.defineProperty(window, '__cinder', {
      value: Object.freeze({ version: '0.1.0', eip6963: true, ethereum: ownsEthereum }),
      configurable: true,
    })
  } catch {
    /* ignore */
  }

  // EIP-5749: let a page enumerate every injected wallet, instead of only
  // whatever happens to own window.ethereum. Merged, so an existing entry from
  // another wallet is kept rather than replaced.
  try {
    const existing = window.evmproviders && typeof window.evmproviders === 'object' ? window.evmproviders : {}
    const providers = Array.isArray(existing.providers) ? [...existing.providers] : []
    if (!providers.includes(provider)) providers.push(provider)
    window.evmproviders = Object.freeze({ ...existing, cinder: { provider, info }, providers })
  } catch {
    /* ignore */
  }

  // Keep chainId/selectedAddress honest from the first frame.
  request({ method: 'eth_chainId' })
    .then((id) => {
      provider.chainId = id
      provider.networkVersion = String(Number.parseInt(id, 16))
    })
    .catch(() => {})
  request({ method: 'eth_accounts' })
    .then((accounts) => {
      provider.selectedAddress = accounts?.[0] ?? null
    })
    .catch(() => {})
})()
