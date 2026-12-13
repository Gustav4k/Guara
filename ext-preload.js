// Funções do Chrome que o Electron não traz e que travam extensões comuns (ex.: a janelinha da Dark Reader).
const { contextBridge } = require('electron')

contextBridge.executeInMainWorld({
  func: () => {
    const ext = globalThis.chrome?.extension
    if (!ext) return
    for (const name of ['isAllowedFileSchemeAccess', 'isAllowedIncognitoAccess']) {
      ext[name] ??= (callback) => {
        callback?.(false)
        return Promise.resolve(false)
      }
    }
  }
})
