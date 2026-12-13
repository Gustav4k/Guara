// Menus, avisos e barra de busca do Guará: uma camada transparente por cima da janela.
const { WebContentsView, ipcMain } = require('electron')
const path = require('node:path')

// getWin: janela atual; barHeight: altura ocupada pela barra (0 em tela cheia)
function createPopups(getWin, barHeight) {
  const view = new WebContentsView({ webPreferences: { preload: path.join(__dirname, 'popup-preload.js') } })
  view.setBackgroundColor('#00000000')
  view.setVisible(false)
  const wc = view.webContents
  const ready = wc.loadFile(path.join(__dirname, 'popup.html'))

  let mode = null // 'menu' | 'dialog' | 'find'
  let handlers = [] // id -> função do item
  let answer = null // resolve do aviso aberto
  let onCancel = null
  let findTarget = null
  let lastText = ''
  let hideTimer = null

  const layout = () => {
    const win = getWin()
    if (!win || !mode) return
    const { width, height } = win.getContentBounds()
    // a busca ocupa só a própria caixa, para a página continuar clicável
    view.setBounds(mode === 'find' ? { x: Math.max(0, width - 392), y: barHeight(), width: Math.min(392, width), height: 68 } : { x: 0, y: 0, width, height })
  }

  async function show(nextMode, data) {
    close()
    await ready
    const win = getWin()
    if (!win) return
    clearTimeout(hideTimer)
    mode = nextMode
    win.contentView.addChildView(view) // readicionar traz para a frente
    layout()
    view.setVisible(true)
    wc.focus()
    wc.send('show', { mode, ...data })
  }

  function close() {
    if (!mode) return
    if (mode === 'find' && findTarget && !findTarget.isDestroyed()) {
      findTarget.off('found-in-page', onFound)
      findTarget.stopFindInPage('clearSelection')
    }
    findTarget = null
    mode = null
    handlers = []
    // some só depois da animação de saída
    wc.send('show', { mode: null })
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => view.setVisible(false), 140)
    if (answer) {
      const resolve = answer
      answer = null
      resolve(onCancel)
    }
  }

  // mesmo formato do Menu do Electron (label, type, checked, enabled, submenu, click)
  const serialize = (items) => items.map((item) => {
    const { click, submenu, minus, plus, full, ...data } = item
    const id = (fn) => handlers.push(fn) - 1
    if (click) data.id = id(click)
    if (submenu) data.submenu = serialize(submenu)
    if (item.type === 'zoom') Object.assign(data, { minus: id(minus), plus: id(plus), full: id(full) })
    return data
  })

  function menu(items, { x, y, right = false } = {}) {
    close() // zera os itens do menu anterior
    return show('menu', { items: serialize(items), x, y, right })
  }

  // abre um aviso e devolve a resposta; fechar de qualquer jeito vale como cancelValue
  async function ask(kind, data, cancelValue) {
    await show(kind, data)
    if (!mode) return cancelValue
    onCancel = cancelValue
    return new Promise((resolve) => { answer = resolve })
  }

  // devolve o índice do botão escolhido
  const confirm = ({ message, detail = '', buttons, cancel = 0, primary = buttons.length - 1 }) =>
    ask('dialog', { message, detail, buttons, cancel, primary }, cancel)

  const onFound = (_e, result) => wc.send('found', { current: result.activeMatchOrdinal, total: result.matches })

  async function find(target) {
    await show('find', {})
    findTarget = target
    lastText = ''
    target.on('found-in-page', onFound)
  }

  const fromPopup = (e) => e.sender === wc
  ipcMain.on('popup-close', (e) => fromPopup(e) && close())
  ipcMain.on('popup-pick', (e, id, keepOpen) => {
    const fn = fromPopup(e) && mode === 'menu' && handlers[id]
    if (!fn) return
    if (!keepOpen) close()
    const value = fn()
    if (keepOpen && typeof value === 'string') wc.send('zoom', value)
  })
  ipcMain.on('popup-answer', (e, value) => {
    if (!fromPopup(e) || (mode !== 'dialog' && mode !== 'clear') || !answer) return
    const resolve = answer
    answer = null
    close()
    resolve(value)
  })
  ipcMain.on('popup-find', (e, text, forward) => {
    if (!fromPopup(e) || !findTarget || findTarget.isDestroyed()) return
    if (!text) {
      findTarget.stopFindInPage('clearSelection')
      lastText = ''
      return wc.send('found', { current: 0, total: 0 })
    }
    findTarget.findInPage(String(text), { forward: forward !== false, findNext: text !== lastText })
    lastText = text
  })

  // uma guia que entra não pode cobrir o menu aberto ou ainda fechando
  const raise = () => { if (view.getVisible()) getWin()?.contentView.addChildView(view) }

  return { menu, ask, confirm, find, close, layout, raise, get mode() { return mode } }
}

module.exports = { createPopups }
