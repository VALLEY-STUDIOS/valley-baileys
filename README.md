<h1 align="center">valley-baileys</h1>

<div align="center">
  A WebSockets library for interacting with WhatsApp Web — with first-class <b>voice &amp; video call</b> support.
</div>

<p align="center">
  <a href="#license"><img alt="license" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <a href="#"><img alt="node" src="https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg"></a>
  <a href="#calls"><img alt="calls" src="https://img.shields.io/badge/calls-1%3A1%20%2B%20group-success.svg"></a>
</p>

> [!NOTE]
> `valley-baileys` is a fork of [`@queenanya/baileys`](https://www.npmjs.com/package/@queenanya/baileys) 9.7.1,
> which is itself a fork of [`WhiskeySockets/Baileys`](https://github.com/WhiskeySockets/Baileys).
> Everything upstream does, this does — plus the call stack described below. See [Credits](#credits).

## What this fork adds

- **1:1 calls** — `offer` / `accept` / `transport` / `relaylatency` / `terminate`, relay election,
  WhatsApp's E2E SRTP (WARP), ping/keepalive, Opus or raw PCM audio.
- **Group calls** — `<group_info>` rosters, relay allocate with per-participant subscriptions,
  forwarding-header de-framing, per-participant SRTP, and shared key epochs distributed as
  `<enc_rekey>` to every connected device.
- **Baileys-style surface** — `sock.calls.*` methods and a `call` event on the normal emitter,
  so calls feel like any other feature (`messages.upsert`, `presence.update`, …).
- **Typed** — `CallManager`, `CallSession`, `GroupCallSession` and `WACallEvent` ship in the
  `.d.ts` files, so `sock.calls` is visible to TypeScript.

## Install

```bash
npm install github:VALLEY-STUDIOS/valley-baileys
```

Optional peer dependencies, only needed for actual audio:

```bash
npm install werift        # media relay: UDP → DTLS → SCTP → DataChannel
npm install opusscript    # Opus codec (or @discordjs/opus)
```

## Quick start

```ts
import makeWASocket, { useMultiFileAuthState } from 'valley-baileys'

const { state, saveCreds } = await useMultiFileAuthState('auth')
const sock = makeWASocket({ auth: state })
sock.ev.on('creds.update', saveCreds)
sock.ev.on('connection.update', ({ connection, qr }) => {
  if (qr) console.log(qr)
  if (connection === 'open') console.log('connected as', sock.user.id)
})
```

The rest of the API is the upstream Baileys API — see [baileys.wiki](https://baileys.wiki) for
sending messages, groups, media, newsletters and so on.

## Calls

Calls live on `sock.calls`. Inbound stanzas are also re-emitted on `sock.ev` as `call`
(`WACallEvent[]`: `id`, `chatId`, `from`, `date`, `status`, `offline`, `isGroup`, `groupJid`),
so the flow is the usual Baileys event loop.

### 1:1

```ts
import { loadOpusCodec } from 'valley-baileys/lib/Call/codec.js'

const codec = await loadOpusCodec()   // 16 kHz mono, 960-sample (60 ms) frames

sock.ev.on('call', async ([call]) => {
  if (call.status !== 'offer' || call.isGroup) return
  const session = sock.calls.get(call.id)
  await session.accept()
  await session.connectMedia({ selfId: sock.user.lid, codec })
  session.on('audio', ({ samples }) => speaker.write(samples))
  session.setAudioSource(() => microphoneFrame)
})

// place a call
const session = await sock.calls.startCall({ peerJid, deviceJids })
session.on('state', ({ state }) => console.log('call state', state))
```

### Group

```ts
sock.ev.on('call', async ([call]) => {
  if (call.status !== 'offer' || !call.isGroup) return
  const session = sock.calls.get(call.id)
  await session.acceptInvite(call.id)              // <preaccept> then <accept>
  session.on('audio', ({ deviceJid, samples }) => speaker(deviceJid).write(samples))
})

// start a group call: yourself plus at least two participants
const group = await sock.calls.startGroupCall({
  groupJid,                                        // optional for ad-hoc calls
  participants: [{ jid, state: 'connected', devices: [{ jid: deviceJid, pid }] }],
  codec                                            // media opens once relay + epoch arrive
})
```

How it works:

- The initial `<offer>` carries the roster (`net medium=3` plus `<group_info>`); the media key is
  not in the offer. The server answers `<ack><group_info><relay>`, whose relay is authoritative.
- The key is a 32-byte epoch delivered as `<enc_rekey>` (keygen-v2) to each connected device.
  Every participant derives per-device keys from it with their device-qualified JID, so one epoch
  covers every stream. When the roster changes the server sets `rekey=1` and the session fans a
  fresh epoch out.
- Media: each participant owns nine derived SSRCs (`streamSsrcs[0]` is audio). Inbound packets are
  de-framed by the `0x09` forwarding header, demuxed by SSRC, decrypted with that participant's
  keys and emitted as `audio` with `deviceJid`, `userJid`, `pid` and `header`.
- The relay allocate advertises sender/receiver subscriptions for the roster's PIDs, so the relay
  only bridges the participants you subscribed to; joins and leaves trigger a new allocate.

### Limits

| Area | Status |
| --- | --- |
| 1:1 audio (Opus / PCM) | works |
| 1:1 video | signaling only, no video media |
| Group audio | works |
| Group video | signaling only |
| MLow codec | not implemented (proprietary); peers must negotiate Opus |
| Relay media | needs the optional `werift` peer dependency |

## Tests

```bash
npm run test:calls        # node --test lib/Call/test/*.test.mjs
```

67 tests cover crypto (WARP/HKDF), RTP/RTCP, SSRC derivation, STUN allocate, relay forwarding
vectors, 1:1 signaling, group rosters, group media and the call manager.

## Disclaimer

This project is not affiliated, associated, authorized, endorsed by, or in any way officially
connected with WhatsApp or any of its subsidiaries or affiliates. "WhatsApp" and related marks are
trademarks of their respective owners. Use it at your own discretion and respect WhatsApp's Terms
of Service. No spam, no stalkerware, no bulk messaging.

## Credits

This library is a port of other people's work, and most of the credit is theirs:

- **[WhiskeySockets/Baileys](https://github.com/WhiskeySockets/Baileys)** — MIT, © Rajeh Taher /
  WhiskeySockets. The entire WhatsApp Web client (socket, Signal, media, groups, protobufs) is
  theirs. Upstream docs: [baileys.wiki](https://baileys.wiki).
- **[@queenanya/baileys](https://www.npmjs.com/package/@queenanya/baileys) 9.7.1** — the fork this
  repository is built from, and the source of the JS-only distribution and its `WAProto` bundle.
- **[purpshell/meowcaller](https://github.com/purpshell/meowcaller)** — the Go call protocol
  reference: signaling stanzas, relay allocate attributes, relay forwarding headers, SRTP/WARP key
  derivation and group-call behaviour. The call implementation here is a JS reimplementation of it.
- **[oxidezap/whatsapp-rust](https://github.com/oxidezap/whatsapp-rust)** — `voip/session.rs`, used
  as a second reference for group session orchestration and rekey epochs.
- **[go.mau.fi/whatsmeow](https://github.com/tulir/whatsmeow)** — protocol reference for the
  WhatsApp Web multi-device transport.
- **[werift](https://github.com/shinyoshiaki/werift-webrtc)** — the WebRTC stack that carries relay
  media (DTLS/SCTP/DataChannel) in Node.

The original `LICENSE` (MIT, © Rajeh Taher / WhiskeySockets) is kept verbatim in this repository.

## License

MIT — see [LICENSE](./LICENSE).
