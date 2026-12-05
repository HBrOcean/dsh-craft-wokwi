// dsh-craft-wokwi — client.js smoke test: load the module in a fake browser environment and
// verify the slots registration contract. Run: node tests/client.test.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.resolve(HERE, '..')

const source = fs.readFileSync(path.join(PACKAGE_DIR, 'client.js'), 'utf8')

// Minimal React stub: enough hooks for the components to be *defined*, not rendered.
const reactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (initial) => [typeof initial === 'function' ? initial() : initial, () => { }],
  useEffect: () => { },
  useCallback: (fn) => fn,
}

const registered = []
const sandbox = {
  window: {
    __ModuleLoader__: {
      load({ id, factory }) {
        assert.equal(id, 'dsh-craft-wokwi')
        const module = factory((name) => {
          assert.equal(name, 'react')
          return reactStub
        })
        assert.equal(module.inject.length, 1)
        assert.equal(module.inject[0], 'slots')
        module.apply({
          slots: {
            inject(slotName, register) {
              registered.push(slotName)
              register()
              return () => { }
            },
            register(spec) { registered.push(spec.name + ':' + (spec.id || spec.key)) },
          },
          effect: () => () => { },
        })
      },
    },
  },
  document: {
    getElementById: () => null,
    createElement: () => ({ style: { }, set textContent(value) { this._css = value }, get textContent() { return this._css } }),
    head: { appendChild: () => { } },
  },
  localStorage: { getItem: () => null, setItem: () => { } },
  navigator: { language: 'zh-CN', clipboard: { writeText: async () => { } } },
  fetch: async () => ({ ok: true, status: 200, json: async () => ({ token: 'x'.repeat(40) }) }),
  assert,
  console,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
}
sandbox.window.localStorage = sandbox.localStorage
sandbox.window.navigator = sandbox.navigator
sandbox.window.fetch = sandbox.fetch
vm.createContext(sandbox)

vm.runInContext(source, sandbox, { filename: 'client.js' })

const joined = registered.join(',')
assert.ok(registered.includes('sidebar.panellist'), 'sidebar slot registered')
assert.ok(joined.includes('main:craft-wokwi'), 'main page registered')
assert.ok(joined.includes('conversation.input.left:craft-wokwi/mode'), 'composer chip registered')
console.log('ok   client.js loads and registers sidebar + main + composer chip')
console.log('     slots:', joined)
