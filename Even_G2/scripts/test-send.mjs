// Regression tests for the G2 session send path.
// Usage: node scripts/test-send.mjs [path/to/main.ts]
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname, resolve } from 'node:path'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const mainPath = process.argv[2] ?? 'src/main.ts'
const dir = await mkdtemp(join(tmpdir(), 'capri-send-'))
const results = []

try {
  const source = await readFile(mainPath, 'utf8')
  const instrumented = `${source}\n
export const __sendTest = {
  get inFlight() { return sendInFlight },
  setFlag(value) { sendInFlight = value },
  setSession(value, device) { activeSession = value; activeSessionDevice = device; activeDevice = device },
  setScreen(value) { screen = value },
  setHud(value) { hud = value },
  get status() { return status },
  get chat() { return chatHistory },
}
export { sendInput, startSession, goBack, phoneDisconnect }
`
  await build({
    stdin: { contents: instrumented, resolveDir: fileURLToPath(new URL('../src', import.meta.url)), sourcefile: 'main.ts', loader: 'ts' },
    outfile: join(dir, 'main.mjs'),
    format: 'esm',
    platform: 'node',
    target: 'node20',
    bundle: true,
    logLevel: 'silent',
    define: {
      'import.meta.env.DEV': 'false',
      'import.meta.env.VITE_CAPRI_RUNTIME_TOKEN': '""',
    },
    plugins: [{
      name: 'capri-test-stubs',
      setup(builder) {
        builder.onResolve({ filter: /^@evenrealities\/even_hub_sdk$/ }, () => ({ path: 'even-sdk', namespace: 'stub' }))
        builder.onResolve({ filter: /^@evenrealities\/pretext$/ }, () => ({ path: 'pretext', namespace: 'stub' }))
        builder.onResolve({ filter: /\.css$/ }, () => ({ path: 'style', namespace: 'stub' }))
        builder.onResolve({ filter: /\?url$/ }, () => ({ path: 'font', namespace: 'stub' }))
        builder.onLoad({ filter: /^even-sdk$/, namespace: 'stub' }, () => ({ contents: `
          export const AudioInputSource = { Glasses: 'glasses', Phone: 'phone' }
          export const waitForEvenAppBridge = () => new Promise(() => {})
          export class CreateStartUpPageContainer { constructor(value) { Object.assign(this, value) } }
          export class RebuildPageContainer { constructor(value) { Object.assign(this, value) } }
          export class TextContainerProperty { constructor(value) { Object.assign(this, value) } }
          export class ImageContainerProperty { constructor(value) { Object.assign(this, value) } }
          export class TextContainerUpgrade { constructor(value) { Object.assign(this, value) } }
          export class ImageRawDataUpdate { constructor(value) { Object.assign(this, value) } }
          export class MenuContainerProperty { constructor(value) { Object.assign(this, value) } }
          export class MenuItemProperty { constructor(value) { Object.assign(this, value) } }
          export const isMenuNameWithinLimit = () => true
          export const isValidMenuItemID = () => true
        ` }))
        builder.onLoad({ filter: /^pretext$/, namespace: 'stub' }, () => ({ contents: `
          export const pxTruncate = (text) => text
          export const getTextWidth = (text) => text.length * 8
        ` }))
        builder.onLoad({ filter: /^style$/, namespace: 'stub' }, () => ({ contents: '' }))
        builder.onLoad({ filter: /^font$/, namespace: 'stub' }, () => ({ contents: "export default ''" }))
      },
    }],
  })

  const storage = new Map()
  globalThis.localStorage = {
    getItem: key => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: key => storage.delete(key),
    clear: () => storage.clear(),
  }
  globalThis.document = { getElementById: () => null }
  globalThis.window = {
    setTimeout, clearTimeout, setInterval, clearInterval,
    addEventListener: () => {}, confirm: () => true,
  }
  Object.defineProperty(globalThis, 'navigator', { value: { storage: { persist: async () => true } }, configurable: true })

  const mod = await import(pathToFileURL(join(dir, 'main.mjs')).href)
  const test = mod.__sendTest
  const device = { name: 'deck', baseUrl: 'https://deck.ts.net:8447', token: 'secret', available: true, online: true }
  const session = { id: 'abc123def4567890', agent: 'codex', title: 'Codex session' }

  function reset() {
    test.setFlag(false)
    test.setHud(undefined)
    test.setScreen('chat')
    test.setSession(session, device)
  }
  function accepted(value = {}) {
    return new Response(JSON.stringify({ accepted: true, queued: false, state: '', ...value }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    })
  }
  async function check(name, run) {
    reset()
    try {
      await run()
      results.push({ name, ok: true })
    } catch (error) {
      results.push({ name, ok: false, error: error instanceof Error ? error.message : String(error) })
    }
  }

  await check('send posts the message to the active session and clears the guard', async () => {
    const calls = []
    globalThis.fetch = async (url, init) => { calls.push({ url, init }); return accepted() }
    await mod.sendInput('fix the parser', false)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].url, 'https://deck.ts.net:8447/api/v1/sessions/abc123def4567890/input')
    assert.deepEqual(JSON.parse(calls[0].init.body), { text: 'fix the parser' })
    assert.equal(calls[0].init.headers.get('Authorization'), 'Bearer secret')
    assert.equal(test.inFlight, false)
    assert.equal(test.chat.at(-1).text, 'fix the parser')
  })

  await check('a second send during flight reports SENDING instead of disappearing', async () => {
    let release
    globalThis.fetch = () => new Promise(resolve => { release = () => resolve(accepted()) })
    const first = mod.sendInput('first', false)
    await mod.sendInput('second', false)
    assert.equal(test.status, 'SENDING...')
    release()
    await first
    assert.equal(test.inFlight, false)
  })

  await check('an HTTP failure resets the send guard', async () => {
    globalThis.fetch = async () => { throw new Error('offline') }
    await assert.rejects(mod.sendInput('will fail', false), /offline/)
    assert.equal(test.inFlight, false)
  })

  await check('a HUD redraw failure still resets the send guard', async () => {
    globalThis.fetch = async () => accepted()
    test.setHud({ show: async () => { throw new Error('paint failed') } })
    await assert.rejects(mod.sendInput('paint failure', false), /paint failed/)
    assert.equal(test.inFlight, false)
  })

  await check('starting a session clears a stale send guard', async () => {
    globalThis.fetch = async () => { throw new Error('stop after guard check') }
    test.setFlag(true)
    await mod.startSession('codex', '', '', 'codex')
    assert.equal(test.inFlight, false)
  })

  await check('leaving a session clears a stale send guard', async () => {
    globalThis.fetch = async () => { throw new Error('stop after guard check') }
    test.setFlag(true)
    mod.goBack()
    assert.equal(test.inFlight, false)
  })

  await check('disconnecting clears a stale send guard', async () => {
    globalThis.fetch = async () => new Response(JSON.stringify({ closed: true }), { status: 200 })
    test.setFlag(true)
    await mod.phoneDisconnect()
    assert.equal(test.inFlight, false)
  })

  for (const result of results) console.log(`${result.ok ? 'PASS' : 'FAIL'} ${result.name}${result.error ? ` — ${result.error}` : ''}`)
  const failed = results.filter(result => !result.ok)
  assert.equal(failed.length, 0, `${failed.length} send-path regression(s) failed`)
  console.log('send-path regressions passed')
} finally {
  await rm(dir, { recursive: true, force: true })
}
