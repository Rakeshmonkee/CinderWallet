// The manifest is what decides whether a dApp can even see the wallet, so it is
// asserted rather than eyeballed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'

const MANIFEST = JSON.parse(readFileSync(new URL('../dist/manifest.json', import.meta.url), 'utf8'))
const CONTENT = readFileSync(new URL('../dist/content.js', import.meta.url), 'utf8')
const DIST = new URL('../dist/', import.meta.url)

test('the provider is declared into the page world, with a guarded fallback', () => {
  // A <script src="chrome-extension://…"> is subject to the page CSP; strict
  // sites (Uniswap) block it. That is why the declared MAIN-world script is the
  // primary route. The tag now exists only as a fallback for a Chrome build that
  // ignores `world`, and it is skipped whenever the primary route ran.
  const main = MANIFEST.content_scripts.find((cs) => cs.world === 'MAIN')
  assert.ok(main, 'a world: MAIN content script must be declared')
  assert.deepEqual(main.js, ['provider.js'])
  assert.equal(main.run_at, 'document_start', 'the provider must exist before page scripts run')
  assert.equal(main.all_frames, true, 'iframes need it too')

  assert.match(CONTENT, /dataset\.cinderProvider/, 'the fallback must check the primary route first')
  assert.match(CONTENT, /createElement\(["']script["']\)/, 'the guarded fallback tag is present')
  assert.match(CONTENT, /api\.runtime\.getURL\(["']provider\.js["']\)/, 'the tag must resolve the built provider')

  // The fallback tag can only load if the resource is web-accessible.
  const war = MANIFEST.web_accessible_resources?.flatMap((r) => r.resources) ?? []
  assert.ok(war.includes('provider.js'), 'provider.js must be web-accessible for the fallback')
})

test('every file the manifest names is actually built', () => {
  const referenced = [
    MANIFEST.background.service_worker,
    ...(MANIFEST.background.scripts ?? []),
    MANIFEST.action.default_popup,
    ...MANIFEST.content_scripts.flatMap((cs) => cs.js),
    ...Object.values(MANIFEST.icons ?? {}),
    ...Object.values(MANIFEST.action.default_icon ?? {}),
  ]
  for (const file of referenced) {
    assert.ok(existsSync(new URL(file, DIST)), `${file} is named in the manifest but missing from dist/`)
  }
})

test('the extension ships real icons instead of letting Chrome draw a placeholder', () => {
  // Without an `icons` key Chrome shows a grey tile with the first letter.
  assert.deepEqual(Object.keys(MANIFEST.icons ?? {}).sort((a, b) => a - b), ['16', '32', '48', '128'])
  for (const size of ['16', '32']) {
    assert.ok(MANIFEST.action.default_icon?.[size], `the toolbar needs a ${size}px icon`)
  }
})

test('the extension asks for the narrowest permissions that still work', () => {
  assert.deepEqual(MANIFEST.permissions.sort(), ['sidePanel', 'storage', 'tabs'], 'alarms went with the auto-lock removal')
  assert.equal(MANIFEST.manifest_version, 3)
  assert.ok(MANIFEST.minimum_chrome_version >= '121', 'Chrome only ignores background.scripts from 121')
  for (const host of MANIFEST.host_permissions) assert.match(host, /^https:|^wss:/, `unexpected host permission ${host}`)
})

test('one manifest serves Chrome and Firefox', () => {
  // Firefox has no service-worker background (bug 1573659) and runs `scripts` as
  // an event page instead; Chrome ignores `scripts` in MV3 from version 121 on,
  // which is why the floor moved. Both keys point at the same built file.
  assert.equal(MANIFEST.background.service_worker, 'background.js')
  // Chrome refuses a Manifest V3 manifest that carries background.scripts, so the
  // Chrome tree must not have it. The Firefox tree is asserted in its own test below.
  assert.equal(MANIFEST.background.scripts, undefined, 'Chrome must not see background.scripts')

  const gecko = MANIFEST.browser_specific_settings?.gecko
  assert.ok(gecko?.id, 'Firefox wants an explicit add-on id for a temporary or signed install')
  assert.ok(gecko?.strict_min_version, 'and a floor, so an old Firefox refuses instead of half-working')
  assert.ok(
    Number.parseFloat(gecko.strict_min_version) >= 128,
    'world: MAIN content scripts need Firefox 128+',
  )

  // AMO rejects any new submission without this key. The wallet declares the one
  // category it genuinely transmits: the addresses and on-chain activity it asks
  // public RPC and explorer endpoints about. Claiming "none" would be a false
  // declaration, because a balance lookup tells a third party which addresses
  // belong to this wallet.
  const dcp = gecko?.data_collection_permissions
  assert.ok(dcp, 'data_collection_permissions is required by AMO for a new submission')
  assert.deepEqual(dcp.required, ['financialAndPaymentInfo'], 'the one category this wallet transmits')
  assert.ok(
    Number.parseFloat(gecko.strict_min_version) >= 140,
    'the built-in consent UI shipped in Firefox 140; older versions would install without it',
  )
})

test('the built workers reach the API through the browser-or-chrome alias', () => {
  // A bare `chrome.` call would look fine in Chrome and throw in Firefox, so the
  // alias is asserted in every bundle that touches extension APIs.
  for (const file of ['background.js', 'content.js', 'popup.js', 'approval.js']) {
    const code = readFileSync(new URL(file, DIST), 'utf8')
    assert.match(code, /globalThis\.browser\s*\?\?\s*globalThis\.chrome/, `${file} must define the alias`)
  }
})

test('no source file calls a bare chrome.* API outside a comment', () => {
  const SRC = new URL('../src/', import.meta.url)
  for (const file of ['background.js', 'content.js', 'popup.js', 'approval.js', 'provider.js']) {
    const text = readFileSync(new URL(file, SRC), 'utf8')
    const code = text
      .split('\n')
      .filter((line) => {
        const t = line.trimStart()
        return !(t.startsWith('//') || t.startsWith('*') || t.startsWith('/*'))
      })
      .join('\n')
    assert.equal(
      code.includes('chrome.'),
      false,
      `${file} still calls chrome.* directly; use api.* so Firefox works`,
    )
  }
})
