const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('popup', {
  on: (channel, fn) => ipcRenderer.on(channel, (_e, data) => fn(data)),
  close: () => ipcRenderer.send('popup-close'),
  pick: (id, keepOpen) => ipcRenderer.send('popup-pick', id, keepOpen),
  answer: (index) => ipcRenderer.send('popup-answer', index),
  find: (text, forward) => ipcRenderer.send('popup-find', text, forward)
})
