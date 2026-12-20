import assert from 'node:assert/strict'
import test from 'node:test'

import { GROUP_FORWARDING_MARKER, GroupMediaSession, unwrapGroupForwardingPacket } from '../group-media.js'
import { MediaPipeline } from '../media.js'
import { deriveRelayStreamSsrcs, formatParticipantId } from '../ssrc.js'

const CALL_ID = 'A1B2C3D4E5F60718293A4B5C6D7E8F90'
const SELF = '5511888888888:2@lid'
const PEER_A = '5511777777777:5@lid'
const PEER_B = '5511666666666:4@lid'
const EPOCH = Buffer.alloc(32, 0x42)

const codec = {
	name: 'pcm',
	encode: samples => Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
	decode: payload => {
		const samples = new Int16Array(Math.floor(payload.length / 2))
		for (let i = 0; i < samples.length; i++) {
			samples[i] = payload.readInt16LE(i * 2)
		}
		return samples
	}
}

const fakeChannel = () => {
	const listeners = new Set()
	return {
		sent: [],
		closed: false,
		send(packet) {
			this.sent.push(packet)
			return Promise.resolve()
		},
		onPacket(listener) {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		async close() {
			this.closed = true
		}
	}
}

/** Wraps an RTP packet in a subtype-7 forwarding header (18 bytes). */
const wrapForwarded = rtp => {
	const header = Buffer.alloc(18)
	header[0] = GROUP_FORWARDING_MARKER
	header[1] = 0x07
	return Buffer.concat([header, rtp])
}

const senderFor = (jid, payload) => {
	const participantId = formatParticipantId(jid)
	const ssrc = deriveRelayStreamSsrcs(CALL_ID, participantId)[0]
	const pipeline = new MediaPipeline({ callKey: EPOCH, selfId: participantId, peerId: participantId, ssrc })
	return pipeline.protectAudio(Buffer.from(payload))
}

test('forwarding unwrap matches the captured relay vectors', () => {
	const vectors = [
		['0902336e0100018890e1001300120c96772e6aa9', '90e1001300120c96772e6aa9'],
		['09047eb5410001000000001090e100010013fbf08f1df407', '90e100010013fbf08f1df407'],
		['0907338f2900020a00c801e000000000000090780001000331808cd481d5', '90780001000331808cd481d5']
	]
	for (const [packetHex, innerHex] of vectors) {
		const result = unwrapGroupForwardingPacket(Buffer.from(packetHex, 'hex'))
		assert.equal(result.wrapped, true)
		assert.equal(result.valid, true)
		assert.equal(result.payload.toString('hex'), innerHex)
	}
})

test('forwarding unwrap leaves ordinary RTP alone and rejects malformed headers', () => {
	const rtp = Buffer.from('90e100010000000100000002', 'hex')
	const passthrough = unwrapGroupForwardingPacket(rtp)
	assert.equal(passthrough.wrapped, false)
	assert.equal(passthrough.valid, true)
	assert.deepEqual(passthrough.payload, rtp)

	for (const packet of [
		Buffer.from([0x09]),
		Buffer.from([0x09, 0xff]),
		Buffer.from('0902000000000000', 'hex'),
		Buffer.from('0902000000000000100000000000000000000000', 'hex')
	]) {
		const result = unwrapGroupForwardingPacket(packet)
		assert.equal(result.wrapped, true)
		assert.equal(result.valid, false)
	}
})

test('each participant is decrypted with its own derived keys', () => {
	const channel = fakeChannel()
	const media = new GroupMediaSession({ channel, callId: CALL_ID, selfJid: SELF, codec })
	media.setEpoch(EPOCH, 1)
	media.applyRoster([
		{ jid: SELF, devices: [{ jid: SELF, pid: 11 }] },
		{ jid: PEER_A, devices: [{ jid: PEER_A, pid: 22 }] },
		{ jid: PEER_B, devices: [{ jid: PEER_B, pid: 33 }] }
	])
	assert.equal(media.participantCount, 2)

	const events = []
	media.on('audio', event => events.push(event))
	media.handlePacket(wrapForwarded(senderFor(PEER_A, [0x34, 0x12, 0x78, 0x56])))
	media.handlePacket(wrapForwarded(senderFor(PEER_B, [0x01, 0x00, 0x02, 0x00])))

	assert.equal(events.length, 2)
	assert.equal(events[0].deviceJid, PEER_A)
	assert.equal(events[0].pid, 22)
	assert.deepEqual(Array.from(events[0].samples), [0x1234, 0x5678])
	assert.equal(events[1].deviceJid, PEER_B)
	assert.deepEqual(Array.from(events[1].samples), [1, 2])
})

test('packets from an unknown SSRC or with a bad tag are dropped', () => {
	const channel = fakeChannel()
	const media = new GroupMediaSession({ channel, callId: CALL_ID, selfJid: SELF, codec })
	media.setEpoch(EPOCH, 1)
	media.applyRoster([{ jid: PEER_A, devices: [{ jid: PEER_A, pid: 22 }] }])
	const events = []
	media.on('audio', event => events.push(event))

	media.handlePacket(wrapForwarded(senderFor(PEER_B, [0x11, 0x11])))
	assert.equal(events.length, 0)
	assert.equal(media.packetsDropped, 1)

	const forged = Buffer.from(senderFor(PEER_A, [0x22, 0x22]))
	forged[forged.length - 1] ^= 0xff
	media.handlePacket(wrapForwarded(forged))
	assert.equal(events.length, 0)
})

test('leaving participants stop being indexed', () => {
	const channel = fakeChannel()
	const media = new GroupMediaSession({ channel, callId: CALL_ID, selfJid: SELF, codec })
	media.setEpoch(EPOCH, 1)
	media.applyRoster([
		{ jid: PEER_A, devices: [{ jid: PEER_A, pid: 22 }] },
		{ jid: PEER_B, devices: [{ jid: PEER_B, pid: 33 }] }
	])
	const left = []
	media.on('participant-left', event => left.push(event.deviceJid))
	media.applyRoster([{ jid: PEER_B, devices: [{ jid: PEER_B, pid: 33 }] }])
	assert.deepEqual(left, [PEER_A])
	assert.equal(media.participantCount, 1)

	const events = []
	media.on('audio', event => events.push(event))
	media.handlePacket(wrapForwarded(senderFor(PEER_A, [0x33, 0x33])))
	assert.equal(events.length, 0)
})

test('a new epoch replaces the keys of every participant', () => {
	const channel = fakeChannel()
	const media = new GroupMediaSession({ channel, callId: CALL_ID, selfJid: SELF, codec })
	media.setEpoch(EPOCH, 1)
	media.applyRoster([{ jid: PEER_A, devices: [{ jid: PEER_A, pid: 22 }] }])
	const events = []
	media.on('audio', event => events.push(event))

	const nextEpoch = Buffer.alloc(32, 0x77)
	assert.equal(media.setEpoch(nextEpoch, 2), true)
	media.handlePacket(wrapForwarded(senderFor(PEER_A, [0x44, 0x44])))
	assert.equal(events.length, 0, 'old-epoch packets no longer authenticate')

	const participantId = formatParticipantId(PEER_A)
	const ssrc = deriveRelayStreamSsrcs(CALL_ID, participantId)[0]
	const pipeline = new MediaPipeline({ callKey: nextEpoch, selfId: participantId, peerId: participantId, ssrc })
	media.handlePacket(wrapForwarded(pipeline.protectAudio(Buffer.from([0x55, 0x55]))))
	assert.equal(events.length, 1)
	assert.equal(media.setEpoch(Buffer.alloc(32, 0x11), 1), false, 'older transactions are ignored')
})

test('local audio is sent on our own SSRC and decryptable by a peer', () => {
	const channel = fakeChannel()
	const media = new GroupMediaSession({ channel, callId: CALL_ID, selfJid: SELF, codec })
	media.setEpoch(EPOCH, 1)
	media.pushAudio(new Int16Array([0x1234, 0x5678]))
	media.sendFrame()

	const sent = channel.sent.filter(packet => (packet[1] & 0x7f) === 120)
	assert.equal(sent.length, 1)
	assert.equal(sent[0].readUInt32BE(8), media.localStreamSsrcs[0])

	const selfId = formatParticipantId(SELF)
	const peerSide = new MediaPipeline({
		callKey: EPOCH,
		selfId: formatParticipantId(PEER_A),
		peerId: selfId,
		ssrc: deriveRelayStreamSsrcs(CALL_ID, selfId)[0]
	})
	const unprotected = peerSide.unprotectAudio(sent[0])
	assert.ok(unprotected, 'the peer can authenticate our packet')
	assert.deepEqual(
		Array.from(new Int16Array(unprotected.payload.buffer, unprotected.payload.byteOffset, 2)),
		[0x1234, 0x5678]
	)
})
