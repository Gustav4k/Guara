const { app, BaseWindow, WebContentsView, Menu, ipcMain, session, dialog, clipboard, net, shell, systemPreferences } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { pathToFileURL } = require('node:url')
const { ElectronBlocker } = require('@ghostery/adblocker-electron')
const { autoUpdater } = require('electron-updater')
const { getDomain } = require('tldts')
const { cleanUrl, toHttps, fromInput, trimReferrer, storeId, translateUrl } = require('./privacy')
const { load, SEARCH } = require('./settings')
const { createPopups } = require('./popups')
const { createExtensions } = require('./extensions')

const BAR = 113
const HOME = pathToFileURL(path.join(__dirname, 'home.html')).href
const HIDDEN = !!process.env.GUARA_HIDDEN // testes: sem janela nem diálogos
// O Google recusa login em apps Electron; só nesse host o Guará se apresenta como Firefox
const GOOGLE_LOGIN = 'accounts.google.com'
const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0'
const TOR = 'socks5://127.0.0.1:9050'

const DDG = 'duckduckgo.com'
const DDG_CSS = fs.readFileSync(path.join(__dirname, 'ddg.css'), 'utf8')
  .replaceAll('LOGO', 'data:image/png;base64,' + fs.readFileSync(path.join(__dirname, 'assets', 'logo.png'), 'base64'))
// tema escuro e cores do próprio DuckDuckGo (os mesmos ajustes da tela de configurações dele)
const DDG_THEME = { ae: 'd', 7: '19130f', 8: 'd8cec6', 9: 'ff9a5c', aa: 'd9a3c7', x: 'a2978e', j: '221b17' }

const settings = load(app.getPath('userData'))
if (settings.clearOnExit) {
  settings.exitClear = ['history', 'cookies', 'cache']
  settings.clearOnExit = false
  settings.save()
}
const userFile = (name) => path.join(app.getPath('userData'), name)

// Cookies de terceiros bloqueados pelo próprio Chromium (vale para header e document.cookie)
app.commandLine.appendSwitch('test-third-party-cookie-phaseout')
app.commandLine.appendSwitch('disable-features', 'Prerender2') // sem carregar páginas por antecipação
if (settings.englishSites) app.commandLine.appendSwitch('lang', 'en-US')
app.userAgentFallback = app.userAgentFallback.replace(/ (Electron|guara|Guará)\/\S+/gi, '')

let win, ui, ses, privateSes, blocker, popups, extensions
let history = [] // {url, title}, mais recente primeiro; nada de guia privada
let favorites = []
const downloads = []
let saveTimer = null
let icons = {} // site -> logo das guias fixadas, para aparecer antes de carregar
let tabs = []
let active = null
let fullscreen = false
let total = 0 // bloqueados desde a instalação
let allowed = new Set() // sites com o escudo desligado
const upgraded = new Map() // url https -> url http original
const insecure = new Set() // hosts liberados em http (nesta sessão)
const seed = crypto.randomBytes(16).toString('hex') // muda a cada vez que o Guará abre

const hostOf = (url) => { try { return new URL(url).hostname } catch { return '' } }
// na navegação principal vale o destino; nos recursos, o site que está aberto
const siteOf = (d) => hostOf(d.resourceType === 'mainFrame' ? d.url : d.webContents?.getURL() || d.url)
const tabOf = (wc) => tabs.find((t) => t.view && t.view.webContents === wc)
const titleOf = (t) => (t.view ? t.view.webContents.getTitle() : t.title) || 'Nova guia'

// a página inicial não tem preload: o número e o buscador são escritos nela por aqui
function showHome(wc) {
  if (!wc.getURL().startsWith(HOME)) return
  wc.executeJavaScript(
    `document.getElementById('total').textContent = ${JSON.stringify(total.toLocaleString('pt-BR'))};
     document.querySelector('form').action = ${JSON.stringify(SEARCH[settings.search].url)}`
  ).catch(() => {})
}

function send() {
  if (!win || ui.webContents.isDestroyed()) return
  const t = active
  const wc = t?.view?.webContents
  const url = t?.url ?? ''
  ui.webContents.send('state', {
    tabs: tabs.map((x) => ({ id: x.id, title: titleOf(x), pinned: x.pinned, private: x.private, icon: x.url.startsWith(HOME) ? 'assets/logo.png' : x.icon })),
    active: t?.id,
    url: url.startsWith(HOME) ? '' : url,
    loading: wc?.isLoading() ?? false,
    back: wc?.navigationHistory.canGoBack() ?? false,
    forward: wc?.navigationHistory.canGoForward() ?? false,
    blocked: t?.blocked ?? 0,
    shield: !allowed.has(hostOf(url)),
    store: !!storeId(url),
    translate: !!translateUrl(url),
    installing: !!extensions?.installing,
    extensions: extensions?.list() ?? [],
    adblock: !!blocker
  })
}

function saveLists() {
  clearTimeout(saveTimer)
  saveTimer = null
  fs.writeFileSync(userFile('historico.json'), JSON.stringify(history))
  fs.writeFileSync(userFile('favoritos.json'), JSON.stringify(favorites))
}
const saveSoon = () => { saveTimer ??= setTimeout(saveLists, 2000) }

function remember(url, title) {
  if (!settings.history || !/^https?:/.test(url)) return
  history = [{ url, title: title || url, t: Date.now() }, ...history.filter((h) => h.url !== url)].slice(0, 500)
  saveSoon()
}

function savePinned() {
  const pinned = tabs.filter((t) => t.pinned && /^https?:/.test(t.url))
  settings.pinned = pinned.map((t) => t.url)
  settings.save()
  icons = Object.fromEntries(pinned.filter((t) => t.icon).map((t) => [hostOf(t.url), t.icon]))
  fs.writeFileSync(userFile('icones.json'), JSON.stringify(icons))
}

// o logo é baixado pela sessão da própria guia (mesmo proxy e bloqueios) e vai para a barra como data:
async function loadIcon(t, url) {
  try {
    let data = url?.startsWith('data:image/') ? url : null
    if (!data) {
      if (!/^https?:/.test(url)) return
      const res = await (t.private ? privateSes : ses).fetch(url)
      const type = (res.headers.get('content-type') || '').split(';')[0]
      if (!res.ok || !type.startsWith('image/')) return
      data = 'data:' + type + ';base64,' + Buffer.from(await res.arrayBuffer()).toString('base64')
    }
    if (data.length > 300000 || !tabs.includes(t)) return
    t.icon = data
    if (t.pinned) savePinned()
    send()
  } catch {} // sem logo, a guia fica só com o título
}

const SLIDE_MS = 200
let settleTimer = null

function pageBounds() {
  const { width, height } = win.getContentBounds()
  const top = fullscreen ? 0 : BAR
  return { x: 0, y: top, width, height: height - top }
}

function layout() {
  ui.setBounds({ x: 0, y: 0, width: win.getContentBounds().width, height: BAR })
  active?.view?.setBounds(pageBounds())
  popups?.layout()
  extensions?.closePopup()
}

// move a camada da página sem redimensionar (não refaz o layout do site); respeita "reduzir movimento" do Windows
function slide(view, from, to) {
  if (systemPreferences.getAnimationSettings().prefersReducedMotion) return view.setBounds(to)
  view.setBounds(from)
  view.setBounds(to, { animate: { duration: SLIDE_MS, easing: 'ease-out' } })
}

// depois da animação só a guia ativa fica visível
function settle() {
  clearTimeout(settleTimer)
  settleTimer = setTimeout(() => {
    if (win) for (const x of tabs) x.view?.setVisible(x === active)
  }, SLIDE_MS + 20)
}

function select(t) {
  if (!t) return
  const previous = active
  const changed = t !== previous
  if (changed) {
    popups?.close()
    extensions?.closePopup()
  }
  if (!t.view) wake(t)
  // trocar ou fechar a guia em tela cheia não pode deixar a barra escondida
  if (fullscreen && t !== active) { fullscreen = false; win.setFullScreen(false) }
  if (active) active.seen = Date.now()
  active = t
  showHome(t.view.webContents)
  layout()
  if (changed) {
    win.contentView.addChildView(t.view) // a que entra passa por cima
    popups?.raise()
    t.view.setVisible(true)
    const to = pageBounds()
    // guia recém-criada sobe; as outras entram pelo lado em que estão na barra
    const fresh = t.fresh
    t.fresh = false
    const side = tabs.indexOf(previous) > tabs.indexOf(t) ? -1 : 1
    if (previous) slide(t.view, fresh ? { ...to, y: to.y + 40 } : { ...to, x: side * 60 }, to)
    settle()
  }
  send()
}

function createView(t) {
  const view = new WebContentsView({ webPreferences: { session: t.private ? privateSes : ses, webgl: !settings.blockWebgl } })
  view.setBackgroundColor(t.url === HOME ? '#19130f' : '#ffffff')
  t.view = view
  const wc = view.webContents
  win.contentView.addChildView(view)

  // com proxy, o WebRTC não pode sair por fora dele
  wc.setWebRTCIPHandlingPolicy(settings.proxy ? 'disable_non_proxied_udp' : 'default_public_interface_only')
  wc.setWindowOpenHandler(({ url, disposition }) => {
    // popups de login precisam do window.opener, então ganham janela própria
    if (disposition === 'new-window') return { action: 'allow', overrideBrowserWindowOptions: { autoHideMenuBar: true, webPreferences: { webgl: !settings.blockWebgl } } }
    if (/^https?:/.test(url)) newTab(url, { private: t.private })
    return { action: 'deny' }
  })
  wc.on('did-start-navigation', (e) => {
    if (!e.isMainFrame) return
    if (!e.isSameDocument) t.blocked = 0
    if (hostOf(e.url) !== hostOf(t.url)) t.icon = null
    t.url = e.url
    send()
  })
  const navigated = (u) => { t.url = u; upgraded.delete(u); if (t.pinned) savePinned(); if (!t.private) remember(u, wc.getTitle()); send() }
  wc.on('did-navigate', (_e, u) => {
    navigated(u)
    if (hostOf(u) === DDG) wc.insertCSS(DDG_CSS, { cssOrigin: 'user' }).catch(() => {})
  })
  wc.on('did-navigate-in-page', (_e, u, isMain) => { if (isMain) navigated(u) })
  wc.on('dom-ready', () => hideElements(wc))
  wc.on('page-favicon-updated', (_e, urls) => loadIcon(t, urls[0]))
  wc.on('did-finish-load', () => showHome(wc))
  wc.on('did-fail-load', (_e, code, _desc, u, isMain) => {
    const http = upgraded.get(u)
    if (!isMain || code === -3 || !http) return // -3 = cancelado
    upgraded.delete(u)
    if (code <= -200 && code > -300) return // erro de certificado continua bloqueado
    fallbackHttp(wc, http)
  })
  for (const ev of ['page-title-updated', 'did-start-loading', 'did-stop-loading']) wc.on(ev, send)
  wc.on('page-title-updated', (_e, title) => {
    const entry = !t.private && history.find((h) => h.url === wc.getURL())
    if (entry) { entry.title = title; saveSoon() }
  })
  wc.on('enter-html-full-screen', () => { fullscreen = true; win.setFullScreen(true); layout() })
  wc.on('leave-html-full-screen', () => { fullscreen = false; win.setFullScreen(false); layout() })
  wc.on('context-menu', (_e, p) => pageMenu(t, p))
  t.onDestroyed = () => closeTab(t) // a própria página chamou window.close()
  wc.once('destroyed', t.onDestroyed)
  return wc
}

async function fallbackHttp(wc, http) {
  if (settings.httpsOnly) {
    const response = await popups.confirm({
      message: hostOf(http) + ' não oferece conexão segura (HTTPS).',
      detail: 'Em HTTP, outras pessoas na rede podem ler e alterar o que você vê e digita.',
      buttons: ['Voltar', 'Continuar em HTTP']
    })
    if (response !== 1) return
  }
  if (wc.isDestroyed()) return
  insecure.add(hostOf(http))
  wc.loadURL(http).catch(() => {})
}

let nextId = 1
function addTab(url, opts = {}) {
  const t = { id: nextId++, url, blocked: 0, pinned: false, private: false, seen: Date.now(), ...opts }
  // fixadas ficam na frente
  if (t.pinned) tabs.splice(tabs.filter((x) => x.pinned).length, 0, t)
  else tabs.push(t)
  return t
}

function newTab(url = HOME, opts = {}) {
  const t = addTab(url, opts)
  t.fresh = true
  createView(t).loadURL(url).catch(() => {})
  select(t)
  if (url === HOME) focusAddress()
}

// Economia de memória: a guia parada perde o processo e volta com o mesmo histórico
function discard(t) {
  const wc = t.view.webContents
  t.title = wc.getTitle()
  t.saved = { entries: wc.navigationHistory.getAllEntries(), index: wc.navigationHistory.getActiveIndex() }
  wc.off('destroyed', t.onDestroyed)
  win.contentView.removeChildView(t.view)
  t.view = null
  wc.close()
}

function wake(t) {
  const wc = createView(t)
  const saved = t.saved
  t.saved = null
  const done = saved?.entries.length ? wc.navigationHistory.restore(saved) : wc.loadURL(t.url)
  done.catch(() => {})
}

function discardIdle() {
  if (!settings.memorySaver || !win) return
  const limit = Date.now() - settings.discardMinutes * 60e3
  for (const t of tabs) {
    const wc = t.view?.webContents
    if (!wc || t === active || t.private || t.seen > limit) continue
    if (wc.isCurrentlyAudible() || wc.isLoading() || !/^https?:/.test(t.url)) continue
    discard(t)
  }
}

function closeTab(t = active) {
  const i = tabs.indexOf(t)
  if (i < 0 || !win) return
  tabs.splice(i, 1)
  const { view } = t
  const leaving = view && t === active && tabs.length > 0 && !systemPreferences.getAnimationSettings().prefersReducedMotion
  const drop = () => {
    if (!view || !win) return
    win.contentView.removeChildView(view)
    view.webContents?.close()
  }
  if (!leaving) drop()
  if (t.private && !tabs.some((x) => x.private)) wipe(privateSes) // fim da sessão privada
  if (t.pinned) savePinned()
  if (!tabs.length) return win.close()
  if (t === active) select(tabs[Math.min(i, tabs.length - 1)])
  else send()
  if (leaving) {
    // a que fecha desce por cima da próxima e só então é destruída
    const from = pageBounds()
    win.contentView.addChildView(view)
    popups?.raise()
    view.setVisible(true)
    slide(view, from, { ...from, y: from.y + from.height })
    setTimeout(drop, SLIDE_MS + 20)
  }
}

function togglePin(t) {
  if (t.private) return
  t.pinned = !t.pinned
  tabs.splice(tabs.indexOf(t), 1)
  tabs.splice(tabs.filter((x) => x.pinned).length, 0, t)
  savePinned()
  send()
}

function focusAddress() {
  ui.webContents.focus()
  ui.webContents.send('focus-address')
}

async function wipe(s) {
  await s.clearStorageData()
  await s.clearCache()
  await s.clearAuthCache()
  themeSearch(s)
}

const RANGES = [
  ['15m', 'Últimos 15 minutos', 15 * 60e3], ['1h', 'Última hora', 3600e3], ['24h', 'Últimas 24 horas', 86400e3],
  ['7d', 'Últimos 7 dias', 7 * 86400e3], ['4w', 'Últimas 4 semanas', 28 * 86400e3], ['all', 'Todo o período', 0]
]
const sinceOf = (range) => { const ms = RANGES.find((r) => r[0] === range)?.[2]; return ms ? Date.now() - ms : 0 }
const originsSince = (since) => [...new Set(history.filter((h) => (h.t ?? 0) >= since).map((h) => new URL(h.url).origin))]
const count = (n, one, many) => (n === 0 ? 'Nenhum' : n + ' ' + (n === 1 ? one : many))

// O Electron não apaga cookies por horário: num período, apagam-se os dados dos sites visitados nele
async function clearTypes(types, range) {
  const since = sinceOf(range)
  if (types.includes('cookies')) {
    if (!since) {
      await ses.clearStorageData()
      await ses.clearAuthCache()
    } else for (const origin of originsSince(since)) await ses.clearStorageData({ origin })
    themeSearch(ses)
  }
  if (types.includes('cache')) await ses.clearCache()
  if (types.includes('history')) {
    history = history.filter((h) => (h.t ?? 0) < since)
    if (!since) {
      for (const t of tabs) {
        t.view?.webContents.navigationHistory.clear()
        t.saved = null
      }
    }
  }
  if (types.includes('downloads')) {
    for (let i = downloads.length - 1; i >= 0; i--) if (downloads[i].getStartTime() * 1000 >= since) downloads.splice(i, 1)
  }
  if (types.includes('site')) {
    allowed.clear()
    fs.writeFileSync(userFile('allow.json'), '[]')
    settings.scriptsOff = []
    settings.hidden = {}
    settings.save()
  }
  saveLists()
  if (win) send()
}

async function clearData(tab = 'now') {
  const cookies = await ses.cookies.get({})
  const cacheSize = await ses.getCacheSize()
  const sites = new Set(cookies.map((c) => getDomain('https://' + c.domain.replace(/^\./, '')) ?? c.domain))
  const siteRules = new Set([...allowed, ...settings.scriptsOff, ...Object.keys(settings.hidden)]).size
  const ranges = RANGES.map(([id, label]) => {
    const since = sinceOf(id)
    const periodCookies = !since ? 'De ' + count(sites.size, 'site', 'sites')
      : settings.history ? count(originsSince(since).length, 'site visitado', 'sites visitados') + ' no período'
      : 'Ligue o histórico para apagar por período'
    return {
      id,
      label,
      blocked: since && !settings.history ? ['cookies'] : [],
      notes: {
        history: count(history.filter((h) => (h.t ?? 0) >= since).length, 'item', 'itens'),
        cookies: periodCookies,
        cache: (cacheSize / 1048576).toFixed(1).replace('.', ',') + ' MB (apagado inteiro)',
        downloads: count(downloads.filter((d) => d.getStartTime() * 1000 >= since).length, 'item', 'itens'),
        site: count(siteRules, 'site com ajustes', 'sites com ajustes') + ' (tudo)'
      }
    }
  })
  const result = await popups.ask('clear', { tab, ranges, exit: settings.exitClear }, null)
  if (!result) return
  const types = result.types.filter((t) => ['history', 'cookies', 'cache', 'downloads', 'site'].includes(t))
  if (result.tab === 'exit') {
    settings.exitClear = types
    return settings.save()
  }
  await clearTypes(types, result.range)
}

async function screenshot() {
  const image = await active.view.webContents.capturePage()
  const { filePath } = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('pictures'), 'guara-' + Date.now() + '.png'),
    filters: [{ name: 'Imagem PNG', extensions: ['png'] }]
  })
  if (filePath) fs.writeFileSync(filePath, image.toPNG())
}

/* ---------- ocultar elementos ---------- */

// roda dentro da página: caminho curto até o elemento clicado
function selectorAt(x, y) {
  let el = document.elementFromPoint(x, y)
  const parts = []
  while (el && el !== document.body && el !== document.documentElement && parts.length < 5) {
    if (el.id) {
      parts.unshift('#' + CSS.escape(el.id))
      break
    }
    let n = 1
    for (let s = el.previousElementSibling; s; s = s.previousElementSibling) if (s.tagName === el.tagName) n++
    parts.unshift(el.tagName.toLowerCase() + ':nth-of-type(' + n + ')')
    el = el.parentElement
  }
  return parts.join(' > ')
}

function hideElements(wc) {
  const list = settings.hidden[hostOf(wc.getURL())]
  if (Array.isArray(list) && list.length) wc.insertCSS(list.map((s) => s + '{display:none!important}').join('\n'), { cssOrigin: 'user' })
}

async function hideAt(wc, x, y) {
  const zoom = wc.getZoomFactor()
  const selector = await wc.executeJavaScript(`(${selectorAt})(${Math.round(x / zoom)}, ${Math.round(y / zoom)})`)
  if (!selector) return
  const host = hostOf(wc.getURL())
  settings.hidden[host] = [...(settings.hidden[host] ?? []), selector]
  settings.save()
  hideElements(wc)
}

function pageMenu(t, p) {
  const top = fullscreen ? 0 : BAR
  const wc = t.view.webContents
  const items = []
  if (/^https?:/.test(p.linkURL)) {
    items.push({ label: 'Abrir link em nova guia', icon: 'tab', click: () => newTab(p.linkURL, { private: t.private }) })
    items.push({ label: 'Abrir link em guia privada', icon: 'private', click: () => newTab(p.linkURL, { private: true }) })
    items.push({ label: 'Copiar link sem rastreadores', icon: 'link', click: () => clipboard.writeText(cleanUrl(p.linkURL)) })
  }
  for (const word of p.dictionarySuggestions.slice(0, 5)) items.push({ label: word, click: () => wc.replaceMisspelling(word) })
  if (p.selectionText) items.push({ label: 'Copiar', icon: 'copy', click: () => wc.copy() })
  if (p.isEditable) items.push({ label: 'Colar', icon: 'paste', click: () => wc.paste() })
  items.push({ label: 'Voltar', icon: 'back', enabled: wc.navigationHistory.canGoBack(), click: () => wc.navigationHistory.goBack() })
  items.push({ label: 'Recarregar', icon: 'reload', click: () => wc.reload() })
  if (/^https?:/.test(t.url)) items.push({ label: 'Ocultar este elemento', icon: 'hide', click: () => hideAt(wc, p.x, p.y).catch(() => {}) })
  popups.menu(items, { x: p.x, y: p.y + top })
}

function tabMenu(t, x, y) {
  if (!t) return
  popups.menu([
    { label: t.pinned ? 'Desafixar guia' : 'Fixar guia', icon: 'pin', enabled: !t.private, click: () => togglePin(t) },
    { label: 'Fechar guia', icon: 'exit', click: () => closeTab(t) }
  ], { x, y })
}

/* ---------- menu principal ---------- */

async function askRestart() {
  const response = await popups.confirm({ message: 'Essa mudança vale depois de reiniciar o Guará.', buttons: ['Depois', 'Reiniciar agora'] })
  if (response !== 1) return
  app.relaunch()
  app.quit()
}

function applyProxy() {
  const config = settings.proxy ? { mode: 'fixed_servers', proxyRules: settings.proxy } : { mode: 'system' }
  return Promise.all([ses, privateSes].map((s) => s.setProxy(config).then(() => s.closeAllConnections())))
}

async function setProxy(value) {
  settings.proxy = value
  settings.save()
  await applyProxy()
  for (const t of tabs) t.view?.webContents.setWebRTCIPHandlingPolicy(value ? 'disable_non_proxied_udp' : 'default_public_interface_only')
}

const zoomNow = () => Math.round(active.view.webContents.getZoomFactor() * 100) + '%'

function toggleFavorite() {
  const url = active.url
  if (!/^https?:/.test(url)) return
  if (favorites.some((f) => f.url === url)) favorites = favorites.filter((f) => f.url !== url)
  else favorites.unshift({ url, title: titleOf(active) })
  saveLists()
}

const zoom = (d) => {
  const wc = active.view.webContents
  wc.setZoomLevel(d === 0 ? 0 : Math.max(-5, Math.min(5, wc.getZoomLevel() + d)))
  return Math.round(wc.getZoomFactor() * 100) + '%'
}

async function savePage() {
  const wc = active.view.webContents
  const { filePath } = await dialog.showSaveDialog(win, {
    defaultPath: path.join(app.getPath('downloads'), titleOf(active).replace(/[\\/:*?"<>|]/g, ' ').slice(0, 80) + '.html'),
    filters: [{ name: 'Página da web', extensions: ['html'] }]
  })
  if (filePath) await wc.savePage(filePath, 'HTMLComplete').catch((err) => console.error('salvar:', err.message))
}

const findInPage = () => popups.find(active.view.webContents)

function mainMenu() {
  const host = hostOf(active.url)
  const web = /^https?:/.test(active.url)
  const wc = active.view.webContents
  const check = (label, key, after) => ({
    label,
    type: 'checkbox',
    checked: settings[key],
    click: () => { settings[key] = !settings[key]; settings.save(); after?.() }
  })
  const reload = () => wc.reload()
  const link = (x, icon) => ({ label: x.title, title: x.url, icon, click: () => newTab(x.url) })
  const empty = (label) => ({ type: 'note', label })
  const state = { progressing: 'baixando', completed: 'concluído', cancelled: 'cancelado', interrupted: 'interrompido' }

  popups.menu([
    { label: 'Nova guia', icon: 'tab', accelerator: 'CmdOrCtrl+T', click: () => newTab() },
    { label: 'Nova guia privada', icon: 'private', accelerator: 'CmdOrCtrl+Shift+N', click: () => newTab(HOME, { private: true }) },
    { type: 'separator' },
    {
      label: 'Histórico', icon: 'history',
      submenu: [
        check('Guardar histórico', 'history'),
        { label: 'Apagar histórico', icon: 'trash', enabled: history.length > 0, click: () => { history = []; saveLists() } },
        { type: 'separator' },
        ...(history.length ? history.slice(0, 30).map((h) => link(h, 'history')) : [empty('Nada por aqui ainda.')])
      ]
    },
    {
      label: 'Favoritos', icon: 'star',
      submenu: [
        { label: favorites.some((f) => f.url === active.url) ? 'Remover esta página' : 'Adicionar esta página', icon: 'plus', accelerator: 'CmdOrCtrl+D', enabled: web, click: toggleFavorite },
        { type: 'separator' },
        ...(favorites.length ? favorites.map((f) => link(f, 'star')) : [empty('Nenhum favorito ainda.')])
      ]
    },
    {
      label: 'Downloads', icon: 'download',
      submenu: downloads.length
        ? downloads.map((d) => ({ label: d.getFilename() + ' · ' + state[d.getState()], icon: 'download', click: () => shell.showItemInFolder(d.getSavePath()) }))
        : [empty('Nenhum download nesta sessão.')]
    },
    { label: 'Apagar dados de navegação…', icon: 'trash', click: () => clearData() },
    { label: 'Limpar dados ao sair…', icon: 'exit', click: () => clearData('exit') },
    extensions.menuItem(),
    { type: 'separator' },
    { type: 'zoom', value: zoomNow(), minus: () => zoom(-0.5), plus: () => zoom(0.5), full: () => win.setFullScreen(!win.isFullScreen()) },
    { type: 'separator' },
    { label: 'Imprimir…', icon: 'print', accelerator: 'CmdOrCtrl+P', click: () => wc.print() },
    { label: 'Localizar na página', icon: 'find', accelerator: 'CmdOrCtrl+F', click: findInPage },
    { label: 'Salvar página como…', icon: 'save', click: savePage },
    { label: 'Capturar tela', icon: 'camera', accelerator: 'CmdOrCtrl+Shift+S', click: screenshot },
    { type: 'separator' },
    {
      label: 'Neste site', icon: 'site', enabled: web,
      submenu: [
        { label: 'Bloquear anúncios e rastreadores', type: 'checkbox', checked: !allowed.has(host), click: () => actions.shield() },
        {
          label: 'Bloquear scripts', type: 'checkbox', checked: settings.scriptsOff.includes(host),
          click: () => {
            settings.scriptsOff = settings.scriptsOff.includes(host) ? settings.scriptsOff.filter((h) => h !== host) : [...settings.scriptsOff, host]
            settings.save()
            reload()
          }
        },
        { label: 'Mostrar elementos ocultos', icon: 'hide', enabled: !!settings.hidden[host], click: () => { delete settings.hidden[host]; settings.save(); reload() } }
      ]
    },
    {
      label: 'Proteções', icon: 'shield',
      submenu: [
        check('Bloqueio agressivo', 'aggressive', reload),
        check('Bloquear banners de cookies', 'cookieBanners', askRestart),
        check('Dificultar fingerprinting', 'fingerprint', reload),
        check('Somente HTTPS', 'httpsOnly'),
        check('Desativar WebGL', 'blockWebgl', askRestart),
        check('Pedir sites em inglês', 'englishSites', askRestart),
        check('Sem cache em disco', 'noDiskCache', askRestart)
      ]
    },
    {
      label: 'Configurações', icon: 'gear',
      submenu: [
        check('Economizar memória', 'memorySaver'),
        check('Corretor (dicionários do Google)', 'spellcheck', () => { for (const s of [ses, privateSes]) s.setSpellCheckerEnabled(settings.spellcheck) }),
        {
          label: 'Buscador', icon: 'find',
          submenu: Object.entries(SEARCH).map(([id, engine]) => ({
            label: engine.name, type: 'radio', checked: settings.search === id,
            click: () => { settings.search = id; settings.save(); showHome(wc) }
          }))
        },
        {
          label: 'Proxy', icon: 'link',
          submenu: [
            { label: 'Do sistema', type: 'radio', checked: !settings.proxy, click: () => setProxy('') },
            { label: 'Tor local (porta 9050)', type: 'radio', checked: settings.proxy === TOR, click: () => setProxy(TOR) },
            { label: 'Outro (editar o arquivo)', type: 'radio', checked: !!settings.proxy && settings.proxy !== TOR, click: () => shell.openPath(settings.file) }
          ]
        },
        { label: 'Meus filtros…', icon: 'shield', click: () => shell.openPath(userFile('meus-filtros.txt')) }
      ]
    },
    { label: 'Ferramentas do desenvolvedor', icon: 'code', accelerator: 'F12', click: () => wc.toggleDevTools() },
    { type: 'separator' },
    { label: 'Procurar atualizações', icon: 'reload', click: checkNow },
    { label: 'Sair', icon: 'exit', click: () => app.quit() },
    { type: 'note', label: 'Guará ' + app.getVersion() }
  ], { x: win.getContentBounds().width - 8, y: BAR - 4, right: true })
}

const actions = {
  new: () => newTab(),
  newPrivate: () => newTab(HOME, { private: true }),
  close: (id) => closeTab(tabs.find((t) => t.id === id)),
  select: (id) => select(tabs.find((t) => t.id === id)),
  tabMenu: ({ id, x, y } = {}) => tabMenu(tabs.find((t) => t.id === id), x, y),
  menu: () => (popups.mode === 'menu' ? popups.close() : mainMenu()),
  go: (text) => {
    const url = fromInput(String(text), SEARCH[settings.search].url)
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
    fs.writeFileSync(userFile('allow.json'), JSON.stringify([...allowed]))
    active.view.webContents.reload()
    send()
  },
  clear: () => clearData(),
  extension: (id) => extensions.activate(String(id)),
  extensionMenu: ({ id, x, y } = {}) => extensions.contextMenu(String(id), x, y),
  translate: () => {
    const url = translateUrl(active.url)
    if (url) active.view.webContents.loadURL(url).catch(() => {})
  },
  install: () => extensions.install(active.url, titleOf(active).replace(/ [-–] Chrome Web Store$/, '')),
  ready: send
}

function setupMenu() {
  const key = (accelerator, click) => ({ label: accelerator, accelerator, click })
  const cycle = (d) => select(tabs[(tabs.indexOf(active) + d + tabs.length) % tabs.length])
  Menu.setApplicationMenu(Menu.buildFromTemplate([{
    label: 'Guará',
    submenu: [
      key('CmdOrCtrl+T', () => newTab()),
      key('CmdOrCtrl+Shift+N', () => newTab(HOME, { private: true })),
      key('CmdOrCtrl+Shift+S', screenshot),
      key('CmdOrCtrl+W', () => closeTab()),
      key('CmdOrCtrl+F', findInPage),
      key('CmdOrCtrl+P', () => active.view.webContents.print()),
      key('CmdOrCtrl+D', toggleFavorite),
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

/* ---------- privacidade ---------- */

function themeSearch(s) {
  const expirationDate = Date.now() / 1000 + 365 * 86400
  for (const [name, value] of Object.entries(DDG_THEME)) {
    s.cookies.set({ url: 'https://' + DDG, name, value, secure: true, expirationDate }).catch((err) => console.error('tema:', err.message))
  }
}

function setupSession(s) {
  themeSearch(s)
  s.on('will-download', (_e, item) => {
    downloads.unshift(item)
    downloads.length = Math.min(downloads.length, 30)
  })
  s.setSpellCheckerEnabled(settings.spellcheck)
  if (settings.englishSites) s.setUserAgent(app.userAgentFallback, 'en-US,en')
  const ok = new Set(['fullscreen', 'pointerLock', 'clipboard-sanitized-write'])
  s.setPermissionRequestHandler((_wc, perm, cb) => cb(ok.has(perm)))
  s.setPermissionCheckHandler((_wc, perm) => ok.has(perm))
  s.registerPreloadScript({ type: 'frame', filePath: path.join(__dirname, 'page-preload.js') })

  if (blocker) {
    // o adblocker registra os mesmos canais a cada sessão
    ipcMain.removeHandler('@ghostery/adblocker/inject-cosmetic-filters')
    ipcMain.removeHandler('@ghostery/adblocker/is-mutation-observer-enabled')
    blocker.enableBlockingInSession(s)
  }

  // O Electron aceita um ouvinte por evento: estes substituem os do adblocker e chamam os dele
  s.webRequest.onBeforeSendHeaders((d, cb) => {
    const h = d.requestHeaders
    h.DNT = '1'
    h['Sec-GPC'] = '1'
    const key = Object.keys(h).find((k) => k.toLowerCase() === 'referer')
    const short = key && trimReferrer(h[key], d.url)
    if (short) h[key] = short
    if (hostOf(d.url) === GOOGLE_LOGIN) {
      for (const k of Object.keys(h)) if (/^sec-ch-ua|^user-agent$/i.test(k)) delete h[k]
      h['User-Agent'] = FIREFOX_UA
    }
    cb({ requestHeaders: h })
  })
  s.webRequest.onHeadersReceived((d, cb) => {
    const site = siteOf(d)
    const finish = (res) => {
      if (d.resourceType !== 'mainFrame' && d.resourceType !== 'subFrame') return cb(res)
      const headers = { ...(res.responseHeaders ?? d.responseHeaders) }
      headers['X-DNS-Prefetch-Control'] = ['off']
      if (settings.scriptsOff.includes(site)) {
        const csp = Object.keys(headers).find((k) => k.toLowerCase() === 'content-security-policy') ?? 'Content-Security-Policy'
        headers[csp] = [...(headers[csp] ?? []), "script-src 'none'"]
      }
      cb({ ...res, responseHeaders: headers })
    }
    if (!blocker || allowed.has(site)) return finish({})
    blocker.onHeadersReceived(d, finish)
  })
  s.webRequest.onBeforeRequest((d, cb) => {
    if (d.resourceType === 'mainFrame') {
      if (d.method === 'GET' && /^https?:/.test(d.url)) {
        let url = cleanUrl(d.url)
        const https = insecure.has(hostOf(url)) ? null : toHttps(url)
        if (https) { upgraded.set(https, url); url = https }
        if (url !== d.url) return cb({ redirectURL: url })
      }
      return cb({})
    }
    const site = siteOf(d)
    if (!/^(https?|wss?):/.test(d.url) || allowed.has(site)) return cb({})
    const count = (res) => {
      if (res.cancel || res.redirectURL) {
        total++
        const t = tabOf(d.webContents)
        if (t) { t.blocked++; if (t === active) send() }
      }
      cb(res)
    }
    // o login do Google usa um quadro de outro domínio; não entra no modo agressivo
    if (settings.aggressive && d.resourceType === 'subFrame' && getDomain(d.url) !== getDomain(d.webContents?.getURL() || d.url) && hostOf(d.url) !== GOOGLE_LOGIN) return count({ cancel: true })
    if (!blocker) return cb({})
    blocker.onBeforeRequest(d, count)
  })
}

async function loadBlocker() {
  const cache = userFile(settings.cookieBanners ? 'filtros-completos.bin' : 'filtros.bin')
  const fetchLists = (caching) =>
    ElectronBlocker[settings.cookieBanners ? 'fromPrebuiltFull' : 'fromPrebuiltAdsAndTracking'](net.fetch, caching)
  // listas com mais de 3 dias são baixadas de novo; sem rede, usa a cópia antiga
  const fresh = fs.existsSync(cache) && Date.now() - fs.statSync(cache).mtimeMs < 3 * 864e5
  const read = () => fs.promises.readFile(cache)
  try {
    if (fresh) blocker = await fetchLists({ path: cache, read, write: fs.promises.writeFile })
    else {
      blocker = await fetchLists()
      await fs.promises.writeFile(cache, blocker.serialize())
    }
  } catch (err) {
    console.error('adblock:', err.message)
    try { blocker = ElectronBlocker.deserialize(await read()) } catch { return }
  }

  // filtros da pessoa, por cima das listas
  const mine = userFile('meus-filtros.txt')
  if (!fs.existsSync(mine)) fs.writeFileSync(mine, '! Um filtro por linha, na sintaxe do uBlock Origin.\n! Exemplo: ||anuncios.exemplo.com^\n! Vale depois de reiniciar o Guará.\n')
  const added = fs.readFileSync(mine, 'utf8').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('!'))
  if (added.length) blocker.updateFromDiff({ added })

  const inject = blocker.onInjectCosmeticFilters
  blocker.onInjectCosmeticFilters = (e, url, msg) => (allowed.has(hostOf(e.sender.getURL())) ? undefined : inject(e, url, msg))
}

// Versão nova no GitHub: baixa em segundo plano, instala por cima e mantém os dados
let announced = '' // cada versão é avisada uma vez só
function checkUpdates() {
  if (!app.isPackaged) return
  autoUpdater.autoInstallOnAppQuit = !HIDDEN
  autoUpdater.on('error', (err) => console.error('atualização:', err.message)) // sem rede: tenta depois
  autoUpdater.on('update-downloaded', async ({ version }) => {
    if (version === announced) return
    announced = version
    console.log('atualização baixada:', version)
    if (!win) return
    const response = await popups.confirm({
      message: 'A versão ' + version + ' do Guará está pronta.',
      detail: 'Reinicie para atualizar. Se preferir depois, ela é instalada quando você fechar o Guará.',
      buttons: ['Depois', 'Reiniciar agora']
    })
    if (response === 1) autoUpdater.quitAndInstall(true, true)
  })
  const check = () => autoUpdater.checkForUpdates().catch(() => {})
  check()
  setInterval(check, 60e3) // uma versão nova aparece em até 1 minuto
}

// pelo menu: responde sempre, mesmo quando não há nada novo
async function checkNow() {
  const say = (message, detail) => popups.confirm({ message, detail, buttons: ['OK'] })
  const version = 'Você usa a versão ' + app.getVersion() + '.'
  if (!app.isPackaged) return say('Só o Guará instalado se atualiza.', version)
  try {
    announced = '' // quem escolheu "Depois" vê o aviso de novo
    const result = await autoUpdater.checkForUpdates()
    if (!result?.isUpdateAvailable) return say('O Guará está atualizado.', version)
    say('Baixando a versão ' + result.updateInfo.version + '…', 'Você recebe um aviso quando ela estiver pronta.')
  } catch {
    say('Não foi possível procurar atualizações.', 'Confira a internet e tente de novo. ' + version)
  }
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

  ipcMain.on('fingerprint-seed', (e, host) => {
    const top = hostOf(e.sender.getURL()) || String(host)
    const off = !settings.fingerprint || allowed.has(top) || host === GOOGLE_LOGIN
    // uma semente por site e por execução
    e.returnValue = off ? 0 : crypto.createHash('sha256').update(seed + top).digest().readUInt32BE() || 1
  })
  // o que o servidor vê no login do Google tem de bater com o que o JavaScript vê
  ipcMain.on('is-google-login', (e, host) => { e.returnValue = host === GOOGLE_LOGIN && FIREFOX_UA })

  let cleaned = false
  app.on('before-quit', (e) => {
    fs.writeFileSync(userFile('total.json'), JSON.stringify(total))
    saveLists()
    if (!settings.exitClear.length || cleaned || !ses) return
    e.preventDefault() // apaga antes de sair
    cleaned = true
    clearTypes(settings.exitClear, 'all').catch((err) => console.error('limpeza:', err.message)).finally(() => app.quit())
  })

  app.whenReady().then(async () => {
    try { allowed = new Set(JSON.parse(fs.readFileSync(userFile('allow.json')))) } catch {}
    try { total = Number(JSON.parse(fs.readFileSync(userFile('total.json')))) || 0 } catch {}
    const list = (name) => { try { const v = JSON.parse(fs.readFileSync(userFile(name))); return Array.isArray(v) ? v.filter((x) => /^https?:/.test(x?.url)) : [] } catch { return [] } }
    history = list('historico.json')
    try { icons = JSON.parse(fs.readFileSync(userFile('icones.json'))) ?? {} } catch {}
    favorites = list('favoritos.json')
    // DNS criptografado; cai para o DNS do sistema se a rede bloquear
    app.configureHostResolver({ secureDnsMode: 'automatic', secureDnsServers: ['https://dns.quad9.net/dns-query'] })
    ses = session.fromPartition('persist:web', { cache: !settings.noDiskCache })
    privateSes = session.fromPartition('private', { cache: false }) // só na memória
    await loadBlocker() // antes da primeira guia, para nada passar sem filtro
    setupSession(ses)
    setupSession(privateSes)
    await applyProxy().catch((err) => console.error('proxy:', err.message))
    extensions = createExtensions({ ses, getWin: () => win, getPopups: () => popups, openTab: (url) => newTab(url), top: () => BAR, testing: HIDDEN, changed: send, settings })
    await extensions.ready

    win = new BaseWindow({ show: !HIDDEN, titleBarStyle: 'hidden', titleBarOverlay: { color: '#19130f', symbolColor: '#f6eee6', height: 54 }, width: 1360, height: 800, icon: path.join(__dirname, 'assets', 'icon.ico'), minWidth: 500, minHeight: 300, title: 'Guará', backgroundColor: '#19130f' })
    ui = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'preload.js') } })
    win.contentView.addChildView(ui)
    win.setMenuBarVisibility(false)
    win.on('resize', layout)
    win.on('app-command', (_e, command) => {
      const nav = active?.view?.webContents.navigationHistory
      if (command === 'browser-backward' && nav?.canGoBack()) nav.goBack()
      if (command === 'browser-forward' && nav?.canGoForward()) nav.goForward()
    })
    win.on('closed', () => { win = null; app.quit() })
    ipcMain.on('ui', (e, name, arg) => {
      if (e.sender === ui.webContents && Object.hasOwn(actions, name)) actions[name](arg)
    })
    popups = createPopups(() => win, () => (fullscreen ? 0 : BAR))
    win.on('blur', () => { if (popups.mode === 'menu') popups.close() })
    setupMenu()
    await ui.webContents.loadFile(path.join(__dirname, 'ui.html'))
    // fixadas voltam suspensas: só carregam quando abertas
    for (const url of settings.pinned) if (/^https?:/.test(url)) addTab(url, { pinned: true, title: hostOf(url), icon: icons[hostOf(url)] })
    newTab(argUrl(process.argv))
    setInterval(discardIdle, Math.min(60e3, settings.discardMinutes * 30e3))
    checkUpdates()
  })
}
