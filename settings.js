const fs = require('node:fs')
const path = require('node:path')

const SEARCH = {
  ddg: { name: 'DuckDuckGo', url: 'https://duckduckgo.com/' },
  brave: { name: 'Brave Search', url: 'https://search.brave.com/search' }
}

const DEFAULTS = {
  search: 'ddg',
  aggressive: false,
  cookieBanners: true,
  fingerprint: true,
  httpsOnly: true,
  blockWebgl: true,
  englishSites: true,
  noDiskCache: true,
  clearOnExit: false, // antigo; hoje vale a lista abaixo
  exitClear: [], // o que apagar ao sair; vazio de fábrica: apagar não tem volta
  memorySaver: true,
  history: true, // histórico de navegação, só neste PC
  discardMinutes: 30,
  spellcheck: false, // baixa dicionários do Google
  proxy: '',
  scriptsOff: [], // sites com scripts bloqueados
  hidden: {}, // site -> seletores que a pessoa ocultou
  pinned: [], // endereços das guias fixadas
  extensionFolders: [] // pastas de extensões próprias
}

// dir = pasta userData; um arquivo corrompido volta aos padrões em vez de travar o navegador
function load(dir) {
  const file = path.join(dir, 'settings.json')
  let saved = {}
  try { saved = JSON.parse(fs.readFileSync(file, 'utf8')) } catch {}
  const s = structuredClone(DEFAULTS)
  for (const [key, value] of Object.entries(saved ?? {})) {
    const def = DEFAULTS[key]
    if (def === undefined || typeof value !== typeof def || Array.isArray(value) !== Array.isArray(def) || value === null) continue
    s[key] = value
  }
  if (!SEARCH[s.search]) s.search = DEFAULTS.search
  s.save = () => fs.writeFileSync(file, JSON.stringify(s, null, 2))
  s.file = file
  return s
}

module.exports = { load, DEFAULTS, SEARCH }
