// Anti-fingerprinting básico (farbling), no mundo da própria página.
// shortcut: cobre canvas 2D e dois valores de hardware; o RFP completo exige patch no Chromium.
const { contextBridge, ipcRenderer } = require('electron')

const firefox = ipcRenderer.sendSync('is-google-login', location.hostname)
const seed = ipcRenderer.sendSync('fingerprint-seed', location.hostname)

if (firefox) {
  contextBridge.executeInMainWorld({
    args: [firefox],
    func: (ua) => {
      const fixed = (name, value) => Object.defineProperty(Navigator.prototype, name, { get: () => value, configurable: true })
      fixed('userAgent', ua)
      fixed('appVersion', '5.0 (Windows)')
      fixed('vendor', '')
      fixed('userAgentData', undefined)
    }
  })
}

if (seed) {
  contextBridge.executeInMainWorld({
    args: [seed],
    func: (seed) => {
      const fixed = (name, value) => Object.defineProperty(Navigator.prototype, name, { get: () => value, configurable: true })
      fixed('hardwareConcurrency', 8)
      if ('deviceMemory' in navigator) fixed('deviceMemory', 8)

      // muda o último bit de poucos pixels: invisível, mas o "carimbo" muda a cada sessão e site
      const noise = (data) => {
        for (let i = seed % 97; i < data.length; i += 397 * 4) data[i] ^= 1
      }
      const ctx = CanvasRenderingContext2D.prototype
      const getImageData = ctx.getImageData
      ctx.getImageData = function (...args) {
        const image = getImageData.apply(this, args)
        noise(image.data)
        return image
      }
      const copy = (canvas) => {
        if (!canvas.width || !canvas.height) return canvas
        const c = document.createElement('canvas')
        c.width = canvas.width
        c.height = canvas.height
        const g = c.getContext('2d')
        g.drawImage(canvas, 0, 0)
        const image = getImageData.call(g, 0, 0, c.width, c.height)
        noise(image.data)
        g.putImageData(image, 0, 0)
        return c
      }
      for (const name of ['toDataURL', 'toBlob']) {
        const original = HTMLCanvasElement.prototype[name]
        HTMLCanvasElement.prototype[name] = function (...args) {
          return original.apply(copy(this), args)
        }
      }
    }
  })
}
