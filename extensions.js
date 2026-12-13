// Extensões: instalação pela Chrome Web Store, popup e remoção.
// shortcut: o Electron só tem parte das APIs de extensão (sem ícone na barra nem menu de contexto);
// para mais, ver electron-chrome-extensions (conferir a licença).
const { app, dialog, WebContentsView } = require('electron')
const fs = require('node:fs')
const path = require('node:path')
const { storeId } = require('./privacy')
const { installChromeWebStore, uninstallExtension, downloadExtension } = require('electron-chrome-web-store')

const STORE = 'https://chromewebstore.google.com/category/extensions'

// testing: nos testes a pasta vem de GUARA_PICK, sem abrir o seletor
function createExtensions({ ses, getWin, getPopups, openTab, top, testing, changed, settings }) {
  let popup = null
  let openId = null
  let closed = { id: null, at: 0 }
  const icons = new Map() // id -> data: do ícone
  let installing = false
  const folder = path.join(app.getPath('userData'), 'Extensions')

  // nada é instalado sem a pessoa ver o que a extensão pode acessar
  async function beforeInstall({ localizedName, manifest }) {
    const hosts = [...(manifest.host_permissions ?? []), ...(manifest.content_scripts ?? []).flatMap((c) => c.matches ?? [])]
    const access = [...new Set([...(manifest.permissions ?? []), ...hosts])]
    const popups = getPopups()
    if (!popups) return { action: 'deny' }
    const choice = await popups.confirm({
      message: 'Instalar a extensão "' + localizedName + '"?',
      detail: (access.length ? 'Ela pede: ' + access.join(', ') + '. ' : '') + 'Extensões podem ler o que você vê nos sites; instale só as que você conhece.',
      buttons: ['Cancelar', 'Instalar']
    })
    return { action: choice === 1 ? 'allow' : 'deny' }
  }

  ses.registerPreloadScript({ type: 'service-worker', filePath: path.join(__dirname, 'ext-preload.js') })
  // pasta que sumiu (pen drive, por exemplo) continua na lista para a próxima vez
  const loadFolders = () => Promise.all(settings.extensionFolders.map((dir) =>
    ses.extensions.loadExtension(String(dir)).catch((err) => console.error('extensões:', err.message))))
  const ready = installChromeWebStore({ session: ses, beforeInstall })
    .catch((err) => console.error('extensões:', err.message))
    .then(loadFolders)

  const tell = (message, detail) => getPopups().confirm({ message, detail, buttons: ['OK'] })

  // o botão da própria loja fica travado fora do Chrome: baixa, mostra as permissões e só então ativa
  async function install(url, name) {
    const id = storeId(url)
    if (!id || installing) return
    if (ses.extensions.getExtension(id)) return tell('"' + name + '" já está instalada.', 'Ela fica no menu, em Extensões.')
    installing = true
    changed() // o botão mostra que está baixando
    try {
      const dir = await downloadExtension(id, folder)
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
      if ((await beforeInstall({ localizedName: name, manifest })).action !== 'allow') {
        return fs.rmSync(path.join(folder, id), { recursive: true, force: true })
      }
      await ses.extensions.loadExtension(dir)
      await tell('"' + name + '" foi instalada.', 'Ela fica no menu, em Extensões. Nem todas funcionam por completo no Guará.')
    } catch (err) {
      console.error('extensões:', err.message)
      fs.rmSync(path.join(folder, id), { recursive: true, force: true })
      await tell('Não foi possível instalar a extensão.', err.message)
    } finally {
      installing = false
      changed()
    }
  }

  // extensão própria: a pasta com o manifest.json é usada onde está, sem cópia
  async function addFolder() {
    const dir = testing
      ? process.env.GUARA_PICK
      : (await dialog.showOpenDialog(getWin(), { title: 'Pasta da extensão (a que tem o manifest.json)', properties: ['openDirectory'] })).filePaths[0]
    if (!dir) return
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8'))
      const name = String(manifest.name ?? path.basename(dir))
      if ((await beforeInstall({ localizedName: name, manifest })).action !== 'allow') return
      const ext = await ses.extensions.loadExtension(dir)
      if (!settings.extensionFolders.includes(dir)) settings.extensionFolders.push(dir)
      settings.save()
      await tell('"' + ext.name + '" foi adicionada.', 'Ela fica no menu, em Extensões. Se mudar os arquivos, reabra o Guará.')
    } catch (err) {
      console.error('extensões:', err.message)
      await tell('Não foi possível adicionar a extensão.', err.code === 'ENOENT' ? 'Essa pasta não tem um arquivo manifest.json.' : err.message)
    }
  }

  function closePopup() {
    if (!popup) return
    const view = popup
    popup = null
    closed = { id: openId, at: Date.now() }
    getWin()?.contentView.removeChildView(view)
    if (view.webContents && !view.webContents.isDestroyed()) view.webContents.close()
  }

  // a janelinha da extensão abre no canto, como no Chrome, e fecha ao clicar fora
  function openPopup(ext, file) {
    closePopup()
    openId = ext.id
    const win = getWin()
    const view = new WebContentsView({ webPreferences: { session: ses, enablePreferredSizeMode: true } })
    popup = view
    const place = (w, h) => {
      const max = win.getContentBounds()
      const width = Math.min(Math.max(w, 280), 640, max.width - 16)
      view.setBounds({ x: max.width - width - 8, y: top() - 4, width, height: Math.min(Math.max(h, 120), 600, max.height - top()) })
    }
    place(380, 480)
    view.setBorderRadius(12)
    win.contentView.addChildView(view)
    const wc = view.webContents
    wc.on('preferred-size-changed', (_e, size) => popup === view && place(size.width, size.height))
    wc.on('blur', () => popup === view && closePopup())
    wc.once('destroyed', () => popup === view && closePopup())
    wc.on('before-input-event', (_e, input) => input.key === 'Escape' && closePopup())
    wc.setWindowOpenHandler(({ url }) => {
      openTab(url)
      return { action: 'deny' }
    })
    wc.loadURL(ext.url + file.replace(/^\//, '')).catch(() => {})
    wc.focus()
  }

  async function remove(ext) {
    const own = settings.extensionFolders.find((dir) => path.resolve(dir) === path.resolve(ext.path))
    const detail = own ? 'Ela sai do Guará. A sua pasta não é apagada.' : 'Os dados guardados pela extensão também são apagados.'
    const choice = await getPopups().confirm({ message: 'Remover "' + ext.name + '"?', detail, buttons: ['Cancelar', 'Remover'] })
    if (choice !== 1) return
    closePopup()
    if (own) {
      // nunca passa pelo desinstalador: ele apaga arquivos
      settings.extensionFolders = settings.extensionFolders.filter((dir) => dir !== own)
      settings.save()
      return ses.extensions.removeExtension(ext.id)
    }
    await uninstallExtension(ext.id, { session: ses }).catch((err) => console.error('extensões:', err.message))
    ses.extensions.removeExtension(ext.id)
  }

  const popupOf = (ext) => (ext.manifest.action ?? ext.manifest.browser_action)?.default_popup
  const optionsOf = (ext) => ext.manifest.options_ui?.page ?? ext.manifest.options_page
  const openOptions = (ext) => openTab(ext.url + optionsOf(ext).replace(/^\//, ''))
  const actionsOf = (ext) => [
    { label: 'Abrir', icon: 'puzzle', enabled: !!popupOf(ext), click: () => openPopup(ext, popupOf(ext)) },
    { label: 'Opções', icon: 'gear', enabled: !!optionsOf(ext), click: () => openOptions(ext) },
    { label: 'Remover…', icon: 'trash', click: () => remove(ext) }
  ]

  function iconOf(ext) {
    if (icons.has(ext.id)) return icons.get(ext.id)
    const set = (ext.manifest.action ?? ext.manifest.browser_action)?.default_icon ?? ext.manifest.icons ?? {}
    const sizes = typeof set === 'string' ? [set] : Object.keys(set).sort((x, y) => x - y)
    const file = typeof set === 'string' ? set : set[sizes.find((n) => n >= 32) ?? sizes.at(-1)]
    let data = null
    try {
      const full = path.join(ext.path, String(file))
      if (file && full.startsWith(path.resolve(ext.path) + path.sep)) { // nunca fora da pasta da extensão
        const type = { '.svg': 'image/svg+xml', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' }[path.extname(full).toLowerCase()] ?? 'image/png'
        data = 'data:' + type + ';base64,' + fs.readFileSync(full).toString('base64')
      }
    } catch {} // sem ícone, a barra mostra a primeira letra
    icons.set(ext.id, data)
    return data
  }

  // o que a barra desenha ao lado do escudo
  const list = () => ses.extensions.getAllExtensions().map((ext) => ({ id: ext.id, name: ext.name, icon: iconOf(ext) }))
  for (const event of ['extension-loaded', 'extension-unloaded']) {
    ses.extensions.on(event, (_e, ext) => {
      icons.delete(ext.id)
      setImmediate(changed) // o aviso chega antes de a lista mudar
    })
  }

  function activate(id) {
    const ext = ses.extensions.getExtension(id)
    if (!ext) return
    // clicar no ícone com a janelinha aberta a fecha (o foco já saiu dela antes do clique chegar)
    if (closed.id === id && Date.now() - closed.at < 300) return
    if (popup && openId === id) return closePopup()
    if (popupOf(ext)) openPopup(ext, popupOf(ext))
    else if (optionsOf(ext)) openOptions(ext)
  }

  function contextMenu(id, x, y) {
    const ext = ses.extensions.getExtension(id)
    if (ext) getPopups().menu([{ type: 'note', label: ext.name }, ...actionsOf(ext)], { x, y })
  }

  function menuItem() {
    const all = ses.extensions.getAllExtensions()
    return {
      label: 'Extensões',
      icon: 'puzzle',
      submenu: [
        { label: 'Abrir a Chrome Web Store', icon: 'plus', click: () => openTab(STORE) },
        { label: 'Adicionar de uma pasta…', icon: 'save', click: addFolder },
        { type: 'separator' },
        ...(all.length
          ? all.map((ext) => ({ label: ext.name, icon: 'puzzle', submenu: actionsOf(ext) }))
          : [{ type: 'note', label: 'Nenhuma extensão instalada.' }])
      ]
    }
  }

  return { ready, menuItem, closePopup, install, list, activate, contextMenu, get installing() { return installing } }
}

module.exports = { createExtensions }
