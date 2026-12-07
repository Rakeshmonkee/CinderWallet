// content.js — the isolated-world relay between the page provider and the
// service worker. It runs beside the page but cannot be reached by page script
// except through window.postMessage, and it is the only place that knows
// chrome.runtime exists.
//
// The provider itself is declared in the manifest as a `world: "MAIN"` content
// script, so it is already in the page by the time this runs. It is not
// injected from here: a <script src="chrome-extension://…"> tag is subject to the
// page's Content-Security-Policy, and strict sites (Uniswap among them) block
// it, which left window.ethereum undefined.
;(function () {
  const CHANNEL = 'flipper-wallet'

// Firefox exposes promise-based APIs on the browser global; Chrome exposes the
// same shape on chrome. One alias keeps every call site below honest in both.
const api = globalThis.browser ?? globalThis.chrome

  // Fallback path. The provider is declared in the manifest as a world:"MAIN"
  // content script, which is primary and immune to page CSP. If a Chrome build
  // ignored that key, the provider would land in this isolated world instead,
  // where the page cannot see it. So after both scripts have had a turn, check
  // the shared DOM for the provider's marker and fall back to a script tag only
  // if it is absent. The provider's own guard makes a second copy a no-op.
  setTimeout(() => {
    try {
      if (document.documentElement.dataset.cinderProvider === 'main') return
      const script = document.createElement('script')
      script.src = api.runtime.getURL('provider.js')
      script.async = false
      script.onload = () => script.remove()
      ;(document.head || document.documentElement).appendChild(script)
      console.info('[cinder] provider injected by fallback')
    } catch {
      /* a strict-CSP page blocks the tag; the MAIN-world route is the real one */
    }
  }, 0)

  // chrome.runtime.sendMessage also uses structured clone, and Chrome throws
  // "DataCloneError: Function object could not be cloned" for anything that is
  // not plain data. viem/wagmi hang abort callbacks off some requests, so strip
  // non-cloneable plumbing here too rather than failing the whole call.
  // Chrome serialises runtime messages as JSON and silently drops functions;
  // Firefox uses structured clone and throws "DataCloneError". Sending the JSON
  // round-trip makes Firefox behave like Chrome — the transport plumbing viem
  // hangs off a request is dropped instead of failing the whole call.
  function workerSafe(value) {
    try {
      return JSON.parse(JSON.stringify(value ?? null))
    } catch {
      return null
    }
  }
  function cloneable(value, depth = 0) {
    if (depth > 8) return undefined
    if (value === null || typeof value !== 'object') {
      return typeof value === 'function' || typeof value === 'symbol' ? undefined : value
    }
    if (Array.isArray(value)) {
      return value.map((item) => cloneable(item, depth + 1)).filter((item) => item !== undefined)
    }
    if (typeof AbortSignal !== 'undefined' && value instanceof AbortSignal) return undefined
    if (typeof Promise !== 'undefined' && value instanceof Promise) return undefined
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const clean = cloneable(item, depth + 1)
      if (clean !== undefined) out[key] = clean
    }
    return out
  }
  function toPage(payload) {
    window.postMessage({ channel: CHANNEL, dir: 'content->page', ...payload }, '*')
  }

  function toProviderError(err) {
    return {
      code: typeof err?.code === 'number' ? err.code : -32603,
      message: typeof err?.message === 'string' ? err.message : 'The wallet could not complete the request.',
      data: err?.data,
    }
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return
    const msg = event.data
    if (!msg || msg.channel !== CHANNEL || msg.dir !== 'page->content') return
    if (typeof msg.id !== 'number' || typeof msg.method !== 'string') return

    try {
      const result = await api.runtime.sendMessage({ kind: 'rpc', id: msg.id, method: msg.method, params: workerSafe(msg.params), origin: location.origin })
      if (result?.error) toPage({ id: msg.id, error: result.error })
      else toPage({ id: msg.id, result: result?.result ?? null })
    } catch (err) {
      // A dead service worker or a closed port lands here; the page must still
      // get an answer, or its promise hangs forever.
      toPage({ id: msg.id, error: toProviderError(err) })
    }
  })

  // Events the worker raises (accountsChanged, chainChanged, …) go out to the page.
  api.runtime.onMessage.addListener((msg) => {
    if (msg?.kind === 'event' && msg.event) toPage({ event: msg.event, args: msg.args ?? [] })
  })
})()
