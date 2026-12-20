/**
 * Known-answer tests for the WhatsApp VoIP crypto/framing port.
 *
 * The vectors come from meowcaller's `srtp/testdata/kats.json` (the same file the Go
 * implementation asserts against), so a green run here means the JS port produces
 * byte-identical keys, IVs, ciphertext, STUN messages and RTP/RTCP headers.
 *
 * Run: node --test lib/Call/test/
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import {
	aesCmKdf,
	appendWarpMiTag,
	buildE2eRtpIv,
	buildRtpIcmNonce,
	computeWarpMiTag,
	cryptPayload,
	cryptRtpPayloadHbh,
	deriveE2eKeys,
	deriveE2eSrtcpKeys,
	deriveHbhSrtpKey,
	expandLibsrtpSessionKeys,
	hkdfSha256,
	keyingFromHbhKey,
	protectSrtcp,
	RecvRocTracker,
	RocTracker,
	unprotectSrtcp,
	verifyWarpMiTag
} from '../crypto.js'
import { deriveParticipantSsrc, deriveRelayStreamSsrcs, formatParticipantId, participantIdVariants } from '../ssrc.js'
import {
	buildBindingSuccess,
	buildWasmStunAllocateRequestTemplate,
	buildWhatsappPing,
	createNativeSenderSubscription,
	createWasmStreamDescriptors,
	encodeStunRequest,
	encodeXorRelayEndpoint,
	isAllocateOrBindingSuccess,
	isWhatsappPong,
	MsgBindingRequest,
	MsgBindingSuccess,
	MsgWhatsappPing,
	parseStunErrorCode,
	stunAttr,
	stunFingerprint,
	WASM_STREAM_DESCRIPTORS_TEMPLATE
} from '../stun.js'
import {
	buildCompactRtcp208,
	buildCompactRtcp209,
	buildSenderReport,
	encodeRtpHeader,
	parseRtpHeader,
	RtpStream,
	rtpHeaderByteLength
} from '../rtp.js'

const kat = JSON.parse(readFileSync(new URL('./kats.json', import.meta.url), 'utf8'))
const hex = s => Buffer.from(s, 'hex')
const h = buf => Buffer.from(buf).toString('hex')
const tx12 = hex(kat.stun.tx)

test('HKDF-SHA256 master derivation matches the reference (wahkdf)', () => {
	const master = hkdfSha256(Buffer.alloc(32), hex(kat.inputs.callKey), kat.inputs.peerLid, 46)
	assert.equal(h(master), kat.wahkdf.okm46)
	assert.equal(h(master.subarray(0, 16)), kat.wahkdf.masterKey)
	assert.equal(h(master.subarray(16, 30)), kat.wahkdf.masterSalt)
})

test('E2E SRTP keys, RTP IV and ciphertext match the reference (e2e_srtp)', () => {
	const peer = deriveE2eKeys(hex(kat.inputs.callKey), kat.inputs.peerLid)
	const self = deriveE2eKeys(hex(kat.inputs.callKey), kat.inputs.selfLid)
	assert.equal(h(peer.cipherKey), kat.e2e_srtp.peer_cipherKey)
	assert.equal(h(peer.salt), kat.e2e_srtp.peer_salt)
	assert.equal(h(peer.authKey), kat.e2e_srtp.peer_authKey)
	assert.equal(h(self.cipherKey), kat.e2e_srtp.self_cipherKey)
	assert.equal(h(self.salt), kat.e2e_srtp.self_salt)
	assert.equal(h(self.authKey), kat.e2e_srtp.self_authKey)

	const iv = buildE2eRtpIv(peer.salt, kat.inputs.ssrc, kat.inputs.roc, kat.inputs.seq)
	assert.equal(h(iv), kat.e2e_srtp.rtpIv)

	const cipher = cryptPayload(peer, kat.inputs.ssrc, kat.inputs.seq, kat.inputs.roc, hex(kat.inputs.payload))
	assert.equal(h(cipher), kat.e2e_srtp.cipher_out)
	// AES-CTR is symmetric: decrypting the ciphertext yields the payload back.
	assert.equal(h(cryptPayload(peer, kat.inputs.ssrc, kat.inputs.seq, kat.inputs.roc, cipher)), kat.inputs.payload)
})

test('WARP MESSAGE-INTEGRITY tag matches the reference (warp_mi_tag4)', () => {
	const authKey = hex(kat.e2e_srtp.peer_authKey)
	const packet = hex(kat.inputs.samplePacket)
	const tag = computeWarpMiTag(authKey, packet, kat.inputs.roc)
	assert.equal(h(tag), kat.e2e_srtp.warp_mi_tag4)
	assert.equal(h(appendWarpMiTag(authKey, packet, kat.inputs.roc)), kat.inputs.samplePacket + kat.e2e_srtp.warp_mi_tag4)
	assert.equal(verifyWarpMiTag(authKey, packet, kat.inputs.roc, tag), true)
	assert.equal(verifyWarpMiTag(authKey, packet, kat.inputs.roc + 1, tag), false)
})

test('HBH key schedule, AES-ICM nonce and ciphertext match the reference (hbh_srtp)', () => {
	const hbhKey = hex(kat.inputs.hbhKey)
	const uplink = deriveHbhSrtpKey(hbhKey, 'uplink')
	assert.equal(h(uplink), kat.hbh_srtp.uplinkKey30)

	const keying = keyingFromHbhKey(uplink)
	assert.equal(h(keying.masterKey), kat.hbh_srtp.masterKey)
	assert.equal(h(keying.masterSalt), kat.hbh_srtp.masterSalt)

	const session = expandLibsrtpSessionKeys(keying)
	assert.equal(h(session.sessionKey), kat.hbh_srtp.sessionKey)
	assert.equal(h(session.sessionSalt), kat.hbh_srtp.sessionSalt)
	assert.equal(h(session.authKey), kat.hbh_srtp.authKey)

	const nonce = buildRtpIcmNonce(kat.inputs.ssrc, kat.inputs.seq)
	assert.equal(h(nonce), kat.hbh_srtp.rtpIcmNonce)

	const out = cryptRtpPayloadHbh(session, kat.inputs.ssrc, kat.inputs.seq, hex(kat.inputs.payload))
	assert.equal(h(out), kat.hbh_srtp.cipher_out)
})

test('SRTCP round-trips and authenticates', () => {
	const keys = deriveE2eSrtcpKeys(hex(kat.inputs.callKey), kat.inputs.selfLid)
	const sr = buildSenderReport(kat.inputs.ssrc, { packetsSent: 5, octetsSent: 600, rtpTimestamp: 1600 }, kat.rtcp.nowMs)
	const protectedPkt = protectSrtcp(keys, kat.inputs.ssrc, 1, sr)
	const opened = unprotectSrtcp(keys, kat.inputs.ssrc, protectedPkt)
	assert.ok(opened)
	assert.equal(opened.index, 1)
	assert.equal(h(opened.rtcp), h(sr))

	const tampered = Buffer.from(protectedPkt)
	tampered[tampered.length - 1] ^= 0xff
	assert.equal(unprotectSrtcp(keys, kat.inputs.ssrc, tampered), null)
})

test('SSRC derivation matches the reference (voip_crypto)', () => {
	assert.equal(deriveParticipantSsrc(kat.inputs.callId, kat.inputs.peerLid, 0), kat.voip_crypto.ssrc_slot0)
	assert.equal(deriveParticipantSsrc(kat.inputs.callId, kat.inputs.peerLid, 1), kat.voip_crypto.ssrc_slot1)
	const ssrcs = deriveRelayStreamSsrcs(kat.inputs.callId, kat.inputs.peerLid)
	assert.equal(ssrcs.length, 9)
	assert.equal(ssrcs[0], kat.voip_crypto.ssrc_slot0)
	assert.equal(ssrcs[1], kat.voip_crypto.ssrc_slot1)
	assert.equal(new Set(ssrcs).size, 9)
})

test('participant id formatting follows the reference convention', () => {
	assert.equal(formatParticipantId('111111111111111@lid'), '111111111111111:0@lid')
	assert.equal(formatParticipantId('111111111111111:0@lid'), '111111111111111:0@lid')
	assert.equal(formatParticipantId('111111111111111:3@lid/device'), '111111111111111:3@lid')
	assert.equal(formatParticipantId('5511999999999@s.whatsapp.net'), '5511999999999@s.whatsapp.net')
	assert.deepEqual(participantIdVariants('222222222222222:0@lid'), ['222222222222222:0@lid', '222222222222222@lid'])
})

test('STUN attribute, fingerprint, endpoint and sender subscription match the reference', () => {
	assert.equal(stunFingerprint(Buffer.from('abc')), kat.stun.crc32_abc)
	assert.equal(h(stunAttr(0x4000, hex(kat.stun.relayToken))), kat.stun.attr_token)

	const endpoint = encodeXorRelayEndpoint('157.240.226.133', 3478)
	assert.ok(endpoint)
	assert.equal(h(endpoint), kat.stun.xorEndpoint)

	assert.equal(h(createNativeSenderSubscription(kat.inputs.ssrc)), kat.stun.nativeSenderSub)
})

test('STUN requests with MESSAGE-INTEGRITY and FINGERPRINT match the reference', () => {
	const miKey = hex(kat.stun.miKey)
	const token = hex(kat.stun.relayToken)
	const attrs = stunAttr(0x4000, token)

	assert.equal(h(encodeStunRequest(0x0003, tx12, attrs, miKey, false)), kat.stun.minimalMi)
	assert.equal(h(encodeStunRequest(0x0003, tx12, attrs, miKey, true)), kat.stun.withFp)
})

test('WASM allocate and consent ping match the reference', () => {
	const endpoint = encodeXorRelayEndpoint('157.240.226.133', 3478)
	const alloc = buildWasmStunAllocateRequestTemplate(tx12, hex(kat.stun.relayToken), endpoint, hex(kat.stun.miKey))
	assert.equal(h(alloc), kat.stun.wasmAllocate)

	const ping = buildWhatsappPing(tx12)
	assert.equal(h(ping), kat.stun.ping)
	assert.equal(h(ping.subarray(0, 2)), h(Buffer.from([MsgWhatsappPing >> 8, MsgWhatsappPing & 0xff])))
	assert.equal(isWhatsappPong(ping, tx12), false)
})

test('stream descriptors rebuilt from SSRCs equal the WA-Web template', () => {
	// Recover the SSRCs embedded in the template, then re-encode from scratch.
	const ssrcs = []
	for (let off = 0; off < WASM_STREAM_DESCRIPTORS_TEMPLATE.length; ) {
		assert.equal(WASM_STREAM_DESCRIPTORS_TEMPLATE[off], 0x0a)
		const len = WASM_STREAM_DESCRIPTORS_TEMPLATE[off + 1]
		const inner = WASM_STREAM_DESCRIPTORS_TEMPLATE.subarray(off + 2, off + 2 + len)
		let ssrc = 0
		for (let i = 0; i < inner.length; ) {
			const tag = inner[i]
			if (tag === 0x18) {
				let shift = 0n
				let value = 0n
				let j = i + 1
				for (; j < inner.length; j++) {
					value |= BigInt(inner[j] & 0x7f) << shift
					if (!(inner[j] & 0x80)) {
						break
					}
					shift += 7n
				}
				ssrc = Number(value)
				i = j + 1
			} else {
				i += 2
			}
		}
		ssrcs.push(ssrc)
		off += 2 + len
	}
	assert.equal(ssrcs.length, 9)
	const rebuilt = createWasmStreamDescriptors(ssrcs)
	assert.equal(h(rebuilt), h(WASM_STREAM_DESCRIPTORS_TEMPLATE))
})

test('binding success replies to a binding request', () => {
	const request = encodeStunRequest(MsgBindingRequest, tx12, Buffer.alloc(0), hex(kat.stun.miKey), true)
	assert.equal(isAllocateOrBindingSuccess(request), false)
	const reply = buildBindingSuccess(request, hex(kat.stun.miKey))
	assert.ok(reply)
	assert.equal(((reply[0] & 0x3f) << 8) | reply[1], MsgBindingSuccess)
	assert.equal(h(reply.subarray(8, 20)), kat.stun.tx)
	assert.equal(isAllocateOrBindingSuccess(reply), true)
})

test('RTP headers match the reference (speech 16B / DTX 20B)', () => {
	const speech = encodeRtpHeader({
		ssrc: kat.inputs.ssrc,
		sequenceNumber: 1,
		timestamp: 0,
		payloadType: 120,
		marker: true,
		extensionWord: null
	})
	assert.equal(h(speech), kat.rtp.speechHeader16)
	assert.equal(rtpHeaderByteLength(speech), 16)

	const dtx = encodeRtpHeader({
		ssrc: kat.inputs.ssrc,
		sequenceNumber: 2,
		timestamp: 320,
		payloadType: 120,
		marker: false,
		extensionWord: 0x30010000
	})
	assert.equal(h(dtx), kat.rtp.dtxHeader20)
	assert.equal(rtpHeaderByteLength(dtx), 20)

	const parsed = parseRtpHeader(dtx)
	assert.equal(parsed.sequenceNumber, 2)
	assert.equal(parsed.timestamp, 320)
	assert.equal(parsed.ssrc, kat.inputs.ssrc)
	assert.equal(parsed.payloadType, 120)
	assert.equal(parsed.marker, false)
})

test('RTP sequencer advances seq/timestamp per packet', () => {
	const stream = new RtpStream(kat.inputs.ssrc, 320)
	const first = stream.nextPacket(false)
	const second = stream.nextPacket(false)
	assert.equal(first.sequenceNumber, 1)
	assert.equal(second.sequenceNumber, 2)
	assert.equal(first.timestamp, 0)
	assert.equal(second.timestamp, 320)
})

test('RTCP reports match the reference (SR / compact 208 / 209)', () => {
	const sr = buildSenderReport(
		kat.inputs.ssrc,
		{ packetsSent: 5, octetsSent: 600, rtpTimestamp: 1600 },
		kat.rtcp.nowMs
	)
	assert.equal(h(sr), kat.rtcp.senderReport)
	assert.equal(h(buildCompactRtcp208(kat.inputs.ssrc, kat.rtcp.remoteSsrc)), kat.rtcp.compact208)
	assert.equal(h(buildCompactRtcp209(kat.inputs.ssrc)), kat.rtcp.compact209)
})

test('ROC trackers wrap at the 16-bit boundary', () => {
	const tx = new RocTracker()
	assert.equal(tx.advance(0xfffe), 0)
	assert.equal(tx.advance(0xffff), 0)
	assert.equal(tx.advance(0x0001), 1)

	const rx = new RecvRocTracker()
	assert.equal(rx.estimateRoc(5), 0)
	rx.commitRoc(0, 0xffff)
	assert.equal(rx.estimateRoc(0x0001), 1)
	assert.equal(rx.estimateRoc(0xfffe), 0)
})

test('AES-CM KDF is label-separated', () => {
	const key = Buffer.alloc(16, 1)
	const salt = Buffer.alloc(14, 2)
	assert.notEqual(h(aesCmKdf(key, salt, 0x00, 16)), h(aesCmKdf(key, salt, 0x01, 16)))
	assert.equal(aesCmKdf(key, salt, 0x00, 16).length, 16)
	assert.equal(aesCmKdf(key, salt, 0x01, 20).length, 20)
})
