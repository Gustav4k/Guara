const { app, BaseWindow, WebContentsView, Menu, ipcMain, session, dialog, clipboard, net } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { pathToFileURL } = require('node:url')
const { ElectronBlocker } = require('@ghostery/adblocker-electron')
const { autoUpdater } = require('electron-updater')
const { cleanUrl, toHttps, fromInput } = require('./privacy')

const BAR = 113
const HOME = pathToFileURL(path.join(__dirname, 'home.html')).href

// Cookies de terceiros bloqueados pelo próprio Chromium (vale para header e document.cookie)
app.commandLine.appendSwitch('test-third-party-cookie-phaseout')
app.userAgentFallback = app.userAgentFallback.replace(/ (Electron|guara|Guará)\/\S+/gi, '')

let win, ui, ses, blocker
let tabs = []
let active = null
let fullscreen = false
let total = 0 // bloqueados desde a instalação
const totalFile = () => path.join(app.getPath('userData'), 'total.json')
let allowed = new Set() // sites com o escudo desligado
const allowFile = () => path.join(app.getPath('userData'), 'allow.json')
const upgraded = new Map() // url https -> url http original, para voltar se o site não tiver HTTPS
const insecure = new Set() // hosts que só funcionam em http (nesta sessão)

const hostOf = (url) => { try { return new URL(url).hostname } catch { return '' } }
const shieldOff = (wc) => !!wc && allowed.has(hostOf(wc.getURL()))
const tabOf = (wc) => tabs.find((t) => t.view.webContents === wc)

// a página inicial não tem preload: o número é escrito nela por aqui
function showTotal(wc) {
  if (!wc.getURL().startsWith(HOME)) return
  wc.executeJavaScript(`document.getElementById('total').textContent = '${total.toLocaleString('pt-BR')}'`).catch(() => {})
}

function send() {
  if (!win || ui.webContents.isDestroyed()) return
  const t = active
  const wc = t?.view.webContents
  const url = t?.url ?? ''
  ui.webContents.send('state', {
    tabs: tabs.map((x) => ({ id: x.id, title: x.view.webContents.getTitle() || 'Nova guia' })),
    active: t?.id,
    url: url.startsWith(HOME) ? '' : url,
    loading: wc?.isLoading() ?? false,
    back: wc?.navigationHistory.canGoBack() ?? false,
    forward: wc?.navigationHistory.canGoForward() ?? false,
    blocked: t?.blocked ?? 0,
    shield: !allowed.has(hostOf(url)),
    adblock: !!blocker
  })
}

function layout() {
  const { width, height } = win.getContentBounds()
  ui.setBounds({ x: 0, y: 0, width, height: BAR })
  const top = fullscreen ? 0 : BAR
  active?.view.setBounds({ x: 0, y: top, width, height: height - top })
}

function select(t) {
  if (!t) return
  showTotal(t.view.webContents)
  // trocar ou fechar a guia em tela cheia não pode deixar a barra escondida
  if (fullscreen && t !== active) { fullscreen = false; win.setFullScreen(false) }
  active = t
  for (const x of tabs) x.view.setVisible(x === t)
  layout()
  send()
}

let nextId = 1
function newTab(url = HOME) {
  const view = new WebContentsView({ webPreferences: { session: ses } })
  view.setBackgroundColor(url === HOME ? '#19130f' : '#ffffff')
  const t = { id: nextId++, view, url, blocked: 0 }
  const wc = view.webContents
  tabs.push(t)
  win.contentView.addChildView(view)

  wc.setWebRTCIPHandlingPolicy('default_public_interface_only') // não vaza IP local/VPN
  wc.setWindowOpenHandler(({ url, disposition }) => {
    // popups de login precisam do window.opener, então ganham janela própria
    if (disposition === 'new-window') return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true } }
    if (/^https?:/.test(url)) newTab(url)
    return { action: 'deny' }
  })
  wc.on('did-start-navigation', (e) => {
    if (!e.isMainFrame) return
    if (!e.isSameDocument) t.blocked = 0
    t.url = e.url
    send()
  })
  wc.on('did-navigate', (_e, u) => { t.url = u; upgraded.delete(u); send() })
  wc.on('did-finish-load', () => showTotal(wc))
  wc.on('did-navigate-in-page', (_e, u, isMain) => { if (isMain) { t.url = u; send() } })
  wc.on('did-fail-load', (_e, code, _desc, u, isMain) => {
    const http = upgraded.get(u)
    if (!isMain || code === -3 || !http) return // -3 = cancelado
    upgraded.delete(u)
    // shortcut: volta para http sozinho (como o modo padrão do Brave); erro de certificado continua bloqueado
    if (code <= -200 && code > -300) return
    insecure.add(hostOf(http))
    wc.loadURL(http).catch(() => {})
  })
  for (const ev of ['page-title-updated', 'did-start-loading', 'did-stop-loading']) wc.on(ev, send)
  wc.on('enter-html-full-screen', () => { fullscreen = true; win.setFullScreen(true); layout() })
  wc.on('leave-html-full-screen', () => { fullscreen = false; win.setFullScreen(false); layout() })
  wc.on('context-menu', (_e, p) => {
    const items = []
    if (/^https?:/.test(p.linkURL)) {
      items.push({ label: 'Abrir link em nova guia', click: () => newTab(p.linkURL) })
      items.push({ label: 'Copiar link sem rastreadores', click: () => clipboard.writeText(cleanUrl(p.linkURL)) })
    }
    if (p.selectionText) items.push({ label: 'Copiar', role: 'copy' })
    if (p.isEditable) items.push({ label: 'Colar', role: 'paste' })
    items.push({ label: 'Voltar', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() })
    items.push({ label: 'Recarregar', click: () => wc.reload() })
    Menu.buildFromTemplate(items).popup()
  })

  wc.once('destroyed', () => closeTab(t)) // a própria página chamou window.close()

  wc.loadURL(url).catch(() => {})
  select(t)
  if (url === HOME) focusAddress()
}

function closeTab(t = active) {
  const i = tabs.indexOf(t)
  if (i < 0 || !win) return
  tabs.splice(i, 1)
  win.contentView.removeChildView(t.view)
  t.view.webContents?.close()
  if (!tabs.length) return win.close()
  if (t === active) select(tabs[Math.min(i, tabs.length - 1)])
  else send()
}

function focusAddress() {
  ui.webContents.focus()
  ui.webContents.send('focus-address')
}

async function clearData() {
  const { response } = await dialog.showMessageBox(win, {
    type: 'warning',
    message: 'Apagar cookies, cache e dados de sites?',
    detail: 'Você será desconectado dos sites.',
    buttons: ['Cancelar', 'Apagar'],
    defaultId: 0,
    cancelId: 0
  })
  if (response !== 1) return
  await ses.clearStorageData()
  await ses.clearCache()
  await ses.clearAuthCache()
  for (const t of tabs) t.view.webContents.navigationHistory.clear()
  send()
}

const actions = {
  new: () => newTab(),
  close: (id) => closeTab(tabs.find((t) => t.id === id)),
  select: (id) => select(tabs.find((t) => t.id === id)),
  go: (text) => {
    const url = fromInput(String(text))
    if (!url) return
    active.view.webContents.loadURL(url).catch(() => {})
    active.view.webContents.focus()
  },
  back: () => active.view.webContents.navigationHistory.goBack(),
  forward: () => active.view.webContents.navigationHistory.goForward(),
  reload: () => (active.view.webContents.isLoading() ? active.view.webContents.stop() : active.view.webContents.reload()),
  shield: () => {
    const host = hostOf(active.url)
    if (!host) return
    if (!allowed.delete(host)) allowed.add(host)
    fs.writeFileSync(allowFile(), JSON.stringify([...allowed]))
    active.view.webContents.reload()
    send()
  },
  clear: clearData,
  ready: send
}

function setupMenu() {
  const key = (accelerator, click) => ({ label: accelerator, accelerator, click })
  const zoom = (d) => { const wc = active.view.webContents; wc.setZoomLevel(d === 0 ? 0 : wc.getZoomLevel() + d) }
  const cycle = (d) => select(tabs[(tabs.indexOf(active) + d + tabs.length) % tabs.length])
  Menu.setApplicationMenu(Menu.buildFromTemplate([{
    label: 'Guará',
    submenu: [
      key('CmdOrCtrl+T', () => newTab()),
      key('CmdOrCtrl+W', () => closeTab()),
      key('CmdOrCtrl+L', focusAddress),
      key('CmdOrCtrl+R', () => active.view.webContents.reload()),
      key('F5', () => active.view.webContents.reload()),
      key('Alt+Left', actions.back),
      key('Alt+Right', actions.forward),
      key('Ctrl+Tab', () => cycle(1)),
      key('Ctrl+Shift+Tab', () => cycle(-1)),
      key('CmdOrCtrl+Plus', () => zoom(0.5)),
      key('CmdOrCtrl+=', () => zoom(0.5)),
      key('CmdOrCtrl+-', () => zoom(-0.5)),
      key('CmdOrCtrl+0', () => zoom(0)),
      key('F12', () => active.view.webContents.toggleDevTools())
    ]
  }, { role: 'editMenu' }]))
}

function setupPrivacy() {
  ses.setSpellCheckerEnabled(false) // o corretor baixa dicionários do Google
  const ok = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write'])
  ses.setPermissionRequestHandler((_wc, perm, cb) => cb(ok.has(perm)))
  ses.setPermissionCheckHandler((_wc, perm) => ok.has(perm))
  ses.webRequest.onBeforeSendHeaders((d, cb) => {
    d.requestHeaders.DNT = '1'
    d.requestHeaders['Sec-GPC'] = '1'
    cb({ requestHeaders: d.requestHeaders })
  })
  // O Electron aceita um ouvinte por evento: este substitui o do adblocker e chama o dele no final
  ses.webRequest.onBeforeRequest((d, cb) => {
    if (d.resourceType === 'mainFrame') {
      if (d.method === 'GET' && /^https?:/.test(d.url)) {
        let url = cleanUrl(d.url)
        const https = insecure.has(hostOf(url)) ? null : toHttps(url)
        if (https) { upgraded.set(https, url); url = https }
        if (url !== d.url) return cb({ redirectURL: url })
      }
      return cb({})
    }
    if (!blocker || !/^(https?|wss?):/.test(d.url) || shieldOff(d.webContents)) return cb({})
    blocker.onBeforeRequest(d, (res) => {
      const t = tabOf(d.webContents)
      if (res.cancel || res.redirectURL) {
        total++
        if (t) { t.blocked++; if (t === active) send() }
      }
      cb(res)
    })
  })
}

async function loadBlocker() {
  const cache = path.join(app.getPath('userData'), 'filtros.bin')
  // listas com mais de 3 dias são baixadas de novo; sem rede, usa a cópia antiga
  const fresh = fs.existsSync(cache) && Date.now() - fs.statSync(cache).mtimeMs < 3 * 864e5
  const read = () => fs.promises.readFile(cache)
  try {
    if (fresh) blocker = await ElectronBlocker.fromPrebuiltAdsAndTracking(net.fetch, { path: cache, read, write: fs.promises.writeFile })
    else {
      blocker = await ElectronBlocker.fromPrebuiltAdsAndTracking(net.fetch)
      await fs.promises.writeFile(cache, blocker.serialize())
    }
  } catch (err) {
    console.error('adblock:', err.message)
    try { blocker = ElectronBlocker.deserialize(await read()) } catch { return }
  }
  const inject = blocker.onInjectCosmeticFilters
  blocker.onInjectCosmeticFilters = (e, url, msg) => (allowed.has(hostOf(e.sender.getURL())) ? undefined : inject(e, url, msg))
  const headers = blocker.onHeadersReceived
  blocker.onHeadersReceived = (d, cb) => (shieldOff(d.webContents) ? cb({}) : headers(d, cb))
  blocker.enableBlockingInSession(ses)
  setupPrivacy() // reassume o onBeforeRequest
}

// Versão nova no GitHub: baixa em segundo plano, instala por cima e mantém os dados
function checkUpdates() {
  if (!app.isPackaged) return
  autoUpdater.autoInstallOnAppQuit = !process.env.GUARA_HIDDEN
  autoUpdater.on('error', (err) => console.error('atualização:', err.message)) // sem rede: tenta depois
  autoUpdater.once('update-downloaded', async ({ version }) => {
    console.log('atualização baixada:', version)
    if (!win || process.env.GUARA_HIDDEN) return
    const { response } = await dialog.showMessageBox(win, {
      type: 'info',
      title: 'Atualização do Guará',
      message: 'A versão ' + version + ' está pronta.',
      detail: 'Reinicie para atualizar. Se preferir depois, ela é instalada quando você fechar o Guará.',
      buttons: ['Reiniciar agora', 'Depois'],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    })
    if (response === 0) autoUpdater.quitAndInstall(true, true)
  })
  const check = () => autoUpdater.checkForUpdates().catch(() => {})
  check()
  setInterval(check, 4 * 3600e3)
}

const argUrl = (argv) => argv.slice(1).find((a) => /^https?:\/\//.test(a))

if (!app.requestSingleInstanceLock()) app.quit()
else {
  app.on('second-instance', (_e, argv) => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.focus()
    if (argUrl(argv)) newTab(argUrl(argv))
  })

  app.whenReady().then(async () => {
    try { allowed = new Set(JSON.parse(fs.readFileSync(allowFile()))) } catch {}
    try { total = Number(JSON.parse(fs.readFileSync(totalFile()))) || 0 } catch {}
    app.on('before-quit', () => fs.writeFileSync(totalFile(), JSON.stringify(total)))
    // DNS criptografado; cai para o DNS do sistema se a rede bloquear
    app.configureHostResolver({ secureDnsMode: 'automatic', secureDnsServers: ['https://dns.quad9.net/dns-query'] })
    ses = session.fromPartition('persist:web')
    setupPrivacy()
    await loadBlocker() // antes da primeira guia, para nada passar sem filtro

    // GUARA_HIDDEN=1: testes rodam sem abrir janela na tela
    win = new BaseWindow({ show: !process.env.GUARA_HIDDEN, titleBarStyle: 'hidden', titleBarOverlay: { color: '#19130f', symbolColor: '#f6eee6', height: 54 }, width: 1360, height: 800, icon: path.join(__dirname, 'assets', 'icon.ico'), minWidth: 500, minHeight: 300, title: 'Guará', backgroundColor: '#19130f' })
    ui = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'preload.js') } })
    win.contentView.addChildView(ui)
    win.setMenuBarVisibility(false)
    win.on('resize', layout)
    win.on('closed', () => { win = null; app.quit() })
    ipcMain.on('ui', (e, name, arg) => {
      if (e.sender === ui.webContents && Object.hasOwn(actions, name)) actions[name](arg)
    })
    setupMenu()
    await ui.webContents.loadFile(path.join(__dirname, 'ui.html'))
    newTab(argUrl(process.argv))
    checkUpdates()
  })
}
