// Regras puras de URL, separadas para poder testar sem abrir o Electron.
const TRACKING = /^(utm_\w+|fbclid|gclid|dclid|gbraid|wbraid|msclkid|yclid|ttclid|twclid|igshid|mc_eid|_openstat|vero_id|wickedid)$/i
const DUCK = 'https://duckduckgo.com/'

const isLocal = (host) =>
  host === 'localhost' || host === '[::1]' || !host.includes('.') ||
  /\.(local|localhost|test)$/.test(host) ||
  /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)\d/.test(host)

function cleanUrl(raw) {
  const url = new URL(raw)
  const drop = [...url.searchParams.keys()].filter((k) => TRACKING.test(k))
  if (!drop.length) return raw
  drop.forEach((k) => url.searchParams.delete(k))
  return url.href
}

// null = não precisa subir para HTTPS
function toHttps(raw) {
  const url = new URL(raw)
  if (url.protocol !== 'http:' || isLocal(url.hostname)) return null
  url.protocol = 'https:'
  return url.href
}

// Texto da barra de endereço -> URL ou busca
function fromInput(text, search = DUCK) {
  const t = text.trim()
  if (!t) return null
  if (/^(https?|file):\/\//i.test(t)) return t
  if (/^(localhost|127\.0\.0\.1)(:\d+)?(\/|$)/i.test(t)) return 'http://' + t
  if (/^[^\s/?#@]+\.[^\s/?#.]{2,}(:\d+)?([/?#]\S*)?$/.test(t)) return 'https://' + t
  return search + '?q=' + encodeURIComponent(t)
}

// Referrer de outra origem vai só com esquema, host e porta. null = não precisa mexer
function trimReferrer(referrer, url) {
  try {
    const from = new URL(referrer)
    if (from.origin === new URL(url).origin) return null
    const short = from.origin + '/'
    return short === referrer ? null : short
  } catch { return null }
}

// id da extensão quando o endereço é a página dela na loja oficial; senão null
const storeId = (url) => /^https:\/\/chromewebstore\.google\.com\/detail\/(?:[^/?#]+\/)?([a-p]{32})(?:[/?#]|$)/.exec(url)?.[1] ?? null

// endereço da página traduzida para português pelo Google; null se não dá para traduzir (local ou já traduzida)
function translateUrl(raw) {
  try {
    const url = new URL(raw)
    if (!/^https?:$/.test(url.protocol) || isLocal(url.hostname) || url.hostname.endsWith('.translate.goog')) return null
    return 'https://translate.google.com/translate?sl=auto&tl=pt&hl=pt-BR&u=' + encodeURIComponent(url.href)
  } catch { return null }
}

module.exports = { cleanUrl, toHttps, fromInput, trimReferrer, storeId, translateUrl }
