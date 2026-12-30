# Funk

A small self-hosted voice room for friends on the same WireGuard network. One room, one call: open the page, press the button, talk.

![Funk](screenshot.png)

- Voice goes directly from person to person (WebRTC), over the local network when possible and through WireGuard otherwise. Public addresses are never offered.
- Text chat, soundboard, colours and shapes per person
- Volume and mute per person, automatic levelling, optional noise suppression (RNNoise)
- Screen sharing from the desktop client, watching works in the browser
- Linux desktop client (Electron): hotkeys, chat notifications in the background, updates itself from your server
- The server is one Python file without dependencies and runs on a Raspberry Pi

The interface is in German.

## Setup

You need a WireGuard network and Python 3. There are no accounts: **everyone who can reach the server can join**, so only bind it to your WireGuard address.

The addresses in this repository are examples. Replace them with yours:

| Example | Meaning | Where |
|---|---|---|
| `10.8.0.1` | server in WireGuard | `server.py` (or `FUNK_BIND`), `client/main.js`, `turnserver-far.conf` |
| `10.8.0.` | WireGuard network (/24) | `public/app.js`, `turnserver-far.conf` |
| `192.168.1.10` | server in the home network | `turnserver.conf`, `turnserver-far.conf` |
| `192.168.1.`, `192.168.50.` | home networks | `turnserver.conf` |

```sh
sudo useradd --system funk
sudo git clone https://github.com/JoelDankert/funk /opt/funk
sudo install -d -o funk -g funk -m 700 /var/lib/funk
sudo -u funk openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
  -keyout /var/lib/funk/key.pem -out /var/lib/funk/cert.pem \
  -subj /CN=funk -addext subjectAltName=IP:10.8.0.1
sudo cp /opt/funk/funk.service /etc/systemd/system/
sudo systemctl enable --now funk
```

Then open `https://10.8.0.1/`. The browser warns because the certificate is self-signed.

- **Names:** copy `names.example.json` to `names.json` to give addresses a default name.
- **Soundboard:** put MP3 files into `sounds/`, the file name becomes the button. None are included.
- **Relays:** `funk-turn` connects separate home networks, `funk-turn-far` carries calls from home into WireGuard. Both need [coturn](https://github.com/coturn/coturn). Copy `turnserver.conf` to `/etc/funk-turnserver.conf`, `turnserver-far.conf` to `/etc/funk-turnserver-far.conf` and `funk-voice.nft` to `/etc/`. If you do not use them, delete the two `.conf` files next to `server.py`, because it offers those relays to the browsers. If you change the user `funk:funk`, change it in both places.

## Desktop client

Put the address and the fingerprint of your certificate into `client/main.js`:

```sh
openssl x509 -in cert.pem -noout -fingerprint -sha256 | cut -d= -f2 | tr -d :
```

Then build it:

```sh
cd client
npm install
npm run build
```

Put `client/dist/Funk.AppImage` into the same folder on the server and it can be downloaded from the settings. After that, raising the version in `client/package.json` offers the update to everyone. Only used on Linux with X11 and PipeWire so far; the Windows and macOS targets are untested.

## Third party

`public/noise.wasm` is RNNoise from [web-noise-suppressor](https://github.com/sapphi-red/web-noise-suppressor), see `public/noise.LICENSE`. The client uses [venmic](https://github.com/Vencord/venmic) for stream sound.
