const {contextBridge, ipcRenderer} = require('electron');

const call = name => (...values) => ipcRenderer.invoke(name, ...values);
contextBridge.exposeInMainWorld('funkClient', {
  version: process.argv.find(arg => arg.startsWith('--funk-version='))?.split('=')[1] ?? '',
  system: process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? (process.arch === 'arm64' ? 'mac' : 'mac-intel') : 'linux',
  sources: call('sources'), choose: call('choose'), release: call('release'), call: call('call'),
  config: call('config'), configure: call('configure'), typing: call('typing'),
  message: call('message'), quit: call('quit'), update: call('update'),
  onShown: action => ipcRenderer.on('shown', (event, shown) => action(shown)),
  onChat: action => ipcRenderer.on('chat', () => action()),
  onProgress: action => ipcRenderer.on('progress', (event, percent) => action(percent)),
  onHotkey: action => ipcRenderer.on('hotkey', (event, name) => action(name)),
});
