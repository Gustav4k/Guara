const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('guara', {
  do: (name, arg) => ipcRenderer.send('ui', name, arg),
  on: (channel, fn) => ipcRenderer.on(channel, (_e, data) => fn(data))
})
