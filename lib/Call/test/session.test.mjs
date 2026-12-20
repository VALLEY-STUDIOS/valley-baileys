/**
 * Call session tests: inbound offer handling, accept, relaylatency echo, media bring-up
 * against a fake relay channel and teardown.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { CallMediaSession, MediaPipeline } from '../media.js'
import { CALL_STATE, CallSession, buildRelayAllocate } from '../session.js'
import { buildOffer, buildRelayLatency, CALL_CAPABILITY_OFFER } from '../signaling.js'
import { deriveParticipantSsrc, formatParticipantId } from '../ssrc.js'
import { deriveE2eKeys } from '../crypto.js'

const CALL_KEY = Buffer.from('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff', 'hex')
const CALL_ID = 'CALLID'
const SELF = '11111111-1111-4111-8111-111111111111:0@lid'
const PEER = '22222222-2222-4222-8222-222222222222:0@lid'

const relayNode = () => ({
	tag: 'relay',
	content: [
		{ tag: 'key', content: Buffer.from('relay-key') },
		{ tag: 'token', attrs: { id: '0' }, content: Buffer.from('token-0') },
		{
			tag: 'te2',
			attrs: { relay_name: 'gru1', token_id: '0', auth_token_id: '1' },
			content: Buffer.from([10, 0, 0, 1, 0x1f, 0x90])
		}
	]
})

const offerAction = () => {
	const offer = buildOffer({
		callId: CALL_ID,
		to: SELF,
		callCreator: PEER,
		deviceKeys: [{ jid: PEER, ciphertext: Buffer.from('encrypted-call-key') }],
		capability: CALL_CAPABILITY_OFFER
	}).content[0]
	offer.content.push(relayNode())
	return offer
}

const fakeChannel = () => {
	const sent = []
	return {
		sent,
		onPacket: listener => {
			return () => {}
		},
		send: async packet => {
			sent.push(packet)
		},
		close: async () => {
			closed = true
		}
	}
}

let closed = false

test('inbound offer decrypts the call key and accepts', async () => {
	const sentNodes = []
	const session = new CallSession({
		callId: CALL_ID,
		peerJid: PEER,
		callCreator: PEER,
		inbound: true,
		sendNode: async node => {
			sentNodes.push(node)
		},
		decryptCallKey: async (ciphertext, encType) => {
			assert.equal(ciphertext.toString(), 'encrypted-call-key')
			assert.equal(encType, 'pkmsg')
			return CALL_KEY
		}
	})
	assert.equal(session.state, CALL_STATE.RINGING)

	await session.handleAction({ action: 'offer', node: offerAction() })
	assert.equal(session.callKey, CALL_KEY)
	assert.equal(session.relay.endpoints.length, 1)

	await session.accept()
	assert.equal(session.state, CALL_STATE.CONNECTING)
	assert.equal(sentNodes[0].content[0].tag, 'accept')
	assert.equal(sentNodes[0].content[0].attrs['call-creator'], PEER)
})

test('relaylatency probes are echoed with the same relay and latency', async () => {
	const sentNodes = []
	const session = new CallSession({
		callId: CALL_ID,
		peerJid: PEER,
		callCreator: PEER,
		inbound: true,
		sendNode: async node => {
			sentNodes.push(node)
		}
	})
	const probe = buildRelayLatency({
		callId: CALL_ID,
		to: PEER,
		callCreator: PEER,
		latencyMs: 42,
		relayName: 'gru1',
		addressBytes: Buffer.from([10, 0, 0, 1, 0x1f, 0x90])
	}).content[0]

	await session.handleAction({ action: 'relaylatency', node: probe })
	assert.equal(sentNodes.length, 1)
	const te = sentNodes[0].content[0].content[0]
	assert.equal(te.tag, 'te')
	assert.equal(te.attrs.relay_name, 'gru1')
	assert.equal(te.attrs.latency, String(0x02000000 + 42))
	assert.deepEqual(te.content, Buffer.from([10, 0, 0, 1, 0x1f, 0x90]))
	assert.ok(sentNodes[0].attrs.id, 'echoes carry a fresh wrapper id')
})

test('allocate carries the relay token, endpoint and integrity key', () => {
	const relay = {
		key: Buffer.from('relay-key'),
		tokens: [Buffer.from('token-0')],
		endpoints: [
			{ relayName: 'gru1', tokenId: 0, ipv4: '10.0.0.1', port: 8080, isFna: false, authTokenId: 1 }
		]
	}
	const allocate = buildRelayAllocate({ relay, endpoint: relay.endpoints[0], ssrcs: [0x12345678] })
	assert.ok(allocate)
	assert.equal(allocate.key.toString(), 'relay-key')
	assert.equal(allocate.packet.readUInt16BE(0), 0x0003, 'allocate request')
	assert.ok(allocate.packet.includes(Buffer.from('token-0')))
	assert.equal(allocate.packet.readUInt16BE(allocate.packet.length - 24), 0x0008, 'MESSAGE-INTEGRITY is present')
})

test('connectMedia wires the relay, pipeline and media session', async () => {
	const sentNodes = []
	const session = new CallSession({
		callId: CALL_ID,
		peerJid: PEER,
		callCreator: PEER,
		inbound: true,
		sendNode: async node => sentNodes.push(node),
		connectRelay: async ({ host, port }) => {
			assert.equal(host, '10.0.0.1')
			assert.equal(port, 8080)
			return channel
		}
	})
	const channel = fakeChannel()
	closed = false

	await session.handleAction({ action: 'offer', node: offerAction() })
	await session.accept()
	await session.connectMedia({
		selfId: SELF,
		callKey: CALL_KEY,
		codec: { encode: () => Buffer.alloc(2), decode: () => new Int16Array(960) }
	})

	assert.equal(session.state, CALL_STATE.CONNECTED)
	assert.ok(session.media instanceof CallMediaSession)
	const ssrc = deriveParticipantSsrc(CALL_ID, SELF, 0)
	assert.equal(session.media.pipeline.stream.ssrc, ssrc)
	assert.deepEqual(
		Object.keys(deriveE2eKeys(CALL_KEY, formatParticipantId(SELF))).sort(),
		Object.keys(session.media.pipeline.sendKeys).sort()
	)

	await session.terminate('hangup')
	assert.equal(session.state, CALL_STATE.ENDED)
	assert.equal(closed, true, 'the relay channel is closed on teardown')
	assert.equal(sentNodes.at(-1).content[0].tag, 'terminate')
	assert.equal(session.media, null)
})

test('queued audio is encoded and sent as protected RTP', async () => {
const channel = fakeChannel()
const session = new CallSession({
callId: CALL_ID,
peerJid: PEER,
callCreator: PEER,
inbound: true,
sendNode: async () => {},
connectRelay: async () => channel
})
await session.handleAction({ action: 'offer', node: offerAction() })
await session.connectMedia({
selfId: SELF,
callKey: CALL_KEY,
codec: { encode: () => Buffer.from([0xaa, 0xbb]), decode: () => new Int16Array(960) }
})

session.pushAudio(new Int16Array(960))
await new Promise(resolve => setTimeout(resolve, 120))
await session.terminate('hangup')

const audio = channel.sent.filter(packet => packet.length > 16 && (packet[1] & 0x7f) === 120)
assert.ok(audio.length >= 1, 'at least one audio packet was sent')
assert.equal(audio[0].readUInt16BE(12), 0xdebe, 'the WARP extension is present')
assert.ok(!audio[0].includes(Buffer.from([0xaa, 0xbb])), 'the payload is encrypted')
})
