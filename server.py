#!/usr/bin/env python3
"""Funk: one room, one call, WireGuard only.

Serves the client, relays presence and WebRTC signaling (SSE down, POST up).
Audio never passes through here: browsers talk to each other directly.
"""
import base64
import gzip
import hashlib
import json
import os
import queue
import shutil
import socket
import ssl
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

ROOT = Path(__file__).resolve().parent
PUBLIC = ROOT / 'public'
SOUNDS = ROOT / 'sounds'
DOWNLOADS = ROOT / 'client/dist'
CLIENTS = {'linux': 'Funk.AppImage', 'windows': 'Funk-Setup.exe', 'mac': 'Funk-Mac.zip', 'mac-intel': 'Funk-Mac-Intel.zip'}
STATE = Path(os.environ.get('FUNK_STATE', Path.home() / '.local/state/funk'))
LOOKS = STATE / 'looks.json'
MESSAGES = STATE / 'messages.json'
KEPT = 100         # chat messages
BIND = os.environ.get('FUNK_BIND', '10.8.0.1')
PORT = int(os.environ.get('FUNK_PORT', '443'))
GRACE = 5          # seconds a dropped connection may take to come back
HEARTBEAT = 5
MAX_BODY = 128 * 1024


def build_page():
    """One compressed response for page, style and script: lossy links pay per round trip."""
    html = (PUBLIC / 'index.html').read_text('utf-8')
    style = (PUBLIC / 'style.css').read_text('utf-8')
    script = (PUBLIC / 'app.js').read_text('utf-8')
    html = html.replace('<link rel="stylesheet" href="/style.css">', f'<style>{style}</style>')
    html = html.replace('<script type="module" src="/app.js"></script>',
                        f'<script type="module">{script}</script>')

    def digest(text):
        return base64.b64encode(hashlib.sha256(text.encode()).digest()).decode()
    policy = (f"default-src 'self'; style-src 'sha256-{digest(style)}'; "
              f"script-src 'self' 'wasm-unsafe-eval' 'sha256-{digest(script)}'; "
              "img-src data:; frame-ancestors 'none'; base-uri 'none'")
    return gzip.compress(html.encode()), policy


class Client:
    def __init__(self, cid, ip, name):
        self.id, self.ip, self.name = cid, ip, name
        self.queue = queue.Queue(maxsize=1000)
        self.stream = 0        # generation of the active SSE stream
        self.online = False
        self.call = False
        self.muted = False
        self.screen = False    # shares a screen
        self.hue = None        # own colour, None: derived from the address
        self.home = None       # reaches the Pi over the home network; None: not known yet
        self.shape = ''        # drawn by the client, which knows the names

    def public(self):
        return {'id': self.id, 'ip': self.ip, 'name': self.name,
                'call': self.call, 'muted': self.muted, 'screen': self.screen, 'hue': self.hue, 'shape': self.shape, 'home': self.home}


class Room:
    def __init__(self):
        self.lock = threading.RLock()
        self.clients = {}
        self.looks = load_looks()      # address -> own hue and shape, the same in every browser
        self.messages = load_messages()
        self.next_sound = 0

    def send(self, client, event, data):
        try:
            client.queue.put_nowait((event, data))
        except queue.Full:
            self.remove(client)

    def broadcast(self, event, data):
        for client in list(self.clients.values()):
            self.send(client, event, data)

    def presence(self):
        self.broadcast('people', [c.public() for c in self.clients.values()])

    def connect(self, cid, ip, name, hue=None, shape=''):
        with self.lock:
            client = self.clients.get(cid)
            fresh = client is None
            if fresh:
                client = self.clients[cid] = Client(cid, ip, name)
            client.name = name
            # What is stored here wins; a browser's older choice only fills a gap.
            look = self.looks.get(ip) or {}
            if (look.get('hue') is None and hue is not None) or (not look.get('shape') and shape):
                look = self.keep_look(ip, hue=hue if look.get('hue') is None else look['hue'],
                                      shape=look.get('shape') or shape)
            client.hue, client.shape = look.get('hue'), look.get('shape', '')
            client.online = True
            client.stream += 1
            if not fresh:
                # Hand undelivered events to the new stream and stop the old one.
                old, client.queue = client.queue, queue.Queue(maxsize=1000)
                while not old.empty():
                    client.queue.put_nowait(old.get_nowait())
                old.put_nowait(('close', 0))
            self.send(client, 'hello', {'fresh': fresh,
                                        'messages': self.messages,
                                        'look': {'hue': client.hue, 'shape': client.shape},
                                        'sounds': sorted(p.stem for p in SOUNDS.glob('*.mp3')),
                                        'soundsTag': sounds_tag(),
                                        'client': desktop_version(),
                                        'clients': desktop_files(),
                                        'version': client_version(), 'ice': ice_servers(),
                                        'far': ice_servers('turnserver-far.conf')})
            self.presence()
            return client, client.stream, client.queue

    def keep_look(self, ip, **change):
        look = self.looks[ip] = {**self.looks.get(ip, {}), **change}
        try:
            part = LOOKS.with_suffix('.part')
            part.write_text(json.dumps(self.looks), 'utf-8')
            part.replace(LOOKS)
        except OSError as error:
            print('looks not saved:', error, flush=True)
        return look

    def chat(self, client, text):
        text = str(text or '').strip()[:500]
        if not text:
            return
        last = self.messages[-1]['id'] if self.messages else 0
        message = {'id': max(last + 1, int(time.time() * 1000)), 'ip': client.ip,
                   'name': client.name, 'hue': client.hue, 'text': text}
        self.messages = [*self.messages, message][-KEPT:]
        try:
            part = MESSAGES.with_suffix('.part')
            part.write_text(json.dumps(self.messages), 'utf-8')
            part.replace(MESSAGES)
        except OSError as error:
            print('chat not saved:', error, flush=True)
        self.broadcast('chat', message)

    def to_call(self, event, data):
        for client in list(self.clients.values()):
            if client.call:
                self.send(client, event, data)

    def play(self, name, stop):
        now = time.monotonic()
        if not stop:
            if now < self.next_sound or not (SOUNDS / f'{Path(name).name}.mp3').is_file():
                return
            self.next_sound = now + 0.3
        self.to_call('sound', {'name': name, 'stop': stop})

    def change_look(self, client, **change):
        """Applies to the device, so every open tab and the desktop client agree."""
        look = self.keep_look(client.ip, **change)
        for other in list(self.clients.values()):
            if other.ip == client.ip:
                other.hue, other.shape = look.get('hue'), look.get('shape', '')
                if other is not client:
                    self.send(other, 'look', {'hue': other.hue, 'shape': other.shape})
        self.presence()

    def disconnect(self, client, stream):
        with self.lock:
            if client.stream != stream:
                return
            client.online = False

        def expire():
            with self.lock:
                if client.stream == stream and not client.online:
                    self.remove(client)
        timer = threading.Timer(GRACE, expire)
        timer.daemon = True
        timer.start()

    def remove(self, client):
        with self.lock:
            if self.clients.get(client.id) is client:
                del self.clients[client.id]
                self.presence()

    def handle(self, client, body):
        """Apply one client action; returns the JSON reply."""
        kind = body.get('type')
        with self.lock:
            if kind == 'join':
                # The newcomer calls everyone who is already in.
                others = [c.id for c in self.clients.values() if c.call and c is not client]
                client.call, client.muted = True, bool(body.get('muted'))
                self.presence()
                return {'peers': others}
            elif kind == 'hangup':
                client.call = client.screen = False
                self.presence()
            elif kind == 'mute':
                client.muted = bool(body.get('muted'))
                self.presence()
            elif kind == 'screen':
                client.screen = client.call and bool(body.get('on'))
                self.presence()
            elif kind == 'chat':
                self.chat(client, body.get('text'))
            elif kind == 'home':
                client.home = bool(body.get('home'))
                self.presence()
            elif kind == 'name':
                client.name = clean_name(body.get('name')) or client.name
                self.presence()
            elif kind == 'hue':
                self.change_look(client, hue=clean_hue(body.get('hue')))
            elif kind == 'shape':
                self.change_look(client, shape=clean_shape(body.get('shape')))
            elif kind == 'sound':
                if client.call:
                    self.play(str(body.get('name')), bool(body.get('stop')))
            elif kind == 'signal':
                target = self.clients.get(str(body.get('to')))
                if target:
                    self.send(target, 'signal', {'from': client.id, 'data': body.get('data')})
            elif kind == 'bye':
                self.remove(client)
            else:
                return None
            return {}


def desktop_version():
    """Version of the desktop client that can be downloaded here, empty when there is none."""
    try:
        return json.loads((ROOT / 'client/package.json').read_text('utf-8'))['version'] if desktop_files() else ''
    except (OSError, ValueError, KeyError):
        return ''


def desktop_files():
    return {system: name for system, name in CLIENTS.items() if (DOWNLOADS / name).is_file()}


def sounds_tag():
    """Changes with every added or replaced sound, so browsers know when to load again."""
    files = sorted((p.name, p.stat().st_size) for p in SOUNDS.glob('*.mp3'))
    return hashlib.sha256(json.dumps(files).encode()).hexdigest()[:12]


def client_version():
    names = ('index.html', 'style.css', 'app.js', 'audio.js')
    return hashlib.sha256(b''.join((PUBLIC / n).read_bytes() for n in names)).hexdigest()[:12]


def ice_servers(name='turnserver.conf'):
    """LAN relay from turnserver.conf; empty when it is not set up."""
    try:
        conf = dict(line.split('=', 1) for line in
                    (ROOT / name).read_text('utf-8').splitlines()
                    if '=' in line and not line.startswith('#'))
        user, password = conf['user'].split(':', 1)
        return [{'urls': f"turn:{conf['listening-ip']}:{conf['listening-port']}?transport=udp",
                 'username': user, 'credential': password}]
    except (OSError, KeyError, ValueError):
        return []


def clean_name(value):
    return ' '.join(str(value or '').split())[:24]


def clean_hue(value):
    try:
        return int(value) % 360
    except (TypeError, ValueError, OverflowError):
        return None


def load_looks():
    try:
        data = json.loads(LOOKS.read_text('utf-8'))
        return {ip: {'hue': clean_hue(look.get('hue')), 'shape': clean_shape(look.get('shape'))}
                for ip, look in data.items()}
    except (OSError, ValueError, AttributeError):
        return {}


def load_messages():
    try:
        data = json.loads(MESSAGES.read_text('utf-8'))
        return [m for m in data if isinstance(m['id'], int) and isinstance(m['text'], str)][-KEPT:]
    except (OSError, ValueError, KeyError, TypeError):
        return []


def clean_shape(value):
    return ''.join(c for c in str(value or '')[:16] if c.isalpha())


def default_name(ip):
    try:
        names = json.loads((ROOT / 'names.json').read_text('utf-8'))
    except (OSError, ValueError):
        names = {}
    return names.get(ip, ip)


class Handler(BaseHTTPRequestHandler):
    protocol_version = 'HTTP/1.1'
    timeout = 300      # keep idle connections warm, a new handshake is slow

    def setup(self):
        self.request.settimeout(30)
        if isinstance(self.request, ssl.SSLSocket):
            self.request.do_handshake()
        self.request.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
        # Notice vanished tunnels instead of keeping ghosts online.
        self.request.setsockopt(socket.IPPROTO_TCP, socket.TCP_USER_TIMEOUT, 12000)
        super().setup()

    def log_message(self, *_):
        pass

    def reply(self, status, data=b'', kind='application/json', headers=()):
        if not isinstance(data, bytes):
            data = json.dumps(data).encode()
        self.send_response(status)
        self.send_header('Content-Type', kind)
        self.send_header('Content-Length', str(len(data)))
        self.send_header('X-Content-Type-Options', 'nosniff')
        for header in headers or [('Cache-Control', 'no-store')]:
            self.send_header(*header)
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        url = urlsplit(self.path)
        if url.path == '/events':
            return self.events(parse_qs(url.query))
        if url.path in ('/', '/funk', '/funk/'):    # '/' stays for the client and old bookmarks
            data, policy = build_page()
            return self.reply(200, data, 'text/html; charset=utf-8', [
                ('Cache-Control', 'no-store'), ('Content-Encoding', 'gzip'),
                ('Content-Security-Policy', policy)])
        if url.path == '/audio.js':
            return self.reply(200, (PUBLIC / 'audio.js').read_bytes(),
                              'text/javascript; charset=utf-8', [('Cache-Control', 'max-age=300')])
        if url.path == '/noise.wasm':
            return self.reply(200, (PUBLIC / 'noise.wasm').read_bytes(), 'application/wasm', [('Cache-Control', 'max-age=604800')])
        if url.path[1:] in desktop_files().values():
            return self.download(DOWNLOADS / url.path[1:])
        if url.path.startswith('/sounds/'):
            sound = SOUNDS / Path(unquote(url.path)).name
            if sound.suffix == '.mp3' and sound.is_file():
                return self.reply(200, sound.read_bytes(), 'audio/mpeg', [('Cache-Control', 'max-age=604800')])
        self.reply(404, {})

    def download(self, path):
        """Streamed from disk; the Pi has little memory."""
        self.close_connection = True
        with path.open('rb') as file:
            self.send_response(200)
            self.send_header('Content-Type', 'application/octet-stream')
            self.send_header('Content-Length', str(path.stat().st_size))
            self.send_header('Content-Disposition', f'attachment; filename="{path.name}"')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'close')
            self.end_headers()
            try:
                shutil.copyfileobj(file, self.wfile, 256 * 1024)
            except OSError:
                pass    # cancelled

    def events(self, query):
        cid = query.get('id', [''])[0]
        if not 8 <= len(cid) <= 64:
            return self.reply(400, {})
        ip = self.client_address[0]
        name = clean_name(query.get('name', [''])[0]) or default_name(ip)
        self.close_connection = True
        client, stream, events = self.server.room.connect(
            cid, ip, name, clean_hue(query.get('hue', [None])[0]), clean_shape(query.get('shape', [''])[0]))
        try:
            self.send_response(200)
            self.send_header('Content-Type', 'text/event-stream')
            self.send_header('Cache-Control', 'no-store')
            self.send_header('Connection', 'close')
            self.end_headers()
            self.wfile.write(b'retry: 700\n\n')
            while client.stream == stream:
                try:
                    event, data = events.get(timeout=HEARTBEAT)
                except queue.Empty:
                    if self.server.room.clients.get(cid) is not client:
                        break
                    event, data = 'beat', 0
                if event == 'close':
                    break
                self.wfile.write(f'event: {event}\ndata: {json.dumps(data)}\n\n'.encode())
        except OSError:
            pass
        finally:
            self.server.room.disconnect(client, stream)

    def do_POST(self):
        try:
            length = int(self.headers.get('Content-Length', '0'))
            if not 0 < length <= MAX_BODY:
                raise ValueError
            body = json.loads(self.rfile.read(length))
            cid = str(body['id'])
        except (ValueError, KeyError, TypeError):
            self.close_connection = True
            return self.reply(400, {})
        client = self.server.room.clients.get(cid)
        if self.path != '/send' or client is None:
            return self.reply(404, {})
        result = self.server.room.handle(client, body)
        self.reply(400 if result is None else 200, result or {})


class Server(ThreadingHTTPServer):
    daemon_threads = True
    request_queue_size = 64

    def __init__(self, address, tls=None):
        super().__init__(address, Handler)
        self.room = Room()
        self.tls = tls

    def get_request(self):
        sock, address = super().get_request()
        if self.tls:
            # Handshake happens in the worker thread, never in the accept loop.
            sock = self.tls.wrap_socket(sock, server_side=True, do_handshake_on_connect=False)
        return sock, address

    def handle_error(self, request, address):
        pass    # aborted handshakes and closed tabs are normal


def main():
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(STATE / 'cert.pem', STATE / 'key.pem')
    Server((BIND, PORT), tls).serve_forever()


if __name__ == '__main__':
    main()
