// dsh-craft-wokwi — Client half.
//
// A "Craft Wokwi" panel in the sidebar rail (`sidebar.panellist`) and its page in the central
// column (`main`, keyed by the same id), plus one composer chip (`conversation.input.left`) that
// shows and switches the analysis mode. The page reads live install state from the Host half's
// routes (`/craft-wokwi/api/status|mode|bridge|recipes|notes|env`); it never touches the DOM
// outside its own React tree and styles itself with the Harness theme tokens.
//
// The page carries its own language switch (中文 / English, remembered in localStorage) and an
// environment card whose CLI install is performed by the Host half, so a missing CLI can be fixed
// without leaving the page. The Wokwi dissection pack (recipes + knowledge) is fetched from the
// Host routes, so the page and the wokwi_* tools always show the same material.
//
// Structure adapted from the MIT-licensed Fanqi89/dsh-craft-anything client.

window.__ModuleLoader__.load({
  id: 'dsh-craft-wokwi',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const PANEL_ID = 'craft-wokwi'
    const TOKEN_ROUTE = '/craft-wokwi/api/token'
    const STATUS_ROUTE = '/craft-wokwi/api/status'
    const MODE_ROUTE = '/craft-wokwi/api/mode'
    const BRIDGE_ROUTE = '/craft-wokwi/api/bridge'
    const RECIPES_ROUTE = '/craft-wokwi/api/recipes'
    const NOTES_ROUTE = '/craft-wokwi/api/notes'
    const ENV_ROUTE = '/craft-wokwi/api/env'
    const UPDATE_ROUTE = '/craft-wokwi/api/update'
    const RESTART_ROUTE = '/craft-wokwi/api/restart'

    // Every management route requires Authorization: Bearer <token>. The token is minted by the
    // Host half per Harness process; this page bootstraps it from a route that itself sits behind
    // the DSH connection admission, so no user input is involved. A rotated token (plugin reload)
    // shows up as one 401, which re-bootstraps and retries once.
    let tokenPromise = null
    function fetchToken() {
      if (!tokenPromise) {
        tokenPromise = fetch(TOKEN_ROUTE, { headers: { accept: 'application/json' }, credentials: 'same-origin' })
          .then((response) => (response.ok ? response.json() : Promise.reject(new Error(`token route answered HTTP ${response.status}`))))
          .then((body) => {
            if (!body || typeof body.token !== 'string' || body.token.length < 16) throw new Error('token route returned no token')
            return body.token
          })
          .catch((error) => { tokenPromise = null; throw error })
      }
      return tokenPromise
    }
    function apiFetch(routePath, options = {}) {
      const request = (token) => fetch(routePath, {
        ...options,
        credentials: 'same-origin',
        headers: { accept: 'application/json', ...(options.headers || {}), authorization: `Bearer ${token}` },
      })
      return fetchToken().then(request).then((response) => {
        if (response.status !== 401) return response
        tokenPromise = null
        return fetchToken().then(request)
      })
    }
    function apiJson(routePath, options) {
      return apiFetch(routePath, options).then(async (response) => {
        const body = await response.json().catch(() => null)
        if (!response.ok) throw new Error((body && body.error) || `${routePath} answered HTTP ${response.status}`)
        return body
      })
    }

    // --- language --------------------------------------------------------------------------
    const LANG_KEY = 'dsh-craft-wokwi:lang'
    function initialLang() {
      try {
        const saved = localStorage.getItem(LANG_KEY)
        if (saved === 'zh' || saved === 'en') return saved
      } catch { /* storage may be unavailable; fall through */ }
      try {
        const nav = (navigator.language || '').toLowerCase()
        return nav.indexOf('zh') === 0 ? 'zh' : 'en'
      } catch { return 'en' }
    }
    const langStore = { lang: initialLang(), listeners: new Set() }
    function useLang() {
      const [lang, setLangState] = React.useState(langStore.lang)
      React.useEffect(() => {
        const listener = () => setLangState(langStore.lang)
        langStore.listeners.add(listener)
        return () => { langStore.listeners.delete(listener) }
      }, [])
      const setLang = React.useCallback((next) => {
        if (next !== 'zh' && next !== 'en') return
        langStore.lang = next
        try { localStorage.setItem(LANG_KEY, next) } catch { /* best effort */ }
        for (const listener of langStore.listeners) listener()
      }, [])
      return [lang, setLang]
    }
    const t = (lang, table) => table[lang] ?? table.en

    // Copy for every string this page renders.
    const STRINGS = {
      en: {
        title: 'Craft Wokwi',
        desc: 'Dissect the Wokwi electronics simulator with Craft Anything — capture the UI, record the flows, map the front end, understand diagram.json — then rebuild your own Wokwi-style simulator.',
        refresh: 'Refresh',
        checking: 'Checking the local install…',
        couldNotRead: 'Could not read the status route:',
        hostInactive: 'The Host half of the plugin may not be active. Check it in Settings → Plugins, or run the craft_status tool.',
        install: {
          title: 'Craft Anything CLI',
          ok: 'installed',
          missing: 'not installed',
          version: 'Version',
          binary: 'Binary',
          root: 'Install root',
          installBtn: 'Install latest (SHA256-verified)',
          installing: 'Installing… (large download, the page polls below)',
          installDone: 'Installed; the MCP bridge restarts onto the new CLI.',
          installFailed: 'Install failed — see the log line below.',
          setCliLabel: 'Or point at an existing craft-anything-cli:',
          setCliSave: 'Save',
          setCliSaved: 'Saved.',
          jobs: 'Installer log',
          agent: 'Coding agent (claude)',
          agentMissing: 'not on PATH — study works, rebuild does not',
          chromium: 'Chromium browser (browser tools)',
          chromiumMissing: 'not detected — UI recipes need it',
          wokwiCli: 'wokwi-cli (optional lint)',
          wokwiCliMissing: 'not installed (npm i -g wokwi-cli)',
          notesForAgent: 'No claude on PATH: study and inspect tools work, but rebuild needs a signed-in coding agent.',
        },
        mode: {
          title: 'Analysis mode',
          clean: 'Clean room',
          deep: 'Deep',
          cleanHint: 'Nothing inside a target is read — only what a visitor sees. Default and safe.',
          deepHint: 'Every tool may read code, files and page source. The js-anatomy and behavior-taps recipes need it.',
          switching: 'switching — in-flight calls drain first, then the tool list re-syncs…',
        },
        bridge: {
          title: 'MCP bridge',
          on: 'On',
          off: 'Off',
          tools: 'Tools visible',
          notListed: 'not listed yet',
          allow: 'Allowlist',
          allowEmpty: '(all tools)',
          presetWokwi: 'Wokwi preset (core/web/js/build)',
          presetAll: 'All tools',
          hint: 'Trimming the allowlist removes mcp__craft__* tools from the context without restarting the Harness.',
        },
        recipes: {
          title: 'Wokwi dissection recipes',
          hint: 'Ordered plans of real craft-anything tools. Expand one, copy its commands into craft_cli or the chat.',
          mode: 'mode',
          steps: 'Steps',
          checks: 'Checks',
          copy: 'Copy',
          copied: 'Copied',
          loadFailed: 'Could not load the recipes:',
        },
        notes: {
          title: 'Wokwi knowledge pack',
          hint: 'What the rebuild agent should know: five-layer architecture, diagram.json schema, part registry, engines, clean-room rules.',
          loadFailed: 'Could not load the knowledge pack:',
        },
        chip: {
          clean: 'Craft: clean room',
          deep: 'Craft: deep',
          fail: 'Craft mode switch failed',
        },
        update: {
          title: 'Plugin update',
          check: 'Check for updates',
          checking: 'Checking…',
          latest: 'Latest release',
          none: 'up to date',
          hasUpdate: 'update available',
          installBtn: 'Update now (pinned tag)',
          installing: 'Installing…',
          restartBtn: 'Restart the Harness',
          restarting: 'Restarting… the Harness stops and is launched again; reload this page when it is back.',
          devCopy: 'This install is a linked dev copy (link: spec) — update it with git, not the package manager.',
          command: 'Manual command',
          error: 'Update check failed',
          loadFailed: 'Could not read the update route:',
        },
      },
      zh: {
        title: 'Craft Wokwi',
        desc: '用 Craft Anything 拆解 Wokwi 电子仿真器——捕获界面、录制交互、解剖前端、吃透 diagram.json——然后重建你自己的 Wokwi 风格仿真器。',
        refresh: '刷新',
        checking: '正在检查本地安装…',
        couldNotRead: '无法读取状态接口：',
        hostInactive: '插件的 Host 端可能未激活。请在 设置 → 插件 中检查，或运行 craft_status 工具。',
        install: {
          title: 'Craft Anything CLI',
          ok: '已安装',
          missing: '未安装',
          version: '版本',
          binary: '二进制',
          root: '安装根目录',
          installBtn: '安装最新版（SHA256 校验）',
          installing: '安装中…（下载较大，页面会在下方轮询）',
          installDone: '安装完成；MCP 桥接会自动重启到新 CLI。',
          installFailed: '安装失败——见下方日志。',
          setCliLabel: '或者指向已有的 craft-anything-cli：',
          setCliSave: '保存',
          setCliSaved: '已保存。',
          jobs: '安装器日志',
          agent: '编码智能体（claude）',
          agentMissing: '不在 PATH——研究可用，重建不可用',
          chromium: 'Chromium 浏览器（浏览器工具）',
          chromiumMissing: '未检测到——界面拆解方案需要它',
          wokwiCli: 'wokwi-cli（可选 lint）',
          wokwiCliMissing: '未安装（npm i -g wokwi-cli）',
          notesForAgent: 'PATH 上没有 claude：研究与检查工具可用，但 rebuild 需要已登录的编码智能体。',
        },
        mode: {
          title: '分析模式',
          clean: '净室',
          deep: 'Deep',
          cleanHint: '不读取目标内部任何内容——只看访客可见的部分。默认且安全。',
          deepHint: '所有工具可读代码、文件与页面源码。js-anatomy 与 behavior-taps 方案需要它。',
          switching: '切换中——先等待在途调用结束，然后工具列表自动同步…',
        },
        bridge: {
          title: 'MCP 桥接',
          on: '开',
          off: '关',
          tools: '可见工具',
          notListed: '尚未列出',
          allow: '允许列表',
          allowEmpty: '（全部工具）',
          presetWokwi: 'Wokwi 预设（core/web/js/build）',
          presetAll: '全部工具',
          hint: '裁剪允许列表即可把 mcp__craft__* 工具移出上下文，无需重启 Harness。',
        },
        recipes: {
          title: 'Wokwi 拆解方案',
          hint: '真实工具组成的顺序计划。展开一条，把命令复制进 craft_cli 或聊天即可执行。',
          mode: '模式',
          steps: '步骤',
          checks: '检查点',
          copy: '复制',
          copied: '已复制',
          loadFailed: '无法加载拆解方案：',
        },
        notes: {
          title: 'Wokwi 知识包',
          hint: '重建智能体应当知道的事：五层架构、diagram.json 格式、元件注册表、引擎矩阵、净室规则。',
          loadFailed: '无法加载知识包：',
        },
        chip: {
          clean: 'Craft：净室',
          deep: 'Craft：Deep',
          fail: 'Craft 模式切换失败',
        },
        update: {
          title: '插件更新',
          check: '检查更新',
          checking: '检查中…',
          latest: '最新版本',
          none: '已是最新',
          hasUpdate: '有新版本',
          installBtn: '立即更新（锁定标签）',
          installing: '安装中…',
          restartBtn: '重启 Harness',
          restarting: '重启中…Harness 会停止并重新启动；回来后刷新本页即可。',
          devCopy: '当前是 link: 开发副本——请用 git 更新，而不是包管理器。',
          command: '手动命令',
          error: '更新检查失败',
          loadFailed: '无法读取更新接口：',
        },
      },
    }

    // --- theme-token stylesheet --------------------------------------------------------------
    if (!document.getElementById('dsh-craft-wokwi-styles')) {
      const style = document.createElement('style')
      style.id = 'dsh-craft-wokwi-styles'
      const css = [
        '.dsh-cw-page{box-sizing:border-box;min-height:100%;padding:28px 32px 40px;overflow:auto;color:var(--dsw-alias-label-primary);}',
        '.dsh-cw-inner{max-width:880px;margin:0 auto;}',
        '.dsh-cw-head{display:flex;align-items:flex-start;gap:16px;margin-bottom:20px;}',
        '.dsh-cw-head-main{flex:1;min-width:0;}',
        '.dsh-cw-head-side{flex:none;display:flex;align-items:center;gap:8px;}',
        '.dsh-cw-mark{flex:none;width:44px;height:44px;border-radius:12px;display:flex;align-items:center;justify-content:center;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-brand-primary);}',
        '.dsh-cw-title{margin:0;font-size:20px;font-weight:600;line-height:1.3;}',
        '.dsh-cw-sub{margin:4px 0 0;font-size:13px;line-height:1.6;color:var(--dsw-alias-label-secondary);}',
        '.dsh-cw-card{background:var(--dsw-alias-bg-layer-1);border:1px solid var(--dsw-alias-border-l1);border-radius:12px;padding:16px 18px;margin-bottom:14px;}',
        '.dsh-cw-card-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:10px;}',
        '.dsh-cw-card h2{margin:0;font-size:14px;font-weight:600;letter-spacing:.01em;}',
        '.dsh-cw-btn{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:4px 10px;font-size:12px;cursor:pointer;}',
        '.dsh-cw-btn:hover{background:var(--dsw-alias-bg-layer-2);}',
        '.dsh-cw-btn:disabled{opacity:.5;cursor:default;}',
        '.dsh-cw-btn-primary{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}',
        '.dsh-cw-btn[data-active="true"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-weight:600;}',
        '.dsh-cw-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap;}',
        '.dsh-cw-kv{display:flex;gap:10px;font-size:13px;line-height:1.7;margin:0;}',
        '.dsh-cw-key{flex:none;width:150px;color:var(--dsw-alias-label-secondary);}',
        '.dsh-cw-val{flex:1;min-width:0;word-break:break-all;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;}',
        '.dsh-cw-ok{color:var(--dsw-alias-state-success-primary);}',
        '.dsh-cw-warn{color:var(--dsw-alias-state-warn-primary);}',
        '.dsh-cw-bad{color:var(--dsw-alias-state-error-primary);}',
        '.dsh-cw-muted{color:var(--dsw-alias-state-idle-primary);}',
        '.dsh-cw-note{margin:10px 0 0;font-size:12px;line-height:1.6;color:var(--dsw-alias-label-secondary);}',
        '.dsh-cw-code{display:block;margin:6px 0 0;padding:9px 12px;border-radius:8px;background:var(--dsw-alias-bg-layer-2);border:1px solid var(--dsw-alias-border-l1);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;line-height:1.6;overflow-x:auto;white-space:pre;}',
        '.dsh-cw-recipe{border-top:1px solid var(--dsw-alias-border-l1);padding:12px 0;}',
        '.dsh-cw-recipe-head{display:flex;align-items:center;gap:10px;cursor:pointer;}',
        '.dsh-cw-recipe-title{flex:1;min-width:0;font-size:13px;font-weight:600;}',
        '.dsh-cw-tag{flex:none;font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--dsw-alias-border-l2);color:var(--dsw-alias-label-secondary);}',
        '.dsh-cw-tag[data-mode="deep"]{border-color:var(--dsw-alias-state-warn-primary);color:var(--dsw-alias-state-warn-primary);}',
        '.dsh-cw-tag[data-mode="build"]{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);}',
        '.dsh-cw-steps{margin:10px 0 0;padding:0;list-style:none;font-size:12.5px;line-height:1.7;color:var(--dsw-alias-label-secondary);}',
        '.dsh-cw-step{padding:8px 0;border-top:1px dashed var(--dsw-alias-border-l1);}',
        '.dsh-cw-step:first-child{border-top:0;}',
        '.dsh-cw-step-tool{color:var(--dsw-alias-brand-primary);font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px;}',
        '.dsh-cw-copy{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:transparent;border-radius:6px;font-size:11px;padding:2px 8px;cursor:pointer;color:var(--dsw-alias-label-secondary);margin-left:8px;}',
        '.dsh-cw-copy:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}',
        '.dsh-cw-input{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-primary);border-radius:8px;padding:5px 10px;font-size:12px;min-width:280px;}',
        '.dsh-cw-lang{display:inline-flex;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;overflow:hidden;}',
        '.dsh-cw-lang-btn{appearance:none;-webkit-appearance:none;border:0;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:12px;line-height:1;padding:6px 10px;cursor:pointer;}',
        '.dsh-cw-lang-btn:hover{color:var(--dsw-alias-label-primary);background:var(--dsw-alias-bg-layer-2);}',
        '.dsh-cw-lang-btn[data-active="true"]{color:var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-2);font-weight:600;}',
        '.dsh-cw-dep{display:flex;gap:12px;align-items:flex-start;padding:10px 0;border-top:1px solid var(--dsw-alias-border-l1);}',
        '.dsh-cw-dep:first-of-type{border-top:0;padding-top:0;}',
        '.dsh-cw-dep-dot{flex:none;width:8px;height:8px;border-radius:50%;margin-top:6px;background:var(--dsw-alias-state-idle-primary);}',
        '.dsh-cw-dep-dot[data-state="ok"]{background:var(--dsw-alias-state-success-primary);}',
        '.dsh-cw-dep-dot[data-state="missing"]{background:var(--dsw-alias-state-warn-primary);}',
        '.dsh-cw-dep-dot[data-state="running"]{background:var(--dsw-alias-brand-primary);}',
        '.dsh-cw-dep-label{flex:none;width:200px;font-size:13px;}',
        '.dsh-cw-dep-detail{flex:1;font-size:12px;line-height:1.55;color:var(--dsw-alias-label-secondary);word-break:break-all;}',
      ]
      style.textContent = css.join('\n')
      document.head.appendChild(style)
    }

    function WokwiIcon(props) {
      const size = props && Number.isFinite(props.size) ? props.size : 20
      const active = Boolean(props && props.active)
      const ink = active ? 'var(--dsw-alias-brand-primary)' : 'currentColor'
      return h('svg', {
        viewBox: '0 0 64 64',
        width: size,
        height: size,
        'aria-hidden': true,
        style: { display: 'block', opacity: active ? 1 : 0.82 },
      },
      // a tiny breadboard: board, two chips and a wire
      h('rect', { x: 6, y: 18, width: 52, height: 30, rx: 4, fill: 'none', stroke: ink, strokeWidth: 3.5 }),
      h('rect', { x: 14, y: 26, width: 12, height: 14, rx: 2, fill: ink, opacity: 0.85 }),
      h('rect', { x: 36, y: 26, width: 8, height: 8, rx: 1.5, fill: 'none', stroke: ink, strokeWidth: 2.4 }),
      h('circle', { cx: 44, cy: 41, r: 2.6, fill: ink, opacity: 0.9 }),
      h('path', { d: 'M26 33h10', fill: 'none', stroke: ink, strokeWidth: 2.4, strokeLinecap: 'round' }))
    }

    // --- data hooks ---------------------------------------------------------------------------

    function useStatus() {
      const [state, setState] = React.useState({ phase: 'loading', status: null, error: null })
      const fetchStatus = React.useCallback((full) => {
        setState((prev) => ({ ...prev, phase: prev.status ? 'refreshing' : 'loading' }))
        apiJson(`${STATUS_ROUTE}${full ? '?full=1' : ''}`)
          .then((body) => setState({ phase: 'ready', status: body.status, error: null }))
          .catch((error) => setState((prev) => ({ phase: 'error', status: prev.status, error: String(error && error.message) })))
      }, [])
      React.useEffect(() => { fetchStatus(false) }, [fetchStatus])
      React.useEffect(() => {
        const timer = setInterval(() => { fetchStatus(false) }, 300_000)
        return () => clearInterval(timer)
      }, [fetchStatus])
      return { state, fetchStatus }
    }

    function useMode() {
      const [mode, setMode] = React.useState(null)
      const [pending, setPending] = React.useState(false)
      const [error, setError] = React.useState(null)
      const load = React.useCallback(() => {
        apiJson(MODE_ROUTE).then((body) => setMode(body.mode)).catch(() => { /* the status card surfaces route errors */ })
      }, [])
      React.useEffect(() => { load() }, [load])
      const choose = React.useCallback((wanted) => {
        setPending(true)
        setError(null)
        apiJson(MODE_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ mode: wanted }) })
          .then((body) => setMode(body.mode))
          .catch((e) => setError(String(e && e.message)))
          .finally(() => setPending(false))
      }, [])
      return { mode, pending, error, choose, load }
    }

    function useRecipes(lang) {
      const [state, setState] = React.useState({ phase: 'loading', recipes: null, error: null })
      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, phase: prev.recipes ? 'refreshing' : 'loading' }))
        apiJson(`${RECIPES_ROUTE}?lang=${lang}`)
          .then((body) => setState({ phase: 'ready', recipes: body.recipes || [], error: null }))
          .catch((error) => setState((prev) => ({ phase: 'error', recipes: prev.recipes, error: String(error && error.message) })))
      }, [lang])
      React.useEffect(() => { load() }, [load])
      return { state, load }
    }

    function useNotes() {
      const [state, setState] = React.useState({ phase: 'loading', knowledge: null, error: null })
      const load = React.useCallback(() => {
        setState((prev) => ({ ...prev, phase: prev.knowledge ? 'refreshing' : 'loading' }))
        apiJson(NOTES_ROUTE)
          .then((body) => setState({ phase: 'ready', knowledge: body.knowledge, error: null }))
          .catch((error) => setState((prev) => ({ phase: 'error', knowledge: prev.knowledge, error: String(error && error.message) })))
      }, [])
      React.useEffect(() => { load() }, [load])
      return { state, load }
    }

    function useEnv() {
      const [state, setState] = React.useState({ phase: 'loading', env: null, jobs: [], error: null })
      const load = React.useCallback(() => {
        apiJson(ENV_ROUTE)
          .then((body) => setState((prev) => ({ phase: 'ready', env: body, jobs: body.jobs || prev.jobs, error: null })))
          .catch((error) => setState((prev) => ({ phase: 'error', env: prev.env, jobs: prev.jobs, error: String(error && error.message) })))
      }, [])
      React.useEffect(() => { load() }, [load])
      const action = React.useCallback((payload) => apiJson(ENV_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }), [])
      return { state, load, action }
    }

    function useUpdate() {
      const [state, setState] = React.useState({ phase: 'loading', report: null, error: null })
      const load = React.useCallback((force) => {
        setState((prev) => ({ ...prev, phase: prev.report ? 'refreshing' : 'loading' }))
        apiJson(`${UPDATE_ROUTE}${force ? '?full=1' : ''}`)
          .then((body) => setState({ phase: 'ready', report: body, error: null }))
          .catch((error) => setState((prev) => ({ phase: 'error', report: prev.report, error: String(error && error.message) })))
      }, [])
      React.useEffect(() => { load(false) }, [load])
      const post = React.useCallback((payload) => apiJson(UPDATE_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      }), [])
      const restart = React.useCallback(() => apiJson(RESTART_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }), [])
      return { state, load, post, restart }
    }

    // --- cards ---------------------------------------------------------------------------------

    function LangSwitch({ lang, setLang }) {
      return h('div', { className: 'dsh-cw-lang', role: 'group', 'aria-label': 'language' },
        h('button', { className: 'dsh-cw-lang-btn', 'data-active': lang === 'zh', onClick: () => setLang('zh') }, '中文'),
        h('button', { className: 'dsh-cw-lang-btn', 'data-active': lang === 'en', onClick: () => setLang('en') }, 'English'))
    }

    function Kv({ label, value, className }) {
      return h('p', { className: 'dsh-cw-kv' },
        h('span', { className: 'dsh-cw-key' }, label),
        h('span', { className: `dsh-cw-val ${className || ''}` }, value))
    }

    function InstallCard({ s, status, envState, envAction, onDone }) {
      const [busy, setBusy] = React.useState(false)
      const [cliPath, setCliPath] = React.useState('')
      const [saved, setSaved] = React.useState(false)
      const report = status.status
      const installed = Boolean(report && report.installed)
      const runningJob = envState.jobs.find((job) => job.status === 'running')
      // Poll the env route while an install job runs; the hook owns the state, so this card only
      // asks the parent to refresh when the job leaves "running".
      React.useEffect(() => {
        if (!runningJob) return
        const timer = setInterval(() => onDone(), 3000)
        return () => clearInterval(timer)
      }, [runningJob, onDone])
      const install = () => {
        setBusy(true)
        envAction({ action: 'install' })
          .catch(() => { })
          .finally(() => setTimeout(() => { setBusy(false); onDone() }, 1500))
      }
      const savePath = () => {
        envAction({ action: 'set-cli', path: cliPath })
          .then(() => { setSaved(true); onDone() })
          .catch(() => { })
      }
      const job = envState.jobs[envState.jobs.length - 1]
      return h('section', { className: 'dsh-cw-card' },
        h('div', { className: 'dsh-cw-card-head' },
          h('h2', null, s.install.title),
          h('span', { className: installed ? 'dsh-cw-ok' : 'dsh-cw-bad' }, installed ? s.install.ok : s.install.missing)),
        installed && h('div', null,
          h(Kv, { label: s.install.version, value: report.version || '?' }),
          h(Kv, { label: s.install.binary, value: `${report.cliPath || ''} (${report.cliSource || ''})` }),
          h(Kv, { label: s.install.root, value: report.root || '' })),
        h('div', { className: 'dsh-cw-row', style: { marginTop: 10 } },
          h('button', { className: 'dsh-cw-btn dsh-cw-btn-primary', onClick: install, disabled: busy || Boolean(runningJob) }, busy || runningJob ? s.install.installing : s.install.installBtn)),
        job && h('div', null,
          h('h3', { style: { fontSize: 12, margin: '12px 0 4px', color: 'var(--dsw-alias-label-secondary)' } }, s.install.jobs),
          h('code', { className: 'dsh-cw-code' }, (job.log || []).slice(-12).join('\n') || '…'),
          job.status === 'done' && h('p', { className: 'dsh-cw-note dsh-cw-ok' }, s.install.installDone),
          job.status === 'error' && h('p', { className: 'dsh-cw-note dsh-cw-bad' }, `${s.install.installFailed} ${job.error || ''}`)),
        h('div', { style: { marginTop: 12 } },
          h('p', { className: 'dsh-cw-note', style: { margin: '0 0 6px' } }, s.install.setCliLabel),
          h('div', { className: 'dsh-cw-row' },
            h('input', { className: 'dsh-cw-input', value: cliPath, placeholder: '/usr/local/bin/craft-anything-cli', onChange: (event) => { setCliPath(event.target.value); setSaved(false) } }),
            h('button', { className: 'dsh-cw-btn', onClick: savePath, disabled: !cliPath.trim() }, s.install.setCliSave),
            saved && h('span', { className: 'dsh-cw-ok', style: { fontSize: 12 } }, s.install.setCliSaved))))
    }

    function DepRow({ state, label, detail }) {
      return h('div', { className: 'dsh-cw-dep' },
        h('span', { className: 'dsh-cw-dep-dot', 'data-state': state }),
        h('span', { className: 'dsh-cw-dep-label' }, label),
        h('span', { className: 'dsh-cw-dep-detail' }, detail))
    }

    function EnvCard({ s, status }) {
      const report = status.status
      if (!report) return null
      const deps = [
        { state: report.prerequisites.codingAgent ? 'ok' : 'missing', label: s.install.agent, detail: report.prerequisites.codingAgent || s.install.agentMissing },
        { state: report.prerequisites.chromium ? 'ok' : 'missing', label: s.install.chromium, detail: report.prerequisites.chromium || s.install.chromiumMissing },
        { state: report.prerequisites.wokwiCli ? 'ok' : 'missing', label: s.install.wokwiCli, detail: report.prerequisites.wokwiCli || s.install.wokwiCliMissing },
      ]
      return h('section', { className: 'dsh-cw-card' },
        h('div', { className: 'dsh-cw-card-head' }, h('h2', null, 'Wokwi')),
        deps.map((dep, index) => h(DepRow, { key: index, ...dep })),
        report.notes && report.notes.length > 0 && h('ul', { className: 'dsh-cw-note', style: { paddingLeft: 18 } },
          report.notes.map((note, index) => h('li', { key: index }, note))))
    }

    function ModeCard({ s, modeState }) {
      const current = modeState.mode
      return h('section', { className: 'dsh-cw-card' },
        h('div', { className: 'dsh-cw-card-head' },
          h('h2', null, s.mode.title),
          h('span', { className: 'dsh-cw-muted', style: { fontSize: 12 } }, modeState.pending ? s.mode.switching : '')),
        h('div', { className: 'dsh-cw-row' },
          h('button', { className: 'dsh-cw-btn', 'data-active': current === 'clean', onClick: () => modeState.choose('clean'), disabled: modeState.pending }, s.mode.clean),
          h('button', { className: 'dsh-cw-btn', 'data-active': current === 'deep', onClick: () => modeState.choose('deep'), disabled: modeState.pending }, s.mode.deep)),
        h('p', { className: 'dsh-cw-note' }, current === 'deep' ? s.mode.deepHint : s.mode.cleanHint),
        modeState.error && h('p', { className: 'dsh-cw-note dsh-cw-bad' }, modeState.error))
    }

    function BridgeCard({ s, status, onChanged }) {
      const [bridge, setBridge] = React.useState(null)
      const load = React.useCallback(() => {
        apiJson(BRIDGE_ROUTE).then((body) => setBridge(body)).catch(() => { })
      }, [])
      React.useEffect(() => { load() }, [load])
      const patch = (payload) => {
        apiJson(BRIDGE_ROUTE, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
          .then((body) => { setBridge(body); onChanged() })
          .catch(() => { })
      }
      if (!bridge) return null
      return h('section', { className: 'dsh-cw-card' },
        h('div', { className: 'dsh-cw-card-head' },
          h('h2', null, s.bridge.title),
          h('button', { className: 'dsh-cw-btn', onClick: () => patch({ enabled: !(bridge.bridge && bridge.bridge.enabled) }) },
            `${(bridge.bridge && bridge.bridge.enabled) ? s.bridge.on : s.bridge.off} — ${(bridge.bridge && bridge.bridge.enabled) ? s.bridge.on : s.bridge.off}`)),
        h(Kv, { label: s.bridge.tools, value: bridge.tools ? `${bridge.tools.visible} / ${bridge.tools.total}` : s.bridge.notListed }),
        h(Kv, { label: s.bridge.allow, value: (bridge.bridge && bridge.bridge.allow.length) ? bridge.bridge.allow.join(', ') : s.bridge.allowEmpty }),
        h('div', { className: 'dsh-cw-row', style: { marginTop: 8 } },
          h('button', { className: 'dsh-cw-btn', onClick: () => patch({ preset: 'wokwi' }) }, s.bridge.presetWokwi),
          h('button', { className: 'dsh-cw-btn', onClick: () => patch({ preset: 'all' }) }, s.bridge.presetAll)),
        h('p', { className: 'dsh-cw-note' }, s.bridge.hint))
    }

    function commandLineOf(step) {
      // The MCP-call form is what actually preserves session state between recipe steps; the
      // one-shot CLI form loses state, so it is not what the page copies.
      const json = step.args && Object.keys(step.args).length ? JSON.stringify(step.args) : '{}'
      return `mcp__craft__${step.tool} ${json}`
    }

    function RecipeRow({ s, recipe }) {
      const [open, setOpen] = React.useState(false)
      const [copied, setCopied] = React.useState(false)
      const copyAll = () => {
        const text = recipe.steps.map((step) => commandLineOf(step)).join('\n')
        try {
          navigator.clipboard.writeText(text).then(() => { setCopied(true); setTimeout(() => setCopied(false), 1500) }).catch(() => { })
        } catch { /* clipboard may be unavailable */ }
      }
      return h('div', { className: 'dsh-cw-recipe' },
        h('div', { className: 'dsh-cw-recipe-head', onClick: () => setOpen(!open), role: 'button', tabIndex: 0, onKeyDown: (event) => { if (event.key === 'Enter') setOpen(!open) } },
          h('span', { className: 'dsh-cw-recipe-title' }, typeof recipe.title === 'object' ? recipe.title.zh || recipe.title.en : recipe.title),
          h('span', { className: 'dsh-cw-tag', 'data-mode': recipe.mode }, `${s.recipes.mode}: ${recipe.mode}`),
          h('span', { className: 'dsh-cw-muted', style: { fontSize: 12 } }, recipe.id)),
        open && h('div', null,
          h('p', { className: 'dsh-cw-note', style: { margin: '6px 0 0' } }, typeof recipe.goal === 'object' ? recipe.goal.zh || recipe.goal.en : recipe.goal),
          h('div', { className: 'dsh-cw-row', style: { marginTop: 6 } },
            h('button', { className: 'dsh-cw-copy', onClick: copyAll }, copied ? s.recipes.copied : `${s.recipes.copy} (${recipe.steps.length})`)),
          h('h3', { style: { fontSize: 12, margin: '10px 0 0', color: 'var(--dsw-alias-label-secondary)' } }, s.recipes.steps),
          h('ol', { className: 'dsh-cw-steps' }, recipe.steps.map((step, index) =>
            h('li', { className: 'dsh-cw-step', key: index },
              h('div', null,
                h('span', { className: 'dsh-cw-step-tool' }, `${index + 1}. ${step.tool}`),
                h('span', null, ` — ${typeof step.why === 'object' ? step.why.zh || step.why.en : step.why}`),
                h('button', { className: 'dsh-cw-copy', onClick: () => { try { navigator.clipboard.writeText(commandLineOf(step)) } catch { } } }, s.recipes.copy)),
              h('code', { className: 'dsh-cw-code' }, commandLineOf(step))))),
          recipe.checks && recipe.checks.length > 0 && h('div', null,
            h('h3', { style: { fontSize: 12, margin: '10px 0 0', color: 'var(--dsw-alias-label-secondary)' } }, s.recipes.checks),
            h('ul', { className: 'dsh-cw-note', style: { paddingLeft: 18 } }, recipe.checks.map((check, index) =>
              h('li', { key: index }, typeof check === 'object' ? check.zh || check.en : check)))),
          recipe.note && h('p', { className: 'dsh-cw-note' }, typeof recipe.note === 'object' ? recipe.note.zh || recipe.note.en : recipe.note)))
    }

    function RecipesCard({ s, recipesState }) {
      return h('section', { className: 'dsh-cw-card' },
        h('div', { className: 'dsh-cw-card-head' },
          h('h2', null, s.recipes.title),
          h('button', { className: 'dsh-cw-btn', onClick: recipesState.load }, s.refresh)),
        h('p', { className: 'dsh-cw-note', style: { margin: '0 0 8px' } }, s.recipes.hint),
        recipesState.state.phase === 'error' && h('p', { className: 'dsh-cw-note dsh-cw-bad' }, `${s.recipes.loadFailed} ${recipesState.state.error}`),
        (recipesState.state.recipes || []).map((recipe) => h(RecipeRow, { key: recipe.id, s, recipe })))
    }

    function NotesCard({ s, notesState }) {
      const [open, setOpen] = React.useState(false)
      const knowledge = notesState.state.knowledge
      return h('section', { className: 'dsh-cw-card' },
        h('div', { className: 'dsh-cw-card-head' },
          h('h2', null, s.notes.title),
          h('button', { className: 'dsh-cw-btn', onClick: () => setOpen(!open) }, open ? '−' : '+')),
        h('p', { className: 'dsh-cw-note', style: { margin: '0 0 8px' } }, s.notes.hint),
        notesState.state.phase === 'error' && h('p', { className: 'dsh-cw-note dsh-cw-bad' }, `${s.notes.loadFailed} ${notesState.state.error}`),
        open && knowledge && h('div', null,
          knowledge.architecture && h('div', null,
            h('h3', { style: { fontSize: 12, margin: '10px 0 4px', color: 'var(--dsw-alias-label-secondary)' } }, knowledge.architecture.title.zh || knowledge.architecture.title.en),
            h('ol', { className: 'dsh-cw-note', style: { paddingLeft: 18 } },
              knowledge.architecture.layers.map((layer, index) => h('li', { key: index }, `${layer.zh} — ${layer.detail.zh || layer.detail.en}`)))),
          knowledge.diagramJson && h('div', null,
            h('h3', { style: { fontSize: 12, margin: '12px 0 4px', color: 'var(--dsw-alias-label-secondary)' } }, knowledge.diagramJson.title.zh || knowledge.diagramJson.title.en),
            h('code', { className: 'dsh-cw-code' }, JSON.stringify(knowledge.diagramJson.root)),
            h('code', { className: 'dsh-cw-code' }, knowledge.diagramJson.connection.tuple)),
          knowledge.repos && h('div', null,
            h('h3', { style: { fontSize: 12, margin: '12px 0 4px', color: 'var(--dsw-alias-label-secondary)' } }, 'repos'),
            h('ul', { className: 'dsh-cw-note', style: { paddingLeft: 18 } },
              knowledge.repos.map((entry, index) => h('li', { key: index }, `${entry.repo}: ${entry.what}`))))))
    }

    function UpdateCard({ s, updateState }) {
      const report = updateState.state.report
      const job = report && report.job
      const installing = job && job.status === 'running'
      const [restartNote, setRestartNote] = React.useState(null)
      const update = () => {
        updateState.post({ action: 'install' })
          .then(() => updateState.load(true))
          .catch(() => { })
      }
      const restart = () => {
        updateState.restart()
          .then((body) => setRestartNote(body && body.note ? body.note : s.update.restarting))
          .catch((error) => setRestartNote(String(error && error.message)))
      }
      if (!report) {
        return h('section', { className: 'dsh-cw-card' },
          h('div', { className: 'dsh-cw-card-head' },
            h('h2', null, s.update.title),
            h('button', { className: 'dsh-cw-btn', onClick: () => updateState.load(true) }, s.update.check)),
          updateState.state.error && h('p', { className: 'dsh-cw-note dsh-cw-bad' }, `${s.update.loadFailed} ${updateState.state.error}`))
      }
      return h('section', { className: 'dsh-cw-card' },
        h('div', { className: 'dsh-cw-card-head' },
          h('h2', null, s.update.title),
          h('button', { className: 'dsh-cw-btn', onClick: () => updateState.load(true), disabled: updateState.state.phase === 'refreshing' }, s.update.check)),
        h(Kv, { label: s.install.version, value: `${report.current.version || '?'} — ${report.hasUpdate ? s.update.hasUpdate : s.update.none}` }),
        report.latest && h(Kv, { label: s.update.latest, value: `${report.latest.tag}${report.latest.publishedAt ? ` (${report.latest.publishedAt.slice(0, 10)})` : ''}` }),
        report.devCopy && h('p', { className: 'dsh-cw-note dsh-cw-warn' }, s.update.devCopy),
        h('div', { className: 'dsh-cw-row', style: { marginTop: 8 } },
          report.hasUpdate && report.install.available && h('button', { className: 'dsh-cw-btn dsh-cw-btn-primary', onClick: update, disabled: installing }, installing ? s.update.installing : s.update.installBtn),
          job && job.result && job.result.installed && h('button', { className: 'dsh-cw-btn', onClick: restart }, s.update.restartBtn),
          report.install && report.install.command && !report.install.available && h('code', { className: 'dsh-cw-code', style: { maxWidth: '100%' } }, `${s.update.command}: ${report.install.command}`)),
        job && job.log && h('code', { className: 'dsh-cw-code' }, job.log || '…'),
        job && job.error && h('p', { className: 'dsh-cw-note dsh-cw-bad' }, job.error),
        restartNote && h('p', { className: 'dsh-cw-note dsh-cw-ok' }, restartNote),
        report.error && h('p', { className: 'dsh-cw-note dsh-cw-warn' }, `${s.update.error}: ${report.error}`))
    }

    function CraftPage() {
      const [lang, setLang] = useLang()
      const s = t(lang, STRINGS)
      const { state: status, fetchStatus } = useStatus()
      const modeState = useMode()
      const recipesState = useRecipes(lang)
      const notesState = useNotes()
      const envState = useEnv()
      const updateState = useUpdate()

      let body
      if (status.state.phase === 'loading' && !status.state.status) {
        body = h('p', { className: 'dsh-cw-note' }, s.checking)
      } else if (status.state.phase === 'error' && !status.state.status) {
        body = h('div', null,
          h('p', { className: 'dsh-cw-note dsh-cw-bad' }, `${s.couldNotRead} ${status.state.error}`),
          h('p', { className: 'dsh-cw-note' }, s.hostInactive))
      } else {
        body = h('div', null,
          h(InstallCard, { s, status, envState, envAction: envState.action, onDone: () => { fetchStatus(true); envState.load() } }),
          h(EnvCard, { s, status }),
          h(ModeCard, { s, modeState }),
          h(BridgeCard, { s, status, onChanged: () => fetchStatus(false) }),
          h(RecipesCard, { s, recipesState }),
          h(NotesCard, { s, notesState }),
          h(UpdateCard, { s, updateState }))
      }

      return h('div', { className: 'dsh-cw-page' },
        h('div', { className: 'dsh-cw-inner' },
          h('div', { className: 'dsh-cw-head' },
            h('div', { className: 'dsh-cw-mark' }, h(WokwiIcon, { size: 26, active: true })),
            h('div', { className: 'dsh-cw-head-main' },
              h('h1', { className: 'dsh-cw-title' }, s.title),
              h('p', { className: 'dsh-cw-sub' }, s.desc)),
            h('div', { className: 'dsh-cw-head-side' },
              h(LangSwitch, { lang, setLang }),
              h('button', { className: 'dsh-cw-btn', onClick: () => { fetchStatus(true); envState.load(); modeState.load(); notesState.load() } }, s.refresh))),
          body))
    }

    // --- composer chip: analysis mode ----------------------------------------------------------
    function ModeChip() {
      const [lang] = useLang()
      const s = t(lang, STRINGS)
      const { mode, pending, choose } = useMode()
      const deep = mode === 'deep'
      return h('button', {
        className: 'dsh-cw-btn',
        onClick: () => choose(deep ? 'clean' : 'deep'),
        disabled: pending,
        title: deep ? s.mode.deepHint : s.mode.cleanHint,
        style: { display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: 220 },
      },
        h(WokwiIcon, { size: 14, active: deep }),
        h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, pending ? s.mode.switching : (deep ? s.chip.deep : s.chip.clean)))
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        const slots = ctx.slots
        slots.inject('sidebar.panellist', () => slots.register({
          name: 'sidebar.panellist',
          id: PANEL_ID,
          order: 55,
          label: () => t(langStore.lang, STRINGS).title,
        }, WokwiIcon))
        slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, CraftPage))
        // One composer chip: the clean/deep mode switch (the single control the workflow needs).
        const chipDisposer = slots.inject('conversation.input.left', () => slots.register({
          name: 'conversation.input.left',
          id: `${PANEL_ID}/mode`,
          order: 85,
          label: () => 'Craft Wokwi',
        }, ModeChip))
        if (typeof ctx.effect === 'function') {
          ctx.effect(() => () => {
            try { chipDisposer?.() } catch { /* already gone */ }
          }, 'dsh-craft-wokwi: composer chip')
        }
      },
    }
  },
})
