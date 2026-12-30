// Funk desktop client: a thin shell around the page on the Pi. Everything visible comes from
// there, so web and client never drift apart. This file only adds what a browser cannot do.
const {app, BrowserWindow, Menu, Notification, desktopCapturer, globalShortcut, ipcMain, session, systemPreferences} = require('electron');
const {execFile, spawn} = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {Readable, Transform} = require('node:stream');
const {pipeline} = require('node:stream/promises');

const HOST = '10.8.0.1';
const ORIGIN = process.env.FUNK_PORT ? `https://${HOST}:${process.env.FUNK_PORT}` : `https://${HOST}`;
// SHA-256 fingerprint of the server's certificate, put yours here. Nothing else is trusted.
const CERTIFICATE = 'sha256/' + Buffer.from(
  '0000000000000000000000000000000000000000000000000000000000000000', 'hex').toString('base64');
const ICON = path.join(__dirname, 'icon.png');

const MAC = process.platform === 'darwin';
const WINDOWS = process.platform === 'win32';

app.setName('Funk');
if (WINDOWS) app.setAppUserModelId('de.joeld.funk');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
if (!app.requestSingleInstanceLock()) app.exit();

let window;
let inCall = false;
let quitting = false;

/* ---------- settings of this computer ---------- */

const FILE = path.join(app.getPath('userData'), 'client.json');
const AUTOSTART = path.join(app.getPath('home'), '.config/autostart/funk.desktop');
const HOTKEYS = ['mute', 'board'];
let config = {};
try { config = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch {}

function entry() {
  const target = process.env.APPIMAGE.replace(/(["`$\\])/g, '\\$1');
  return `[Desktop Entry]\nType=Application\nName=Funk\nExec="${target}"\nIcon=${iconCopy()}\nCategories=Network;\nStartupWMClass=funk\n`;
}

function iconCopy() {
  const copy = path.join(app.getPath('userData'), 'icon.png');
  if (!fs.existsSync(copy)) fs.writeFileSync(copy, fs.readFileSync(ICON));
  return copy;
}

function write(file, text) {
  fs.mkdirSync(path.dirname(file), {recursive: true});
  fs.writeFileSync(file, text);
}

// The AppImage enters itself in the start menu and follows when the file is moved.
function integrate() {
  if (!process.env.APPIMAGE) return;
  write(path.join(app.getPath('home'), '.local/share/applications/funk.desktop'), entry());
  if (fs.existsSync(AUTOSTART)) write(AUTOSTART, entry());
}

function bindHotkeys() {
  globalShortcut.unregisterAll();
  const failed = [];
  for (const name of HOTKEYS) {
    if (!config[name]) continue;
    let bound = false;
    try { bound = globalShortcut.register(config[name], () => press(name)); } catch {}
    if (!bound) failed.push(name);
  }
  return failed;
}

function press(name) {
  if (name === 'board' && inCall) show();
  window?.webContents.send('hotkey', name);
}

const state = failed => ({mute: config.mute ?? '', board: config.board ?? '', failed,
  autostart: fs.existsSync(AUTOSTART), canAutostart: !!process.env.APPIMAGE});

/* ---------- sound of a stream: one program, or everything except this call ---------- */

// Windows 11 and macOS 14.2 can record everything except this program. Older ones would
// send the call back to its own members, so there a stream stays silent.
function systemSound() {
  if (WINDOWS) return Number(os.release().split('.')[2]) >= 22000;
  if (!MAC) return false;
  const [major, minor] = process.getSystemVersion().split('.').map(Number);
  return major > 14 || (major === 14 && minor >= 2);
}

let bay;
let follow;
function patchBay() {
  if (process.platform !== 'linux') return null;
  if (bay === undefined) {
    try {
      const {PatchBay} = require('@vencord/venmic');
      bay = PatchBay.hasPipeWire() ? new PatchBay() : null;
    } catch (error) {
      console.error('no stream sound:', error.message);
      bay = null;
    }
  }
  return bay;
}

const ownPids = () => app.getAppMetrics().map(entry => String(entry.pid));

function processes() {
  const all = new Map();
  for (const pid of fs.readdirSync('/proc').filter(name => /^\d+$/.test(name))) {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      let exe = '';
      try { exe = fs.readlinkSync(`/proc/${pid}/exe`); } catch {}
      all.set(pid, {parent: stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1], exe});
    } catch {}      // already gone
  }
  return all;
}

// A program's sound often comes from a helper process, so everything it started counts.
// Processes of the same executable are a weaker hint, used only when that finds nothing.
function family(pid) {
  const all = processes();
  const exe = all.get(pid)?.exe;
  const inside = id => {
    for (let at = id, hops = 0; at && at !== '1' && hops < 30; at = all.get(at)?.parent, hops++) if (at === pid) return true;
    return false;
  };
  const ids = [...all.keys()];
  return {own: new Set([pid, ...ids.filter(inside)]), same: new Set(ids.filter(id => exe && all.get(id).exe === exe))};
}

function windowOwner(id) {
  return new Promise(done => execFile('xprop', ['-id', id.split(':')[1], '_NET_WM_PID', 'WM_CLASS'], (error, text = '') => done({
    pid: text.match(/_NET_WM_PID\(CARDINAL\) = (\d+)/)?.[1],
    names: [...text.matchAll(/"([^"]+)"/g)].map(match => match[1].toLowerCase()),
  })));
}

const BASE = {ignore_devices: true, mute: false};
function link(include, extra) {
  const exclude = [{'media.class': 'Stream/Input/Audio'}, ...ownPids().map(pid => ({'application.process.id': pid}))];
  return bay.link({...BASE, ...extra, include, exclude});
}

async function startSound(id) {
  stopSound();
  if (!patchBay()) return false;
  if (id.startsWith('screen:')) return link([], {only_speakers: false, only_default_speakers: true});
  const {pid, names} = await windowOwner(id);
  if (!pid) return false;
  // Programs often open their sound later or reopen it, so keep looking.
  let last;
  const update = () => {
    const own = new Set(ownPids());
    const {own: started, same} = family(pid);
    const nodes = bay.list(['application.process.id', 'application.process.binary', 'media.class'])
      .filter(node => node['media.class'] === 'Stream/Output/Audio' && !own.has(node['application.process.id']));
    const hits = [node => started.has(node['application.process.id']), node => same.has(node['application.process.id']),
      node => names.includes(node['application.process.binary']?.toLowerCase())]
      .map(rule => nodes.filter(rule)).find(found => found.length) ?? [];
    const wanted = [...new Set(hits.map(node => node['application.process.id']))].sort();
    if (wanted.join() === last) return true;
    last = wanted.join();
    return link(wanted.length ? wanted.map(found => ({'application.process.id': found}))
      : [{'application.process.id': 'none yet'}], {only_speakers: false, only_default_speakers: false});
  };
  const linked = update();
  follow = setInterval(update, 1500);
  return linked;
}

function stopSound() {
  clearInterval(follow);
  bay?.unlink();
}

/* ---------- window ---------- */

function show() {
  if (!window) return;
  const hidden = !window.isVisible();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  if (hidden) window.webContents.send('shown', true);
}

const loaded = () => window.webContents.getURL().startsWith(ORIGIN + '/');

function handle(name, action) {
  ipcMain.handle(name, (event, ...values) => {
    if (new URL(event.senderFrame.url).origin !== ORIGIN) throw new Error('foreign page');
    return action(...values);
  });
}

let chosen;
handle('sources', async () => {
  const own = window.getMediaSourceId();
  const list = await desktopCapturer.getSources({types: ['screen', 'window'], thumbnailSize: {width: 320, height: 180}});
  return list.filter(source => source.id !== own).map(source => ({
    id: source.id, name: source.name, screen: source.id.startsWith('screen:'),
    picture: source.thumbnail.isEmpty() ? '' : source.thumbnail.toDataURL()}));
});
handle('choose', async id => {
  chosen = String(id);
  return {sound: await startSound(chosen) ? 'vencord-screen-share' : '', system: systemSound()};
});
handle('release', () => stopSound());
handle('call', on => { inCall = !!on; });
handle('config', () => state([]));
handle('configure', change => {
  for (const name of HOTKEYS) if (typeof change[name] === 'string') config[name] = change[name];
  if (typeof change.autostart === 'boolean' && process.env.APPIMAGE)
    change.autostart ? write(AUTOSTART, entry()) : fs.rmSync(AUTOSTART, {force: true});
  write(FILE, JSON.stringify(config));
  return state(bindHotkeys());
});

/* ---------- chat while the window is closed or behind others ---------- */

// Linux notification services read the text as markup.
const plain = text => process.platform === 'linux' ? text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;') : text;
const notes = new Set();         // kept, or a click on them would get lost
handle('message', ({name, text}) => {
  if (window.isFocused() || !Notification.isSupported()) return false;
  const note = new Notification({title: String(name).slice(0, 40), body: plain(String(text).slice(0, 300)), icon: ICON, silent: true});
  notes.add(note);
  note.on('click', () => { show(); window.webContents.send('chat'); });
  note.on('close', () => notes.delete(note));
  note.show();
  if (notes.size > 20) notes.delete(notes.values().next().value);
  return true;
});
handle('quit', () => app.quit());

/* ---------- update: replace the AppImage and start it again ---------- */

let updating = false;
async function update() {
  const target = process.env.APPIMAGE;
  if (!target || updating) throw new Error('not possible');
  updating = true;
  const part = target + '.part';
  try {
    // Same session as the page, so the pinned certificate counts here too.
    const reply = await session.fromPartition('persist:funk').fetch(ORIGIN + '/Funk.AppImage', {cache: 'no-store'});
    const size = Number(reply.headers.get('content-length'));
    if (!reply.ok || !size) throw new Error('download: ' + reply.status);
    let done = 0;
    let shown = 0;
    const count = new Transform({transform(chunk, encoding, next) {
      done += chunk.length;
      const percent = Math.floor(done / size * 100);
      if (percent !== shown) window.webContents.send('progress', shown = percent);
      next(null, chunk);
    }});
    await pipeline(Readable.fromWeb(reply.body), count, fs.createWriteStream(part, {mode: 0o755}));
    const head = Buffer.alloc(11);
    const file = fs.openSync(part, 'r');
    fs.readSync(file, head, 0, 11, 0);
    fs.closeSync(file);
    if (done !== size || head.toString('latin1', 1, 4) !== 'ELF' || head.toString('latin1', 8, 10) !== 'AI') throw new Error('incomplete download');
    fs.chmodSync(part, 0o755);
    fs.renameSync(part, target);
  } catch (error) {
    updating = false;
    fs.rmSync(part, {force: true});
    throw error;
  }
  // The new one may only start once this one has let go of its data.
  // It would inherit open files and keep the old image mounted, so those are closed first.
  spawn('bash', ['-c', 'for fd in /proc/$$/fd/*; do fd=${fd##*/}; [ "$fd" -gt 2 ] && exec {fd}>&-; done; while kill -0 "$0" 2>/dev/null; do sleep 0.2; done; exec "$@"', String(process.pid), target, ...process.argv.slice(1)],
    {detached: true, stdio: 'ignore', cwd: app.getPath('home')}).unref();
  app.quit();
}
handle('update', update);

// While a new hotkey is being typed the old ones must not fire.
handle('typing', on => { on ? globalShortcut.unregisterAll() : bindHotkeys(); });

function open() {
  const pages = session.fromPartition('persist:funk');
  pages.setCertificateVerifyProc(({hostname, certificate}, done) =>
    done(hostname === HOST && certificate.fingerprint === CERTIFICATE ? 0 : -2));
  const allowed = ['media', 'display-capture', 'fullscreen', 'speaker-selection'];
  pages.setPermissionRequestHandler((contents, permission, done, details) =>
    done(allowed.includes(permission) && new URL(details.requestingUrl).origin === ORIGIN));
  pages.setDisplayMediaRequestHandler(async (request, done) => {
    const list = await desktopCapturer.getSources({types: ['screen', 'window'], thumbnailSize: {width: 0, height: 0}});
    const source = list.find(entry => entry.id === chosen);
    try { done(source ? {video: source, ...(request.audioRequested && systemSound() && {audio: 'loopback'})} : null); } catch {}
  });

  if (!MAC) Menu.setApplicationMenu(null);     // a Mac needs it for copy, paste and quit
  window = new BrowserWindow({
    width: 1000, height: 680, minWidth: 360, minHeight: 420, backgroundColor: '#121110', icon: ICON, title: 'Funk',
    webPreferences: {preload: path.join(__dirname, 'preload.js'), session: pages, backgroundThrottling: false, spellcheck: false,
      additionalArguments: [`--funk-version=${app.getVersion()}`]},
  });
  // Closing only puts it away, the page then leaves the call. Without the page there is no
  // quit button, so then closing really quits.
  window.on('close', event => {
    if (quitting || !loaded()) return;
    event.preventDefault();
    window.hide();
    window.webContents.send('shown', false);
  });
  window.webContents.on('render-process-gone', () => { if (!quitting) setTimeout(load, 1000); });
  const load = () => window.loadURL(ORIGIN + '/').catch(() => {});
  let again;
  window.webContents.on('did-fail-load', (event, code, text, url, main) => {
    if (!main || code === -3) return;
    window.loadFile(path.join(__dirname, 'offline.html'));
    clearTimeout(again);
    again = setTimeout(load, 4000);
  });
  window.webContents.setWindowOpenHandler(() => ({action: 'deny'}));
  window.webContents.on('will-navigate', (event, url) => { if (new URL(url).origin !== ORIGIN) event.preventDefault(); });
  window.webContents.on('did-start-navigation', details => {
    if (details.isMainFrame && !details.isSameDocument) { stopSound(); inCall = false; }
  });
  load();
}

app.on('second-instance', show);
app.on('activate', () => window && show());
app.on('before-quit', () => { quitting = true; });
app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => { globalShortcut.unregisterAll(); stopSound(); });
app.whenReady().then(async () => {
  if (MAC) await systemPreferences.askForMediaAccess('microphone').catch(() => {});
  open();
  try { integrate(); } catch (error) { console.error('start menu:', error.message); }
  bindHotkeys();
});
