/**
 * Media pipeline tests: E2E protection round-trip between two participants, WARP MI
 * rejection, and the session loop's ordering (keepalive before RTP, 60 ms frame pacing,
 * binding-success replies, inbound decode).
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { CallMediaSession, FRAME_SAMPLES, FRAME_INTERVAL_MS, MediaPipeline } from '../media.js'
import { MsgBindingRequest, encodeStunRequest, isStunPacket, stunMessageType } from '../stun.js'

const CALL_KEY = Buffer.from(
	'000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f',
	'hex'
)
const SELF_ID = '11111111-1111-4111-8111-111111111111:0@lid'
const PEER_ID = '22222222-2222-4222-8222-222222222222:0@lid'

/** PCM passthrough codec: the "payload" is the frame itself, so audio round-trips exactly. */
const pcmCodec = {
	name: 'pcm',
	encode: samples => Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
	decode: payload => new Int16Array(payload.buffer, payload.byteOffset, payload.byteLength / 2)
}

const buildPipelines = (selfSsrc, peerSsrc) => ({
	self: new MediaPipeline({ callKey: CALL_KEY, selfId: SELF_ID, peerId: PEER_ID, ssrc: selfSsrc }),
	peer: new MediaPipeline({ callKey: CALL_KEY, selfId: PEER_ID, peerId: SELF_ID, ssrc: peerSsrc })
})

test('protected audio round-trips between participants', () => {
	const { self, peer } = buildPipelines(0x11112222, 0x33334444)
	const frame = Int16Array.from({ length: FRAME_SAMPLES }, (_, i) => (i * 37) % 32768)
	const packet = self.protectAudio(pcmCodec.encode(frame))

	const opened = peer.unprotectAudio(packet)
	assert.ok(opened, 'peer must authenticate and decrypt')
	assert.equal(opened.header.ssrc, 0x11112222)
	assert.equal(opened.header.payloadType, 120)
	assert.equal(opened.header.sequenceNumber, 1)
	assert.deepEqual(pcmCodec.decode(opened.payload), frame)

	const forged = Buffer.from(packet)
	forged[forged.length - 1] ^= 0xff
	assert.equal(peer.unprotectAudio(forged), null, 'a tampered MI tag must be rejected')
})

test('rtcp round-trips through SRTCP', () => {
	const { self, peer } = buildPipelines(0x11112222, 0x33334444)
	const sr = Buffer.from('80c800060000000100000002000000030000000400000005', 'hex')
	const protectedRtcp = self.protectRtcp(sr)
	assert.deepEqual(peer.unprotectRtcp(protectedRtcp)?.subarray(0, 8), sr.subarray(0, 8))
})

test('session sends keepalive before RTP, paces frames and answers binding requests', async () => {
	const { self, peer } = buildPipelines(0x11112222, 0x33334444)
	const sent = []
	const channel = {
		onPacket: listener => {
			channel.listener = listener
			return () => {}
		},
		send: async packet => {
			sent.push(Buffer.from(packet))
		}
	}
	const allocateKey = Buffer.from('relay-token')
	const session = new CallMediaSession({
		channel,
		pipeline: self,
		codec: pcmCodec,
		allocate: { packet: Buffer.from('allocate'), key: allocateKey }
	})
	const inbound = []
	session.onAudio(samples => inbound.push(samples))
	session.start()

	try {
		assert.equal(sent[0].toString(), 'allocate', 'allocate goes out first')
		assert.ok(isStunPacket(sent[1]) && stunMessageType(sent[1]) === 0x0801, 'then a consent ping')

		await new Promise(r => setTimeout(r, FRAME_INTERVAL_MS * 1.5))
		const rtp = sent.filter(p => (p[0] >> 6) === 2 && p[1] !== 200)
		assert.ok(rtp.length >= 1, 'silence frames flow without an audio source')

		const bindingRequest = encodeStunRequest(MsgBindingRequest, Buffer.alloc(12, 7), Buffer.alloc(0), allocateKey)
		channel.listener(bindingRequest)
		await new Promise(r => setTimeout(r, 20))
		const reply = sent.find(p => stunMessageType(p) === 0x0101)
		assert.ok(reply, 'binding requests are answered with binding-success')

		const frame = Int16Array.from({ length: FRAME_SAMPLES }, (_, i) => i % 1000)
		channel.listener(peer.protectAudio(pcmCodec.encode(frame)))
		assert.deepEqual(inbound.at(-1), frame)
	} finally {
		await session.stop()
	}
})
