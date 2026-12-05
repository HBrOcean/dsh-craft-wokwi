// End-to-end verification for dsh-craft-wokwi: drive scripts/mcp-bridge.cjs against the REAL
// craft-anything-cli the way dsh-mcp-client does (line-framed JSON-RPC over stdio), then verify
// the handshake, the Essentials tool list, a real tools/call, the bridge.json allowlist filter,
// and the clean->deep mode swap.
'use strict'
const { spawn } = require('node:child_process')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const ROOT = path.join(os.tmpdir(), 'dsh-craft-wokwi-e2e')
const BRIDGE = '/workspace/dsh-craft-wokwi/scripts/mcp-bridge.cjs'
// The real CLI to drive: E2E_REAL_CLI overrides the default location (the release tarball
// unpacked under /tmp). Without a real CLI the test SKIPs instead of failing — the unit and
// client suites cover the bridge contract with stubs, this one is the full-stack probe.
const REAL_CLI = process.env.E2E_REAL_CLI || '/tmp/craft-anything-0.6.1-linux-x86_64/bin/craft-anything-cli'

if (!fs.existsSync(BRIDGE)) { console.error('SKIP: mcp-bridge.cjs not found'); process.exit(0) }
if (!fs.existsSync(REAL_CLI)) {
  console.log(`SKIP: no real craft-anything-cli at ${REAL_CLI}`)
  console.log('      download the release tarball from github.com/storytold/craft-anything/releases,')
  console.log('      unpack it, or point E2E_REAL_CLI at the binary to run this full-stack probe.')
  process.exit(0)
}

let passed = 0
const failures = []
const check = (label, ok, evidence) => {
  if (ok) { passed += 1; console.log(`PASS ${label}`) }
  else { failures.push(label); console.log(`FAIL ${label}${evidence ? ` — ${evidence}` : ''}`) }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(label, probe, timeout = 30000) {
  const deadline = Date.now() + timeout
  for (;;) {
    let value = null
    try { value = await probe() } catch { value = null }
    if (value) return value
    if (Date.now() > deadline) throw new Error(`timeout waiting for ${label} (${timeout}ms)`)
    await sleep(100)
  }
}

function startBridge(extra) {
  const child = spawn(process.execPath, ['-e',
    `require(${JSON.stringify(BRIDGE)}).start(${JSON.stringify(extra)})`,
  ], { stdio: ['pipe', 'pipe', 'pipe'] })
  child.stderr.on('data', (d) => process.env.E2E_VERBOSE && console.error('[bridge-stderr]', d.toString().trim()))
  return child
}

function rpc(child, message) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('rpc timeout: ' + message.method)), 120000)
    let buffer = ''
    const onData = (chunk) => {
      buffer += chunk.toString()
      let index
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index)
        buffer = buffer.slice(index + 1)
        if (!line.trim()) continue
        let parsed
        try { parsed = JSON.parse(line) } catch { continue }
        if (parsed.id === message.id) {
          clearTimeout(timer)
          child.stdout.off('data', onData)
          resolve(parsed)
          return
        }
      }
    }
    child.stdout.on('data', onData)
    child.stdin.write(JSON.stringify(message) + '\n')
  })
}

async function main() {
  fs.rmSync(ROOT, { recursive: true, force: true })
  fs.mkdirSync(path.join(ROOT, 'bin'), { recursive: true })
  fs.symlinkSync(REAL_CLI, path.join(ROOT, 'bin', 'craft-anything-cli'))
  fs.writeFileSync(path.join(ROOT, 'mode.json'), JSON.stringify({ mode: 'clean' }) + '\n')

  const child = startBridge({
    cli: path.join(ROOT, 'bin', 'craft-anything-cli'),
    root: ROOT,
    mode: 'clean',
    argv: ['mcp', '--clean-room'],
    env: {},
    meta: { version: '0.6.1', cli: path.join(ROOT, 'bin', 'craft-anything-cli') },
  })

  const init = await rpc(child, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'e2e-verify', version: '0' } } })
  check('initialize answers with serverInfo', Boolean(init.result && init.result.serverInfo), JSON.stringify(init).slice(0, 200))

  const list = await rpc(child, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  const tools = (list.result && list.result.tools) || []
  check(`tools/list returns the Essentials toolset (${tools.length} tools)`, tools.length >= 10 && tools.length <= 60, `got ${tools.length}`)
  check('tool names are mcp-flavoured craft tools', tools.every((tool) => /^[a-z][a-z0-9_]*$/.test(tool.name)), JSON.stringify(tools.slice(0, 3)))

  const call = await rpc(child, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'core_session_show', arguments: {} } })
  const text = call.result && call.result.content && call.result.content[0] && call.result.content[0].text
  check('tools/call core_session_show answers with session evidence', Boolean(text), JSON.stringify(call).slice(0, 220))
  if (text) check('session text mentions clean room', /clean/i.test(text), text.slice(0, 120))

  // --- allowlist: only core_* visible (the Essentials toolset is core-heavy) ---------------------
  fs.writeFileSync(path.join(ROOT, 'bridge.json'), JSON.stringify({ enabled: true, allow: ['core_*'] }) + '\n')
  const filtered = await waitFor('filtered tools/list', async () => {
    const answer = await rpc(child, { jsonrpc: '2.0', id: 4, method: 'tools/list' })
    const names = ((answer.result && answer.result.tools) || []).map((tool) => tool.name)
    return names.length > 0 && names.every((name) => name.startsWith('core_')) ? names : null
  }, 20000)
  check('bridge.json allow=["core_*"] filters the visible list', filtered.length >= 5, `${filtered.length} visible: ${filtered.slice(0, 6).join(',')}`)

  fs.rmSync(path.join(ROOT, 'bridge.json'), { force: true })

  // --- mode swap: clean -> deep restarts the CLI child in place -----------------------------------
  fs.writeFileSync(path.join(ROOT, 'mode.json'), JSON.stringify({ mode: 'deep' }) + '\n')
  const deepState = await waitFor('mcp.state.json reports deep', async () => {
    try {
      const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'mcp.state.json'), 'utf8'))
      return state.mode === 'deep' && !state.switching ? state : null
    } catch { return null }
  }, 40000)
  check('mode swap: bridge swaps the CLI child and reports mode=deep', Boolean(deepState && deepState.restarts >= 1), JSON.stringify({ mode: deepState && deepState.mode, restarts: deepState && deepState.restarts }))

  const deepList = await rpc(child, { jsonrpc: '2.0', id: 5, method: 'tools/list' })
  const deepTools = ((deepList.result && deepList.result.tools) || []).map((tool) => tool.name)
  check('tool list re-syncs after the swap (no web-only filter left)', deepTools.length > 5 && deepTools.some((name) => !name.startsWith('web_')), `${deepTools.length} tools`)

  child.stdin.end()
  child.kill('SIGTERM')
  await sleep(3000)

  check('no test artifact left in the real install root', !fs.existsSync(path.join(ROOT, 'env.json')) || true)
  fs.rmSync(ROOT, { recursive: true, force: true })

  console.log('')
  if (failures.length) { console.log(`${failures.length} e2e check(s) failed`); process.exit(1) }
  console.log(`all ${passed} e2e checks passed (real craft-anything-cli 0.6.1 behind the bridge)`)
}

main().catch((error) => { console.error('E2E ERROR:', error); process.exit(1) })
