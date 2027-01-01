const $ = id => document.getElementById(id);
const me = crypto.randomUUID();
const store = Object.assign(
  {name: '', hue: null, shape: 'circle', mic: '', volume: 100, persons: {}, gate: true, threshold: -50, noise: false, filter: false, streams: {}, sounds: 60, cues: 60, read: 0, chat: true},
  JSON.parse(localStorage.getItem('funk') || '{}'));
store.volume = Math.min(125, store.volume);
const save = () => localStorage.setItem('funk', JSON.stringify(store));
const desktop = window.funkClient;        // set by the desktop client; only there can a stream be started

let people = [];
let inCall = false;
let muted = false;
const peers = new Map();      // id -> {pc, sid, starter, born, ...audio nodes}
const talking = new Set();
let iceServers = [];
let version;
let away = false;                // desktop client: window closed, running on for the chat
let later = false;               // update declined until the window is opened again
let resting;

/* ---------- server link ---------- */

let events;
let lastBeat = 0;

function connect() {
  events?.close();
  lastBeat = Date.now();
  // The circle is only the default here, it must not count as somebody's choice.
  const shape = store.shape === 'circle' ? '' : store.shape;
  events = new EventSource(`/events?id=${me}&name=${encodeURIComponent(store.name)}&hue=${store.hue ?? ''}&shape=${shape}`);
  const on = (type, handler) => events.addEventListener(type, event => {
    lastBeat = Date.now();
    handler(JSON.parse(event.data));
  });
  on('beat', () => {});
  on('hello', data => {
    // A newer client is live: pick it up, but never in the middle of a call.
    if (version && version !== data.version && !inCall) return location.reload();
    version ??= data.version;
    iceServers = data.ice;
    findHome(data.far ?? []);
    soundNames = data.sounds ?? [];
    loadSounds(data.soundsTag ?? '');
    offerClient(data.client ?? '');
    if (data.look) adoptLook(data.look);
    notice('');
    // The server forgot us (restart or long drop): enter the call again.
    if (data.fresh && inCall) { quietUntil = Date.now() + 8000; enterCall(); }
    // What was written while the connection was down.
    const known = messages.at(-1)?.id;
    const missed = known === undefined ? [] : (data.messages ?? []).filter(message => message.id > known && message.ip !== ipOf(me));
    showChat(data.messages ?? []);
    if (missed.length) announce(missed.at(-1));
  });
  on('look', adoptLook);
  on('sound', hearSound);
  on('chat', hearMessage);
  on('people', list => { people = list; cuePeople(list); prune(); syncScreens(); render(); markRead(); });
  on('signal', ({from, data}) => {
    // In order, but per connection: calls on a closed RTCPeerConnection never settle,
    // and one shared queue would then block every later connection until a reload.
    const sid = data.screen?.sid ?? data.sid;
    const turn = (signals.get(sid) ?? Promise.resolve()).then(() => receive(from, data)).catch(console.error)
      .then(() => { if (signals.get(sid) === turn) signals.delete(sid); });
    signals.set(sid, turn);
  });
  events.onerror = () => {
    notice('Verbindung weg');
    if (events.readyState === EventSource.CLOSED) setTimeout(connect, 1500);
  };
}
setInterval(() => {
  if (Date.now() - lastBeat > 14000) connect();
}, 3000);

// Sent strictly in order: an offer must arrive before its candidates.
let outbox = Promise.resolve();
const signals = new Map();       // connection -> its last signal
function send(type, data = {}) {
  const result = outbox.then(async () => {
    const reply = await fetch('/send', {method: 'POST', body: JSON.stringify({...data, type, id: me})});
    if (!reply.ok) throw new Error(`${type}: ${reply.status}`);
    return reply.json();
  });
  outbox = result.catch(() => {});
  return result;
}

addEventListener('pagehide', () =>
  navigator.sendBeacon('/send', JSON.stringify({id: me, type: 'bye'})));
addEventListener('pageshow', event => event.persisted && location.reload());

/* ---------- audio ---------- */

let audio;        // {context, gate, out, master, effects, cues}
let mic;          // {stream, node}
let micTurn = 0;

function startAudio() {
  audio ??= (async () => {
    const context = new AudioContext({latencyHint: 0});
    await context.audioWorklet.addModule('/audio.js');
    const gate = worklet(context, 'gate');
    const out = context.createMediaStreamDestination();
    out.channelCount = 1;
    const master = context.createGain();
    gate.connect(out);
    master.connect(context.destination);
    const effects = context.createGain();
    effects.gain.value = (store.sounds / 100) ** 3;
    effects.connect(context.destination);
    const cues = context.createGain();
    cues.gain.value = (store.cues / 100) ** 3;
    cues.connect(context.destination);
    gate.port.onmessage = ({data}) => {
      if (!$('settings').hidden) paint($('threshold'), data.level);
      setTalking(me, inCall && data.open && data.level > -60, data.level);
    };
    return {context, gate, out, master, effects, cues};
  })();
  return audio.then(ready => {
    ready.context.resume();
    applySettings(ready);
    return ready;
  });
}

function worklet(context, name) {
  return new AudioWorkletNode(context, name,
    {outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit'});
}

function applySettings({gate, master, context}) {
  gate.port.postMessage({on: store.gate, threshold: store.threshold, muted});
  setVolume({master, context});
}

// Ears judge loudness roughly logarithmically: a cubic curve makes every part of the
// slider count. 100 stays the original level, 125 is about 6 dB more.
function setVolume({master, context}) {
  master.gain.cancelScheduledValues(context.currentTime);
  master.gain.setTargetAtTime((store.volume / 100) ** 3, context.currentTime, 0.015);
}

// RNNoise in a worklet, fetched only when somebody wants it. Costs about 20 ms.
let cleaner;
function startCleaner(context) {
  cleaner ??= (async () => {
    const reply = await fetch('/noise.wasm');
    if (!reply.ok) throw new Error(`noise.wasm: ${reply.status}`);
    const node = new AudioWorkletNode(context, 'noise', {outputChannelCount: [1], channelCount: 1, channelCountMode: 'explicit',
      processorOptions: {wasm: await reply.arrayBuffer()}});
    const state = await new Promise(done => { node.port.onmessage = ({data}) => done(data); });
    if (state !== 'ready') throw new Error(state);
    return node;
  })();
  cleaner.catch(() => { cleaner = null; });
  return cleaner;
}

// microphone -> (noise suppression) -> gate
async function wireMic() {
  const {context, gate} = await startAudio();
  const filter = store.noise ? await startCleaner(context).catch(error => {
    console.error(error);
    notice('Rauschunterdrückung ging nicht');
  }) : null;
  if (!mic) return;
  mic.node.disconnect();
  (await cleaner)?.disconnect();
  if (filter && store.noise) mic.node.connect(filter).connect(gate);
  else mic.node.connect(gate);
}

async function startMic() {
  const turn = ++micTurn;
  const {context, gate} = await startAudio();
  const wanted = {
    echoCancellation: store.filter, noiseSuppression: false, autoGainControl: false, channelCount: 1,
    ...(store.mic && {deviceId: {ideal: store.mic}}),
  };
  try {
    const stream = await navigator.mediaDevices.getUserMedia({audio: wanted});
    if (turn !== micTurn) return stream.getTracks().forEach(track => track.stop());
    stopMic();
    const node = context.createMediaStreamSource(stream);
    mic = {stream, node};
    notice('');
    await wireMic();
  } catch {
    if (turn === micTurn) notice('Kein Mikrofon');
  }
}

function stopMic() {
  micTurn++;
  mic?.node.disconnect();
  mic?.stream.getTracks().forEach(track => track.stop());
  mic = null;
}

/* ---------- call: direct browser-to-browser audio ---------- */

// At home, sound for people elsewhere is handed to the Pi, which sends it through WireGuard
// once. Otherwise it would cross the home line three times: out, in to the Pi, out again.
let farServers = [];
let home = Promise.resolve(false);
let atHome = false;
let checked = false;             // looked again when joining
function findHome(servers, patience = 5000) {
  farServers = servers;
  if (!servers.length) return home;
  home = new Promise(done => {
    const pc = new RTCPeerConnection({iceServers: servers, iceTransportPolicy: 'relay'});
    const finish = found => { clearTimeout(timer); pc.close(); done(found); };
    const timer = setTimeout(finish, patience, false);
    pc.onicecandidate = ({candidate}) => candidate?.candidate && finish(true);
    pc.createDataChannel('');
    pc.createOffer().then(offer => pc.setLocalDescription(offer)).catch(() => finish(false));
  });
  home.then(found => { atHome = found; });
  return home;
}

// On a bad line the first look can fail, so look once more when joining.
async function settleHome() {
  const soon = new Promise(done => setTimeout(done, 1000, false));
  if (await Promise.race([home, soon]) || checked) return;
  checked = true;
  await findHome(farServers, 2500);
}

// Everybody is tried on the home network first. Only who does not answer there counts as
// outside, for this call; a wrong guess can therefore never take the LAN away from anybody.
const outside = new Set();
function goOut(id, peer) {
  if (!inCall || peers.get(id) !== peer || !peer.near || peer.pc.connectionState === 'connected') return;
  outside.add(id);
  if (peer.starter) makePeer(id, crypto.randomUUID(), true).catch(console.error);
  else peer.signal({again: true, out: true});
}

const TUNNEL_DELAY = 2000;
const viaTunnel = line => line.split(' ')[4].startsWith('10.8.0.');

// LAN keeps its high priority, then the Pi's LAN relay (it bridges Wi-Fi and the
// cable network behind the Pi), then WireGuard. Anything else (public addresses,
// IPv6, docker bridges) is never offered.
function route(line) {
  const part = line.split(' ');
  const [, , protocol, , address, , , type] = part;
  if (protocol?.toLowerCase() !== 'udp' || !['host', 'relay'].includes(type)) return null;
  if (address.startsWith('10.8.0.')) part[3] = '1000';
  else if (!/^(10\.|192\.168\.|169\.254\.)/.test(address) && !address.endsWith('.local')) return null;
  return part.join(' ');
}

// Near: 10 ms Opus packets for the lowest delay. Over the internet: 20 ms and a bitrate
// at which Opus really adds its error correction.
function tune(sdp, near) {
  const opus = sdp.match(/a=rtpmap:(\d+) opus/i)?.[1];
  if (!opus) return sdp;
  return sdp
    .replace(/a=ptime:.*\r\n/g, '')
    .replace(new RegExp(`(a=fmtp:${opus} )(.*)\r\n`),
      `$1minptime=10;useinbandfec=1;maxaveragebitrate=${near ? 48000 : 32000}\r\na=ptime:${near ? 10 : 20}\r\n`);
}

// Every packet repeats the previous one (RED), so single losses are not heard. Not in every browser.
function addVoice(pc, out, near) {
  pc.addTrack(out.stream.getAudioTracks()[0], out.stream);
  if (near) return;
  const codecs = RTCRtpReceiver.getCapabilities?.('audio')?.codecs ?? [];
  const red = codecs.filter(codec => codec.mimeType.toLowerCase() === 'audio/red');
  if (red.length) try { pc.getTransceivers()[0].setCodecPreferences?.([...red, ...codecs.filter(codec => !red.includes(codec))]); } catch {}
}

// Give the LAN a head start; offer the tunnel only if nothing local answered.
function trickle(pc, signal, near = true, giveUp = null) {
  let held = near ? [] : null;
  pc.onicecandidate = ({candidate}) => {
    const line = candidate?.candidate && route(candidate.candidate);
    if (!line) return;
    const entry = {candidate: line, sdpMid: candidate.sdpMid, sdpMLineIndex: candidate.sdpMLineIndex};
    if (held && viaTunnel(line)) held.push(entry);
    else signal({candidate: entry});
  };
  const useTunnel = () => {
    if (giveUp) return giveUp();
    if (!held || pc.signalingState === 'closed') return;
    const entries = held;
    held = null;
    entries.forEach(entry => signal({candidate: entry}));
  };
  const fallback = () => setTimeout(() => pc.connectionState !== 'connected' && useTunnel(), TUNNEL_DELAY);
  fallback();
  return {useTunnel, fallback};
}

async function makePeer(id, sid, starter) {
  closePeer(id);
  const {context, out, master} = await startAudio();
  const near = !outside.has(id);
  // Should the way over the Pi fail, the next attempt takes the ordinary one.
  const relayed = !near && atHome && !rebuilds.get(id);
  const pc = new RTCPeerConnection({bundlePolicy: 'max-bundle',
    ...(relayed ? {iceServers: farServers, iceTransportPolicy: 'relay'} : {iceServers})});
  const peer = {pc, sid, starter, near, born: Date.now()};
  peers.set(id, peer);
  const signal = data => send('signal', {to: id, data: {sid, ...data}}).catch(console.error);
  peer.signal = signal;

  const {useTunnel, fallback} = trickle(pc, signal, near, near ? () => goOut(id, peer) : null);
  pc.ontrack = ({track, receiver}) => {
    // Over the internet a small reserve, so late and repeated packets still count.
    const reserve = near ? 0 : 60;
    if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = reserve;
    if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = reserve / 1000;
    const stream = new MediaStream([track]);
    // Chrome only feeds remote audio into Web Audio while an element plays it.
    peer.element = new Audio();
    peer.element.muted = true;
    peer.element.srcObject = stream;
    peer.element.play().catch(() => {});
    peer.source = context.createMediaStreamSource(stream);
    peer.leveler = worklet(context, 'leveler');
    setPerson(id);
    peer.leveler.port.onmessage = ({data}) => {
      peer.audio = data;
      setTalking(id, data.level > -50, data.level);
    };
    peer.source.connect(peer.leveler).connect(master);
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'disconnected') fallback();
    if (pc.connectionState === 'failed') useTunnel();
    if (pc.connectionState === 'failed' && starter && peers.get(id) === peer)
      offer(peer, true).catch(console.error);
  };
  if (starter) {
    addVoice(pc, out, near);
    await offer(peer);
  }
  return peer;
}

async function offer({pc, signal, near}, restart = false) {
  const description = await pc.createOffer({iceRestart: restart});
  // Send before setLocalDescription starts producing candidates.
  signal({offer: tune(description.sdp, near), out: !near});
  await pc.setLocalDescription(description);
}

async function receive(from, data) {
  if (!inCall) return;
  if (data.screen) return receiveScreen(from, data.screen);
  let peer = peers.get(from);
  if (data.again) {
    if (peer?.sid !== data.sid || !peer.starter) return;
    if (data.out) outside.add(from);
    return rebuild(from, peer);
  }
  if (data.offer) {
    if (peer?.sid !== data.sid) {
      data.out ? outside.add(from) : outside.delete(from);
      peer = await makePeer(from, data.sid, false);
      const {out} = await startAudio();
      addVoice(peer.pc, out, peer.near);
    }
    await peer.pc.setRemoteDescription({type: 'offer', sdp: data.offer});
    const answer = await peer.pc.createAnswer();
    peer.signal({answer: tune(answer.sdp, peer.near)});
    await peer.pc.setLocalDescription(answer);
  } else if (peer?.sid === data.sid) {
    if (data.answer) await peer.pc.setRemoteDescription({type: 'answer', sdp: data.answer});
    if (data.candidate) await peer.pc.addIceCandidate(data.candidate);
  }
}

// The network path can be fine while the encrypted channel in it is dead; an ICE restart
// does not help then. No audio packet for a while: start over with a new connection.
const rebuilds = new Map();      // id -> attempts since audio last arrived
function watchAudio(id, peer, packets) {
  if (packets > (peer.packets ?? 0)) {
    peer.packets = packets;
    peer.heard = Date.now();
    rebuilds.delete(id);
  }
  const tries = rebuilds.get(id) ?? 0;
  if (Date.now() - (peer.heard ?? peer.born) < Math.min(60000, 8000 * 2 ** tries)) return;
  rebuilds.set(id, tries + 1);
  peer.heard = Date.now();
  rebuild(id, peer);
}

function rebuild(id, peer) {
  if (peer.starter) makePeer(id, crypto.randomUUID(), true).catch(console.error);
  else peer.signal({again: true});
}

function closePeer(id) {
  const peer = peers.get(id);
  if (!peer) return;
  peers.delete(id);
  peer.pc.close();
  peer.source?.disconnect();
  peer.leveler?.disconnect();
  if (peer.element) peer.element.srcObject = null;
  setTalking(id, false);
}

function prune() {
  const active = new Set(people.filter(person => person.call).map(person => person.id));
  for (const [id, peer] of peers) {
    // A presence update may be slightly older than the peer; give it a moment.
    if (active.has(id)) continue;
    if (Date.now() - peer.born > 2000) closePeer(id);
    else setTimeout(prune, 2100);
  }
}

async function enterCall() {
  [...peers.keys()].forEach(closePeer);
  outside.clear();
  closeScreens();
  try {
    settleHome();
    const {peers: others} = await send('join', {muted});
    if (!inCall) return;
    if (capture) send('screen', {on: true}).catch(() => {});
    await Promise.all(others.map(id => makePeer(id, crypto.randomUUID(), true)));
  } catch (error) {
    console.error(error);
    notice('Beitreten ging nicht');
    if (inCall) leave();
  }
}

async function join() {
  inCall = true;
  muted = false;
  render();
  await startMic();
  if (inCall) await enterCall();
}

function leave() {
  inCall = false;
  cue('leave');
  send('hangup').catch(() => {});
  [...peers.keys()].forEach(closePeer);
  stopShare();
  closeScreens();
  [...playing.keys()].forEach(stopSound);
  toggleBoard(false);
  if ($('voice').hidden) stopMic();
  setTalking(me, false);
  notice('');
  render();
}

/* ---------- screen: own connection per viewer, so voice is never renegotiated ---------- */

let capture;                     // MediaStream while sharing
const outgoing = new Map();      // viewer id -> {pc, sid, signal}
const incoming = new Map();      // sharer id -> {pc, sid, signal, box, video, key}
let unfolded = true;             // streams visible, or folded away behind the button

function screenPeer(id, sid) {
  const pc = new RTCPeerConnection({iceServers, bundlePolicy: 'max-bundle'});
  const signal = data => send('signal', {to: id, data: {screen: {sid, ...data}}}).catch(console.error);
  const {useTunnel, fallback} = trickle(pc, signal);
  const link = {pc, sid, signal};
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'disconnected') fallback();
    if (pc.connectionState !== 'failed') return;
    if (outgoing.get(id) === link) { closeScreen(outgoing, id); syncScreens(); }
    else useTunnel();
  };
  return link;
}

// Screens and programs side by side; the sound follows the choice.
async function openPicker() {
  if (!$('picker').hidden) return closePicker();
  const sources = await desktop.sources();
  if (!inCall || capture) return;
  const group = (title, list) => list.length ? [Object.assign(document.createElement('h2'), {textContent: title}),
    ...list.map(source => {
      const button = document.createElement('button');
      const picture = document.createElement('img');
      picture.src = source.picture || 'data:,';
      picture.alt = '';
      button.title = source.name;
      button.append(picture, Object.assign(document.createElement('span'), {textContent: source.name}));
      button.addEventListener('click', () => { closePicker(); startShare(source.id); });
      return button;
    })] : [];
  const screens = sources.filter(source => source.screen);
  screens.forEach((source, at) => { source.name = screens.length > 1 ? `Bildschirm ${at + 1}` : 'Ganzer Bildschirm'; });
  $('picker').replaceChildren(...group('Bildschirm', screens), ...group('Programm', sources.filter(source => !source.screen)));
  toggleSettings(false);
  toggleBoard(false);
  coverChat();
  $('picker').hidden = false;
  $('share').setAttribute('aria-expanded', true);
}

function closePicker() { $('picker').hidden = true; $('picker').replaceChildren(); $('share').setAttribute('aria-expanded', false); }

const STREAM_SOUND = {echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: 2};
async function streamSound(label) {
  for (let turn = 0; label && turn < 20; turn++) {
    const device = (await navigator.mediaDevices.enumerateDevices())
      .find(entry => entry.kind === 'audioinput' && entry.label === label);
    if (device) {
      const stream = await navigator.mediaDevices.getUserMedia({audio: {...STREAM_SOUND, deviceId: {exact: device.deviceId}}});
      return stream.getAudioTracks()[0];
    }
    await new Promise(done => setTimeout(done, 100));
  }
  return null;
}

async function startShare(source) {
  let stream;
  try {
    const {sound, system} = await desktop.choose(source);
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: {frameRate: {ideal: 60, max: 60}, width: {max: 2560}, height: {max: 1440}},
      // Windows and Mac: the sound of the computer without the voices of this call.
      ...(system && {audio: {...STREAM_SOUND, restrictOwnAudio: true}})});
    const track = await streamSound(sound).catch(console.error);
    if (track) stream.addTrack(track);
  } catch (error) {
    console.error(error);
    desktop.release();
    return notice('Streamen ging nicht');
  }
  if (!inCall || capture) {
    if (!capture) desktop.release();
    return stream.getTracks().forEach(track => track.stop());
  }
  const [track] = stream.getVideoTracks();
  track.contentHint = 'motion';  // full frame rate; the resolution is pinned after the answer
  track.onended = stopShare;     // the browser's own "stop sharing" button
  for (const sound of stream.getAudioTracks()) sound.contentHint = 'music';
  capture = stream;
  send('screen', {on: true}).catch(() => {});
  syncScreens();
  render();
}

function stopShare() {
  if (!capture) return;
  for (const track of capture.getTracks()) { track.onended = null; track.stop(); }
  capture = null;
  send('screen', {on: false}).catch(() => {});
  desktop.release();
  for (const [id, {signal}] of outgoing) { signal({stop: true}); closeScreen(outgoing, id); }
  render();
}

// Everybody in the call sees the screen, late joiners included.
function syncScreens() {
  const active = new Set(people.filter(person => person.call && person.id !== me).map(person => person.id));
  for (const links of [outgoing, incoming])
    for (const id of links.keys()) if (!active.has(id)) closeScreen(links, id);
  if (capture && inCall)
    for (const id of active) if (!outgoing.has(id)) offerScreen(id).catch(console.error);
}

async function offerScreen(id) {
  const link = screenPeer(id, crypto.randomUUID());
  outgoing.set(id, link);
  const [picture] = capture.getVideoTracks();
  const [sound] = capture.getAudioTracks();
  link.pc.addTransceiver(picture, {direction: 'sendonly', sendEncodings: [{maxBitrate: 20e6, maxFramerate: 60}]});
  if (sound) link.pc.addTransceiver(sound, {direction: 'sendonly'});
  const description = await link.pc.createOffer();
  link.signal({offer: description.sdp});
  await link.pc.setLocalDescription(description);
}

// Start sharp instead of climbing from 300 kbit/s, and lift Firefox's size limit.
function boost(sdp) {
  const vp8 = sdp.match(/a=rtpmap:(\d+) VP8\/90000\r\n/);
  if (!vp8) return sdp;
  return sdp.replace(new RegExp(`a=fmtp:${vp8[1]} .*\r\n`), '')
    .replace(vp8[0], `${vp8[0]}a=fmtp:${vp8[1]} max-fs=14400;max-fr=60;x-google-start-bitrate=6000\r\n`);
}

// Stereo music quality for the sound of a stream; the voice settings stay as they are.
function hifi(sdp) {
  const opus = sdp.match(/a=rtpmap:(\d+) opus/i)?.[1];
  return opus ? sdp.replace(new RegExp(`(a=fmtp:${opus} ).*\r\n`),
    '$1minptime=10;useinbandfec=1;stereo=1;sprop-stereo=1;maxaveragebitrate=192000\r\n') : sdp;
}

function addStream(id, link) {
  const box = document.createElement('div');
  const video = document.createElement('video');
  const button = document.createElement('button');
  box.className = 'stream';
  video.autoplay = video.playsInline = true;
  video.srcObject = new MediaStream();
  button.title = 'Vollbild';
  button.setAttribute('aria-label', 'Vollbild');
  button.innerHTML = '<svg viewBox="0 0 24 24"><path d="M4 9V6a2 2 0 0 1 2-2h3m6 0h3a2 2 0 0 1 2 2v3m0 6v3a2 2 0 0 1-2 2h-3m-6 0H6a2 2 0 0 1-2-2v-3"/></svg>';
  button.addEventListener('click', () => toggleFull(link));
  video.addEventListener('dblclick', () => toggleFull(link));
  box.addEventListener('contextmenu', event => {
    event.preventDefault();
    openMenu(link, event.clientX, event.clientY);
  });
  let idle;
  box.addEventListener('pointermove', () => {
    box.classList.remove('idle');
    clearTimeout(idle);
    idle = setTimeout(() => box.classList.add('idle'), 2000);
  });
  box.append(video, button);
  Object.assign(link, {box, video, key: people.find(person => person.id === id)?.ip ?? id});
  setLoud(link);
  $('stage').append(box);
  showStreams();
}

function setLoud({video, key}) {
  video.volume = ((store.streams[key] ?? 100) / 100) ** 3;
  video.muted = !unfolded;
}

function toggleFull({box, video}) {
  closeMenu();
  if (document.fullscreenElement) document.exitFullscreen();
  else if (box.requestFullscreen) box.requestFullscreen().catch(() => {});
  else video.webkitEnterFullscreen?.();
}

function showStreams() {
  const streams = [...incoming.values()].filter(link => link.box);
  $('stage').hidden = !streams.length || !unfolded;
  $('watch').hidden = !streams.length;
  $('watch').setAttribute('aria-pressed', unfolded);
  $('watch').title = unfolded ? 'Stream einklappen' : 'Stream anzeigen';
  if ($('stage').hidden) closeMenu();
}

// Folded away means silent, and the sharer stops encoding for us.
function fold(folded) {
  unfolded = !folded;
  if (folded && document.fullscreenElement) document.exitFullscreen();
  for (const link of incoming.values()) {
    link.signal({paused: folded});
    if (link.video) setLoud(link);
  }
  showStreams();
}

// One person's volume, only for this listener; remembered per device like stream volumes.
const ipOf = id => people.find(person => person.id === id)?.ip;
const personOf = ip => ({volume: 100, hushed: false, ...store.persons[ip]});
function setPerson(id) {
  const {volume, hushed} = personOf(ipOf(id));
  peers.get(id)?.leveler?.port.postMessage({volume: hushed ? 0 : (volume / 100) ** 3});
}

let personFor;                   // address
function openPerson(id, x, y) {
  const person = people.find(entry => entry.id === id);
  if (!person || person.ip === ipOf(me)) return;
  personFor = person.ip;
  $('person').querySelector('span').textContent = person.name;
  fillPerson();
  popUp($('person'), x, y);
}

function fillPerson() {
  const {volume, hushed} = personOf(personFor);
  $('own').value = volume;
  paint($('own'), volume);
  $('hush').textContent = hushed ? 'Wieder hören' : 'Stummschalten';
}

function changePerson(change) {
  if (!personFor) return;
  store.persons[personFor] = {...personOf(personFor), ...change};
  save();
  fillPerson();
  for (const id of peers.keys()) if (ipOf(id) === personFor) setPerson(id);
  render();
}

function closePerson() { $('person').hidden = true; personFor = null; }

function popUp(menu, x, y) {
  menu.style.left = menu.style.top = 0;
  menu.hidden = false;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - menu.offsetWidth - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - menu.offsetHeight - 8))}px`;
}

let menuFor;
function openMenu(link, x, y) {
  menuFor = link;
  const menu = $('menu');
  // Only what is inside the fullscreen element can be seen there.
  (document.fullscreenElement ?? document.body).append(menu);
  const sound = link.video.srcObject.getAudioTracks().length > 0;
  $('loud').parentElement.hidden = !sound;
  $('silent').hidden = sound;
  $('loud').value = store.streams[link.key] ?? 100;
  paint($('loud'), $('loud').value);
  $('full').textContent = document.fullscreenElement ? 'Vollbild beenden' : 'Vollbild';
  popUp(menu, x, y);
}

function closeMenu() {
  if ($('menu').hidden) return;
  $('menu').hidden = true;
  document.body.append($('menu'));
  menuFor = null;
}

async function receiveScreen(from, {sid, offer, answer, candidate, stop, paused}) {
  if (offer) {
    // A new stream unfolds by itself, a mere reconnect leaves the choice alone.
    if (!incoming.has(from) && !unfolded) fold(false);
    closeScreen(incoming, from);
    const link = screenPeer(from, sid);
    incoming.set(from, link);
    link.pc.ontrack = ({track, receiver}) => {
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 0;
      if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0;
      if (!link.box) addStream(from, link);
      link.video.srcObject.addTrack(track);
      link.video.play().catch(() => {});
    };
    await link.pc.setRemoteDescription({type: 'offer', sdp: offer});
    const description = await link.pc.createAnswer();
    const sdp = hifi(description.sdp);
    link.signal({answer: sdp});
    if (!unfolded) link.signal({paused: true});
    return link.pc.setLocalDescription({type: 'answer', sdp}).catch(() => link.pc.setLocalDescription(description));
  }
  const link = [outgoing.get(from), incoming.get(from)].find(entry => entry?.sid === sid);
  if (!link) return;
  if (stop) return closeScreen(incoming, from);
  if (candidate) await link.pc.addIceCandidate(candidate);
  if (paused !== undefined && outgoing.get(from) === link) await pause(link, paused);
  if (answer) {
    await link.pc.setRemoteDescription({type: 'answer', sdp: boost(answer)});
    const [sender] = link.pc.getSenders();
    const settings = sender.getParameters();
    settings.degradationPreference = 'maintain-resolution';
    await sender.setParameters(settings).catch(() => {});
    if (link.paused) await pause(link, true);
  }
}

async function pause(link, paused) {
  link.paused = paused;
  for (const sender of link.pc.getSenders()) {
    const settings = sender.getParameters();
    if (!settings.encodings?.length) continue;
    settings.encodings[0].active = !paused;
    await sender.setParameters(settings).catch(() => {});
  }
}

function closeScreen(links, id) {
  const link = links.get(id);
  if (!link) return;
  links.delete(id);
  link.pc.close();
  if (menuFor === link) closeMenu();
  if (link.box) { link.video.srcObject = null; link.box.remove(); }
  showStreams();
}

function closeScreens() {
  for (const links of [outgoing, incoming]) for (const id of links.keys()) closeScreen(links, id);
}

/* ---------- soundboard: the server only passes the word, every browser plays by itself ---------- */

let soundNames = [];
let soundStore = 'funk-sounds-';
const soundFiles = new Map();    // name -> promise of the encoded file, loaded ahead of any click
const playing = new Map();       // name -> source node, or a plain token while loading

// Kept in memory and across visits: lossy Wi-Fi takes seconds for a single file.
function soundFile(name) {
  if (!soundFiles.has(name)) {
    const file = (async () => {
      const url = `/sounds/${encodeURIComponent(name)}.mp3`;
      const shelf = await caches.open(soundStore).catch(() => null);
      const kept = await shelf?.match(url).catch(() => null);
      if (kept) return kept.arrayBuffer();
      const reply = await fetch(url, {cache: 'no-cache'});
      if (!reply.ok) throw new Error(`${name}: ${reply.status}`);
      const copy = reply.clone();
      const data = await reply.arrayBuffer();
      shelf?.put(url, copy).catch(() => {});
      return data;
    })();
    file.catch(() => soundFiles.get(name) === file && soundFiles.delete(name));
    soundFiles.set(name, file);
  }
  return soundFiles.get(name);
}

async function loadSounds(tag) {
  if (soundStore !== `funk-sounds-${tag}`) {
    soundStore = `funk-sounds-${tag}`;
    soundFiles.clear();
    for (const old of await caches.keys().catch(() => []))
      if (old.startsWith('funk-sounds-') && old !== soundStore) caches.delete(old);
  }
  const queue = [...soundNames];
  const work = async () => {
    for (let name; (name = queue.shift());) await soundFile(name).catch(() => {});
  };
  await Promise.all([work(), work()]);
}

async function playSound(name) {
  stopSound(name);
  if (!inCall) return;
  const token = {};
  playing.set(name, token);
  markSounds();
  const asked = Date.now();
  try {
    const {context, effects} = await startAudio();
    const file = await soundFile(name);
    const buffer = await context.decodeAudioData(file.slice(0));
    if (playing.get(name) !== token) return;     // stopped or started again meanwhile
    if (Date.now() - asked > 4000) throw new Error(`${name}: too late to be funny`);
    const source = context.createBufferSource();
    source.buffer = buffer;
    source.connect(effects);
    source.onended = () => { if (playing.get(name) === source) { playing.delete(name); markSounds(); } };
    playing.set(name, source);
    source.start();
  } catch (error) {
    if (playing.get(name) === token) playing.delete(name);
    markSounds();
    throw error;
  }
}

function stopSound(name) {
  const source = playing.get(name);
  playing.delete(name);
  source?.stop?.();
  markSounds();
}

function markSounds() {
  for (const button of $('sounds').querySelectorAll('button')) button.classList.toggle('on', playing.has(button.dataset.name));
}

// Every word must occur; names starting with the search come first.
function listSounds() {
  const words = $('find').value.toLowerCase().split(/[\s-]+/).filter(Boolean);
  const label = name => name.replaceAll('-', ' ');
  const hits = soundNames.filter(name => words.every(word => name.toLowerCase().includes(word)));
  const first = name => words.length && name.toLowerCase().startsWith(words[0]) ? 0 : 1;
  hits.sort((a, b) => first(a) - first(b) || a.localeCompare(b));
  $('sounds').replaceChildren(...hits.map(name => {
    const button = document.createElement('button');
    button.dataset.name = name;
    button.textContent = label(name);
    return button;
  }));
  if (!hits.length) $('sounds').append(Object.assign(document.createElement('p'), {textContent: 'Nichts gefunden'}));
  markSounds();
}

// Plays here at once; the server's echo of our own press is skipped.
const echoes = [];
let lastPress = 0;
function pressSound(name) {
  const stop = playing.has(name);
  if (!stop && Date.now() - lastPress < 350) return;      // the server drops faster ones
  if (!stop) lastPress = Date.now();
  echoes.push({name, stop, until: Date.now() + 5000});
  if (stop) stopSound(name);
  else playSound(name).catch(console.error);
  send('sound', {name, stop}).catch(() => {});
}

function hearSound({name, stop}) {
  while (echoes[0]?.until < Date.now()) echoes.shift();
  const own = echoes.findIndex(echo => echo.name === name && echo.stop === stop);
  if (own >= 0) return echoes.splice(own, 1);
  if (stop) stopSound(name);
  else playSound(name).catch(console.error);
}

function toggleBoard(open) {
  if (open === !$('board').hidden) return;
  $('board').hidden = !open;
  $('sound').setAttribute('aria-expanded', open);
  if (!open) return;
  toggleSettings(false);
  coverChat();
  closePicker();
  $('find').value = '';
  listSounds();
  if (matchMedia('(pointer: fine)').matches) $('find').focus();
}

$('sound').addEventListener('click', () => toggleBoard($('board').hidden));
$('find').addEventListener('input', listSounds);
$('find').addEventListener('keydown', event => {
  const first = $('sounds').querySelector('button');
  if (event.key === 'Enter' && first && $('find').value.trim()) pressSound(first.dataset.name);
});
$('sounds').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button) pressSound(button.dataset.name);
});
$('cuevolume').value = store.cues;
paint($('cuevolume'), store.cues);
$('cuevolume').addEventListener('input', () => {
  store.cues = Number($('cuevolume').value);
  paint($('cuevolume'), store.cues);
  save();
  audio?.then(({cues, context}) => cues.gain.setTargetAtTime((store.cues / 100) ** 3, context.currentTime, 0.015));
});
$('cuevolume').addEventListener('change', () => cue('message'));
$('soundvolume').value = store.sounds;
$('soundvolume').addEventListener('input', () => {
  store.sounds = Number($('soundvolume').value);
  paint($('soundvolume'), store.sounds);
  save();
  audio?.then(({effects, context}) => effects.gain.setTargetAtTime((store.sounds / 100) ** 3, context.currentTime, 0.015));
});
// Which way the audio really takes, and its round trip; shown when hovering a tile.
setInterval(async () => {
  for (const [id, peer] of [...peers]) {
    const stats = await peer.pc.getStats();
    if (peers.get(id) !== peer) continue;
    const heard = [...stats.values()].find(entry => entry.type === 'inbound-rtp' && entry.kind === 'audio');
    watchAudio(id, peer, heard?.packetsReceived ?? 0);
    // Not every browser measures the pair itself, the audio reports are the fallback.
    const report = [...stats.values()].find(entry => entry.type === 'remote-inbound-rtp' && entry.roundTripTime !== undefined);
    for (const entry of stats.values()) {
      // Chrome names the pair in its transport entry, Firefox flags the pair itself.
      const selected = entry.type === 'transport' ? stats.get(entry.selectedCandidatePairId)
        : entry.type === 'candidate-pair' && entry.selected ? entry : null;
      if (!selected) continue;
      const remote = stats.get(selected?.remoteCandidateId);
      const local = stats.get(selected?.localCandidateId);
      const tunnel = (remote?.address || local?.address || '').startsWith('10.8.0.');
      const trip = selected.currentRoundTripTime ?? report?.roundTripTime;
      peer.path = {way: tunnel ? 'WireGuard' : 'LAN',
        ms: trip === undefined ? '' : `${Math.max(1, Math.round(trip * 1000))} ms`};
    }
  }
  if (peers.size) render();
}, 2000);

/* ---------- cues: short tones, built here so nothing has to load ---------- */

const CUES = {                   // [frequency, start in seconds]
  join: [[523, 0], [784, .1]],
  leave: [[784, 0], [523, .1]],
  streamOn: [[587, 0], [740, .08], [988, .16]],
  streamOff: [[988, 0], [740, .08], [587, .16]],
  message: [[659, 0], [988, .13]],    // soft, see SOFT
  mute: [[440, 0], [330, .07]],       // only for oneself
  unmute: [[330, 0], [440, .07]],
};
const SOFT = {message: {peak: .3, attack: .03, end: .9}};
async function cue(name) {
  const {peak, attack, end} = SOFT[name] ?? {peak: .5, attack: .012, end: .28};
  try {
    const {context, cues} = await startAudio();
    // Before the first click the browser keeps the page silent; never play it late.
    await Promise.race([context.resume(), new Promise(done => setTimeout(done, desktop ? 1500 : 300))]);
    if (context.state !== 'running') return;
    for (const [frequency, start] of CUES[name]) {
      const at = context.currentTime + .01 + start;
      const tone = context.createOscillator();
      const shape = context.createGain();
      tone.frequency.value = frequency;
      shape.gain.setValueAtTime(0, at);
      shape.gain.linearRampToValueAtTime(peak, at + attack);
      shape.gain.exponentialRampToValueAtTime(.001, at + end);
      tone.connect(shape).connect(cues);
      tone.start(at);
      tone.stop(at + end + .02);
    }
    rest();
  } catch (error) { console.error(error); }
}

// Everybody in the call hears who comes and goes and which screens start and end.
let callers = new Set();
let sharers = new Set();
let quietUntil = 0;              // after a server restart everybody comes back at once
function cuePeople(list) {
  const ids = key => new Set(list.filter(person => person[key]).map(person => person.id));
  const more = (a, b) => [...a].some(id => !b.has(id));
  const [calls, screens] = [ids('call'), ids('screen')];
  if (inCall && calls.has(me) && Date.now() > quietUntil) {
    if (more(calls, callers)) cue('join');
    else if (more(callers, calls)) cue('leave');
    else if (more(screens, sharers)) cue('streamOn');
    else if (more(sharers, screens)) cue('streamOff');
  }
  [callers, sharers] = [calls, screens];
}

/* ---------- chat: for everybody online, in the call or not ---------- */

let messages = [];
function showChat(list) {
  messages = list;
  let last;
  $('messages').replaceChildren(...list.map(({ip, name, hue, text}) => {
    const item = document.createElement('li');
    const own = ip === ipOf(me);
    item.classList.toggle('own', own);
    item.classList.toggle('first', ip !== last);
    if (!own && ip !== last) {
      const title = Object.assign(document.createElement('b'), {textContent: name});
      title.style.setProperty('--hue', hueOf(people.find(person => person.ip === ip) ?? {ip, hue}));
      item.append(title);
    }
    last = ip;
    item.append(Object.assign(document.createElement('p'), {textContent: text}));
    return item;
  }));
  $('messages').scrollTop = $('messages').scrollHeight;
  markRead();
}

// The button lights up until the chat was opened, also after a reload.
function markRead() {
  const open = !$('pane').hidden && !document.hidden && (!desktop?.message || document.hasFocus());
  if (open && messages.length) { store.read = messages.at(-1).id; save(); }
  const fresh = messages.some(message => message.id > store.read && message.ip !== ipOf(me));
  $('talk').classList.toggle('new', fresh);
  $('talk').setAttribute('aria-label', fresh ? 'Chat, neue Nachricht' : 'Chat');
}

function hearMessage(message) {
  if (messages.some(known => known.id === message.id)) return;
  showChat([...messages, message].slice(-100));
  if (message.ip !== ipOf(me)) announce(message);
}

function announce({name, text}) {
  cue('message');
  desktop?.message?.({name, text}).catch(console.error);    // shown only while the window has no focus
}

// On a wide window the sidebar stays as it was left, on a narrow one it covers the tiles
// and closes like the other menus.
const narrow = matchMedia('(max-width: 760px)');
function toggleChat(open) {
  $('pane').hidden = !open;
  $('talk').setAttribute('aria-expanded', open);
  $('talk').title = open ? 'Chat einklappen' : 'Chat öffnen';
  if (open) showChat(messages);
}
const coverChat = () => { if (narrow.matches) toggleChat(false); };
const placeChat = () => toggleChat(!narrow.matches && store.chat);
narrow.addEventListener('change', placeChat);
document.addEventListener('visibilitychange', () => markRead());
addEventListener('focus', () => markRead());
placeChat();

$('talk').addEventListener('click', () => {
  const open = $('pane').hidden;
  if (!narrow.matches) { store.chat = open; save(); }
  else if (open) { toggleSettings(false); toggleBoard(false); closePicker(); }
  toggleChat(open);
  if (open) $('text').focus({preventScroll: true});    // it is still sliding in
});
$('text').addEventListener('keydown', async event => {
  const text = $('text').value.trim();
  if (event.key !== 'Enter' || event.isComposing || !text) return;
  $('text').value = '';
  try { await send('chat', {text}); } catch {
    $('text').value ||= text;
    notice('Nachricht ging nicht raus');
  }
});

/* ---------- interface ---------- */

function notice(text) { $('notice').textContent = text; }

function render() {
  // One entry per device, even with several tabs open.
  const devices = new Map();
  for (const person of people) {
    const known = devices.get(person.ip);
    if (!known || (person.call && !known.call)) devices.set(person.ip, person);
  }
  const list = [...devices.values()].sort((a, b) => b.call - a.call || a.name.localeCompare(b.name));
  // Tiles are kept, not rebuilt, so running transitions are never cut off.
  const old = new Map([...$('people').children].map(item => [item.dataset.id, item]));
  const items = list.map(person => {
    const item = old.get(person.id) ?? tile(person);
    item.querySelector('span').textContent = person.name;
    const [, outline] = SHAPES[person.id === me ? store.shape : person.shape] ?? SHAPES.circle;
    for (const path of item.querySelectorAll('.face path')) path.setAttribute('d', outline);
    item.dataset.initial = [...person.name][0]?.toUpperCase() ?? '';
    item.style.setProperty('--hue', hueOf(person));
    item.classList.toggle('call', person.call);
    item.classList.toggle('muted', person.call && person.muted);
    item.classList.toggle('hushed', person.call && person.id !== me && personOf(person.ip).hushed);
    item.classList.toggle('talk', person.call && !person.muted && talking.has(person.id));
    const path = peers.get(person.id)?.path;
    item.dataset.ping = path ? [path.way, path.ms].filter(Boolean).join(' · ') : '';
    return item;
  });
  if (items.length !== old.size || items.some((item, at) => $('people').children[at] !== item))
    $('people').replaceChildren(...items);
  const others = people.some(person => person.call && person.id !== me);
  $('call').classList.toggle('in', inCall);
  $('call').classList.toggle('live', !inCall && others);
  $('call').setAttribute('aria-label', inCall ? 'Auflegen' : 'Anruf beitreten');
  $('mute').hidden = !inCall;
  $('mute').setAttribute('aria-pressed', muted);
  $('sound').hidden = !inCall || !soundNames.length;
  if (desktop && reportedCall !== inCall) desktop.call(reportedCall = inCall);
  $('share').hidden = !inCall || !desktop;
  $('share').setAttribute('aria-pressed', !!capture);
  $('share').setAttribute('aria-label', capture ? 'Teilen beenden' : 'Bildschirm teilen');
}

let reportedCall = false;        // the client stays in the tray while in a call
const hueOf = ({id, ip, hue}) => (id === me ? store.hue : null) ?? hue
  ?? Math.round(ip.split('.').pop() * 137.5 + 285) % 360;

/* shapes: outlines in a 100 x 100 box, all built from a few points */

const around = (count, point) => Array.from({length: count}, (_, at) => point(at / count * 2 * Math.PI));
const polar = (radius, angle) => [50 + radius * Math.sin(angle), 50 - radius * Math.cos(angle)];
const pair = point => point.map(n => n.toFixed(1)).join(' ');
const trace = points => `M${points.map(pair).join('L')}Z`;
const blob = radius => trace(around(120, angle => polar(radius(angle), angle)));
// Polygon with soft corners: `soft` is the share of each edge that is rounded away.
function soften(points, soft) {
  const toward = (a, b) => pair(a.map((n, axis) => n + (b[axis] - n) * soft));
  return points.map((point, at) => (at ? 'L' : 'M') + toward(point, points.at(at - 1))
    + `Q${pair(point)} ${toward(point, points[(at + 1) % points.length])}`).join('') + 'Z';
}
const root = n => Math.sign(n) * Math.sqrt(Math.abs(n));
const SHAPES = {
  circle: ['Kreis', blob(() => 46)],
  squircle: ['Squircle', trace(around(120, angle => [50 + 45 * root(Math.cos(angle)), 50 + 45 * root(Math.sin(angle))]))],
  star: ['Stern', soften(Array.from({length: 10}, (_, at) => polar(at % 2 ? 33 : 54, at * Math.PI / 5)), .3)],
  flower: ['Blume', blob(angle => 44 + 5 * Math.cos(8 * angle))],
  clover: ['Kleeblatt', blob(angle => 41 - 9 * Math.cos(4 * angle))],
  hexagon: ['Sechseck', soften(around(6, angle => polar(51, angle)), .2)],
  diamond: ['Raute', soften(around(4, angle => polar(57, angle)), .2)],
  heart: ['Herz', 'M43 18Q50 24 57 18C71 5 96 15 96 41C96 62 74 77 60 88Q50 96 40 88C26 77 4 62 4 41C4 15 29 5 43 18Z'],
};

function face(...layers) {
  const make = name => document.createElementNS('http://www.w3.org/2000/svg', name);
  const svg = make('svg');
  svg.setAttribute('viewBox', '0 0 100 100');
  svg.setAttribute('class', 'face');
  svg.setAttribute('aria-hidden', true);
  for (const layer of layers) svg.appendChild(make('path')).setAttribute('class', layer);
  return svg;
}

for (const [shape, [label, outline]] of Object.entries(SHAPES)) {
  const button = document.createElement('button');
  button.dataset.shape = shape;
  button.title = label;
  button.setAttribute('aria-label', label);
  button.append(face('body'));
  button.querySelector('path').setAttribute('d', outline);
  button.addEventListener('click', () => {
    store.shape = shape;
    save();
    markShape();
    render();
    send('shape', {shape}).catch(() => {});
  });
  $('shapes').append(button);
}
function markShape() {
  for (const button of $('shapes').children) button.setAttribute('aria-pressed', button.dataset.shape === store.shape);
}
markShape();

// Colour and shape live on the server, so they are the same in every browser and the client.
function adoptLook({hue, shape}) {
  store.hue = hue ?? store.hue;
  store.shape = shape || store.shape;
  save();
  markShape();
  if (store.hue !== null) {
    $('hue').value = store.hue;
    $('shapes').style.setProperty('--hue', store.hue);
  }
  render();
}

function tile({id}) {
  const item = document.createElement('li');
  item.dataset.id = id;
  const mark = $('mute').querySelector('svg').cloneNode(true);
  mark.setAttribute('class', 'mark');
  mark.setAttribute('aria-label', 'stumm');
  const hush = mark.cloneNode();
  hush.setAttribute('class', 'hush');
  hush.setAttribute('aria-label', 'für dich stumm');
  hush.innerHTML = '<path d="M4 9.500v5h3.500L12 18.500v-13L7.500 9.500zM16 9.500l5 5m0-5-5 5"/>';
  item.append(face('ring', 'body'), document.createElement('span'), mark, hush);
  item.addEventListener('contextmenu', event => {
    event.preventDefault();
    openPerson(id, event.clientX, event.clientY);
  });
  return item;
}

function setTalking(id, on, level) {
  if (on && level !== undefined)
    $('people').querySelector(`[data-id="${id}"]`)?.style.setProperty('--level',
      Math.min(1, Math.max(0, (level + 50) / 40)).toFixed(2));
  if (talking.has(id) === on) return;
  on ? talking.add(id) : talking.delete(id);
  const item = $('people').querySelector(`[data-id="${id}"]`);
  item?.classList.toggle('talk', on && item.classList.contains('call') && !item.classList.contains('muted'));
}

$('call').addEventListener('click', () => inCall ? leave() : join());
$('share').addEventListener('click', () => capture ? stopShare() : openPicker().catch(console.error));
$('watch').addEventListener('click', () => fold(unfolded));
$('full').addEventListener('click', () => menuFor && toggleFull(menuFor));
$('fold').addEventListener('click', () => fold(true));
$('own').addEventListener('input', () => changePerson({volume: Number($('own').value), hushed: false}));
$('hush').addEventListener('click', () => changePerson({hushed: !personOf(personFor).hushed}));
$('loud').addEventListener('input', () => {
  if (!menuFor) return;
  store.streams[menuFor.key] = Number($('loud').value);
  paint($('loud'), $('loud').value);
  save();
  setLoud(menuFor);
});
document.addEventListener('fullscreenchange', closeMenu);
$('mute').addEventListener('click', async () => {
  muted = !muted;
  cue(muted ? 'mute' : 'unmute');
  render();
  applySettings(await startAudio());
  send('mute', {muted}).catch(() => {});
});

/* settings */

function paint(slider, value) {
  const {min, max} = slider;
  slider.style.setProperty('--at', `${Math.min(100, Math.max(0, (value - min) / (max - min) * 100))}%`);
}

async function listMics() {
  const devices = (await navigator.mediaDevices.enumerateDevices())
    .filter(device => device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default'
      && device.label !== 'vencord-screen-share');
  $('mic').replaceChildren(new Option('Standard', ''),
    ...devices.map(device => new Option(device.label || 'Mikrofon', device.deviceId)));
  $('mic').value = devices.some(device => device.deviceId === store.mic) ? store.mic : '';
}

async function toggleSettings(open) {
  if (open === !$('settings').hidden) return;
  $('settings').hidden = !open;
  $('gear').setAttribute('aria-expanded', open);
  showTopic(null);
  if (!open) return;
  toggleBoard(false);
  coverChat();
  closePicker();
  $('name').value = store.name || people.find(person => person.id === me)?.name || '';
  const self = people.find(person => person.id === me);
  if (self) {
    $('hue').value = hueOf(self);
    $('shapes').style.setProperty('--hue', hueOf(self));
  }
}

// One topic at a time. The microphone only runs where its level is shown.
async function showTopic(name) {
  $('topics').hidden = !!name;
  for (const topic of document.querySelectorAll('.topic')) topic.hidden = topic.id !== name;
  if (name !== 'voice') {
    if (!inCall) stopMic();
    return;
  }
  if (!mic) await startMic();
  if ($('voice').hidden && !inCall) return stopMic();
  await listMics();
}
$('topics').addEventListener('click', event => {
  const button = event.target.closest('button');
  if (button) showTopic(button.dataset.topic);
});
for (const button of document.querySelectorAll('.back')) button.addEventListener('click', () => showTopic(null));

$('gear').addEventListener('click', () => toggleSettings($('settings').hidden));
addEventListener('pointerdown', event => {
  if (!event.target.closest('#settings, #gear')) toggleSettings(false);
  if (!event.target.closest('#board, #sound')) toggleBoard(false);
  if (!event.target.closest('#chat, #talk')) coverChat();
  if (!event.target.closest('#picker, #share')) closePicker();
  if (!event.target.closest('#menu')) closeMenu();
  if (!event.target.closest('#person')) closePerson();
});
addEventListener('keydown', event => {
  if (event.key !== 'Escape') return;
  toggleSettings(false);
  toggleBoard(false);
  coverChat();
  closePicker();
  closeMenu();
  closePerson();
});

$('name').addEventListener('change', () => {
  store.name = $('name').value.trim();
  save();
  if (store.name) send('name', {name: store.name}).catch(() => {});
});
let hueTimer;
$('hue').addEventListener('input', () => {
  store.hue = Number($('hue').value);
  $('shapes').style.setProperty('--hue', store.hue);
  save();
  render();
  clearTimeout(hueTimer);
  hueTimer = setTimeout(() => send('hue', {hue: store.hue}).catch(() => {}), 120);
});
$('mic').addEventListener('change', () => { store.mic = $('mic').value; save(); startMic(); });
for (const id of ['volume', 'threshold']) {
  $(id).value = store[id];
  $(id).addEventListener('input', async () => {
    store[id] = Number($(id).value);
    if (id === 'volume') paint($(id), store[id]);
    save();
    if (id === 'volume') audio?.then(setVolume);
    else applySettings(await startAudio());
  });
}
for (const id of ['gate', 'filter', 'noise']) {
  $(id).checked = store[id];
  $(id).addEventListener('change', async () => {
    store[id] = $(id).checked;
    if (id === 'gate') $('threshold').hidden = !store.gate;
    save();
    if (id === 'filter') return startMic();
    if (id === 'noise') return wireMic();
    applySettings(await startAudio());
  });
}
$('threshold').hidden = !store.gate;
paint($('volume'), store.volume);
paint($('soundvolume'), store.sounds);
/* desktop client */

// Web on Linux: offer the download. Client: only when the Pi has a newer one.
function offerClient(version) {
  $('download').hidden = !version || (desktop ? desktop.version === version
    : !/Linux/.test(navigator.userAgent) || /Android/.test(navigator.userAgent));
  if (desktop) $('download').textContent = 'Neue Version laden';
  if (desktop?.quit) $('download').hidden = true;
  if (desktop && version && desktop.version !== version && !later && !inCall && !away) $('update').hidden = false;
}

// Asked once per opening of the window. Clients before 1.2 cannot replace themselves and only download.
$('later').addEventListener('click', () => { later = true; $('update').hidden = true; });
$('renew').addEventListener('click', async () => {
  if (!desktop.update) { later = true; $('update').hidden = true; return $('download').click(); }
  $('renew').disabled = $('later').disabled = true;
  $('renew').textContent = '0 %';
  try { await desktop.update(); } catch (error) {
    console.error(error);
    later = $('update').hidden = true;
    notice('Update ging nicht');
    $('renew').disabled = $('later').disabled = false;
    $('renew').textContent = 'Aktualisieren';
  }
});

// Closing the window leaves the call; the client stays for chat messages.
if (desktop?.quit) {
  $('quit').hidden = false;
  $('quit').addEventListener('click', () => desktop.quit());
  desktop.onProgress(percent => { $('renew').textContent = `${percent} %`; });
  desktop.onChat(() => { if ($('pane').hidden) toggleChat(true); });
  desktop.onShown(shown => {
    away = !shown;
    if (shown) { later = false; return connect(); }     // asks for the newest version again
    if (inCall) leave();
    toggleSettings(false);
    closePicker();
    closeMenu();
    closePerson();
    if (!$('renew').disabled) $('update').hidden = true;
    rest();
  });
}

// In the background the sound output is released again once a cue has faded.
function rest() {
  if (!away) return;
  clearTimeout(resting);
  resting = setTimeout(() => { if (away && !inCall) audio?.then(({context}) => context.suspend()); }, 2500);
}

if (desktop?.config) {
  const button = $('key-mute');
  const fill = state => {
    button.classList.remove('typing');
    button.textContent = state.failed.includes('mute') ? 'belegt' : state.mute.replaceAll('+', ' + ') || 'keine';
    $('hotkey').hidden = false;
  };
  // Autostart and the soundboard key were removed again; switch them off where they were set.
  desktop.config().then(state => state.board || state.autostart ? desktop.configure({board: '', autostart: false}) : state).then(fill);
  const letters = {' ': 'Space', '+': 'Plus', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right', Enter: 'Return'};
  button.addEventListener('click', event => {
    event.preventDefault();
    button.classList.add('typing');
    button.textContent = 'Taste drücken';
    desktop.typing(true);
  });
  button.addEventListener('blur', () => {
    if (!button.classList.contains('typing')) return;
    desktop.typing(false);
    desktop.config().then(fill);
  });
  button.addEventListener('keydown', event => {
    if (!button.classList.contains('typing')) return;
    event.preventDefault();
    event.stopPropagation();
    if (['Control', 'Shift', 'Alt', 'Meta', 'AltGraph', 'Dead', 'Unidentified'].includes(event.key)) return;
    // Escape and backspace clear the hotkey.
    const clear = ['Escape', 'Backspace'].includes(event.key);
    const key = letters[event.key] ?? (event.key.length === 1 ? event.key.toUpperCase() : event.key);
    desktop.configure({mute: clear ? '' : [event.ctrlKey && 'Ctrl', event.altKey && 'Alt', event.shiftKey && 'Shift',
      event.metaKey && 'Super', key].filter(Boolean).join('+')}).then(fill);
  });
  desktop.onHotkey(name => inCall && name === 'mute' && $('mute').click());
}

navigator.mediaDevices.addEventListener?.('devicechange', () => !$('voice').hidden && listMics());

connect();
