/**
 * Call media pipeline: frame pacing, E2E-SRTP protection, relay keepalive and inbound
 * classification, mirroring meowcaller's engine_media loop.
 *
 * Wire recipe (see datasheets in the Go reference):
 *  - the relay only bridges the peer's media after a consent ping (STUN 0x0801), so an
 *    allocate + ping goes out before the first RTP packet and repeats at 1 Hz;
 *  - RTP is sent frame-paced from the moment the relay connects (silence until the app
 *    provides audio), because the relay learns our SSRC from the first packet;
 *  - inbound STUN binding requests get a binding-success reply or the relay drops the
 *    binding; inbound RTP is authenticated with the WARP MI tag before decryption;
 *  - RTCP sender reports go out every 1.5 s.
 *
 * The audio codec is pluggable: WhatsApp's default MLow codec is not implemented here,
 * so a session needs either an Opus codec (see `loadOpusCodec`) or a custom
 * implementation of `{ encode(samples), decode(payload) }`.
 */
import {
	RecvRocTracker,
	RocTracker,
	WARP_MI_TAG_LEN,
	appendWarpMiTag,
	cryptPayload,
	deriveE2eKeys,
	deriveE2eSrtcpKeys,
	protectSrtcp,
	unprotectSrtcp,
	verifyWarpMiTag
} from './crypto.js'
import { RtpStream, buildCompactRtcp208, buildSenderReport, encodeRtpHeader, isRtcpPacket, isRtpVersion2, parseRtpHeader, rtpHeaderByteLength } from './rtp.js'
import { buildBindingSuccess, buildWhatsappPing, isStunPacket, stunMessageType, MsgBindingRequest } from './stun.js'

export const SAMPLE_RATE = 16000
export const FRAME_SAMPLES = 960
export const FRAME_INTERVAL_MS = (FRAME_SAMPLES * 1000) / SAMPLE_RATE
export const RTCP_INTERVAL_MS = 1500
export const KEEPALIVE_INTERVAL_MS = 1000

/**
 * Per-participant RTP/RTCP protection for one stream (audio by default).
 * Ported from meowcaller's MediaPipeline.
 */
export class MediaPipeline {
	constructor({ callKey, selfId, peerId, ssrc, samplesPerPacket = FRAME_SAMPLES, logger }) {
		this.sendKeys = deriveE2eKeys(callKey, selfId)
		this.recvKeys = deriveE2eKeys(callKey, peerId)
		this.sendRtcpKeys = deriveE2eSrtcpKeys(callKey, selfId)
		this.recvRtcpKeys = deriveE2eSrtcpKeys(callKey, peerId)
		this.stream = new RtpStream(ssrc, samplesPerPacket)
		this.logger = logger
		this.sendRoc = new RocTracker()
		this.recvRoc = new RecvRocTracker()
		this.srtcpIndex = 0
		this.packetsSent = 0
		this.octetsSent = 0
		this.rtpTimestamp = 0
	}

	/** Wraps a codec payload in RTP, encrypts it and appends the WARP MI tag. */
	protectAudio(payload, marker = false) {
		const header = this.stream.nextPacket(marker)
		return this.protectRtp(header, payload)
	}

	/** Protects a caller-built header (video/app-data streams manage their own sequencer). */
	protectRtp(header, payload) {
		const roc = this.sendRoc.advance(header.sequenceNumber)
		const encrypted = cryptPayload(this.sendKeys, header.ssrc, header.sequenceNumber, roc, payload)
		const packet = Buffer.concat([encodeRtpHeader(header), encrypted])
		const out = appendWarpMiTag(this.sendKeys.authKey, packet, roc, WARP_MI_TAG_LEN)
		this.packetsSent++
		this.octetsSent += payload.length
		this.rtpTimestamp = header.timestamp >>> 0
		return out
	}

	/**
	 * Authenticates the WARP MI tag, parses the header and decrypts the payload.
	 * @returns {{header: object, payload: Buffer} | null} null on a malformed or forged packet
	 */
	unprotectAudio(packet) {
		if (packet.length < 12 + WARP_MI_TAG_LEN) {
			return null
		}
		const withoutTag = packet.subarray(0, packet.length - WARP_MI_TAG_LEN)
		const header = parseRtpHeader(withoutTag)
		const headerLen = rtpHeaderByteLength(withoutTag)
		if (!header || headerLen == null || withoutTag.length <= headerLen) {
			return null
		}
		const roc = this.recvRoc.estimateRoc(header.sequenceNumber)
		const tag = packet.subarray(withoutTag.length)
		if (!verifyWarpMiTag(this.recvKeys.authKey, withoutTag, roc, tag, WARP_MI_TAG_LEN)) {
			return null
		}
		this.recvRoc.commitRoc(roc, header.sequenceNumber)
		const payload = cryptPayload(
			this.recvKeys,
			header.ssrc,
			header.sequenceNumber,
			roc,
			withoutTag.subarray(headerLen)
		)
		return { header, payload }
	}

	/** Encrypts + authenticates one RTCP packet under the send-side SRTCP keys. */
	protectRtcp(rtcp) {
		const out = protectSrtcp(this.sendRtcpKeys, this.stream.ssrc, this.srtcpIndex++, rtcp)
		return out
	}

	/** Authenticates + decrypts one inbound SRTCP packet. @returns {Buffer | null} */
	unprotectRtcp(packet) {
		const result = unprotectSrtcp(this.recvRtcpKeys, this.stream.ssrc, packet)
		return result?.rtcp ?? null
	}

	get senderStats() {
		return {
			packetsSent: this.packetsSent,
			octetsSent: this.octetsSent,
			rtpTimestamp: this.rtpTimestamp
		}
	}
}

/**
 * Drives one relay media channel: keepalive, frame pacing, RTCP and inbound dispatch.
 * Audio in/out goes through the injected codec.
 */
export class CallMediaSession {
	/**
	 * @param {object} options
	 * @param {import('./relay.js').RelayMediaChannel} options.channel
	 * @param {MediaPipeline} options.pipeline
	 * @param {{name: string, encode(samples: Int16Array): Buffer, decode(payload: Buffer): Int16Array}} options.codec
	 * @param {{packet: Buffer, key: Buffer}} [options.allocate] relay allocate request to refresh
	 * @param {any} [options.logger]
	 */
	constructor({ channel, pipeline, codec, allocate, logger }) {
		this.channel = channel
		this.pipeline = pipeline
		this.codec = codec
		this.allocate = allocate
		this.logger = logger
		this.audioSource = null
		this.audioListeners = new Set()
		this.timers = []
		this.unsubscribe = null
		this.running = false
	}

	start() {
		if (this.running) {
			return
		}
		this.running = true
		this.unsubscribe = this.channel.onPacket(packet => this.handlePacket(packet))

		this.sendKeepalive()
		this.timers.push(setInterval(() => this.sendKeepalive(), KEEPALIVE_INTERVAL_MS))
		this.timers.push(setInterval(() => this.sendFrame(), FRAME_INTERVAL_MS))
		this.timers.push(setInterval(() => this.sendRtcp(), RTCP_INTERVAL_MS))
	}

	async stop() {
		if (!this.running) {
			return
		}
		this.running = false
		for (const timer of this.timers) {
			clearInterval(timer)
		}
		this.timers = []
		this.unsubscribe?.()
		this.unsubscribe = null
		this.audioListeners.clear()
	}

	/** @param {(() => Int16Array | null) | null} source returns the next PCM frame or null for silence */
	setAudioSource(source) {
		this.audioSource = source
	}

	/** Subscribes to decoded inbound PCM frames. @returns {() => void} unsubscribe */
	onAudio(listener) {
		this.audioListeners.add(listener)
		return () => this.audioListeners.delete(listener)
	}

	sendKeepalive() {
		if (this.allocate?.packet) {
			this.channel.send(this.allocate.packet).catch(() => {})
		}
		const txId = Buffer.from(Array.from({ length: 12 }, () => Math.floor(Math.random() * 256)))
		this.channel.send(buildWhatsappPing(txId)).catch(() => {})
	}

	sendFrame() {
		let frame = null
		try {
			frame = this.audioSource?.() ?? null
		} catch (err) {
			this.logger?.debug?.({ err }, 'call audio source failed')
		}
		if (!frame) {
			frame = new Int16Array(FRAME_SAMPLES)
		}
		let payload
		try {
			payload = this.codec.encode(frame)
		} catch (err) {
			this.logger?.debug?.({ err }, 'call audio encode failed')
			return
		}
		const packet = this.pipeline.protectAudio(payload)
		this.channel.send(packet).catch(err => this.logger?.debug?.({ err }, 'call media send failed'))
	}

	sendRtcp() {
		const nowMs = Date.now()
		const sr = buildSenderReport(this.pipeline.stream.ssrc, this.pipeline.senderStats, nowMs)
		const compact = buildCompactRtcp208(this.pipeline.stream.ssrc, this.pipeline.stream.ssrc)
		for (const rtcp of [sr, compact]) {
			const packet = this.pipeline.protectRtcp(rtcp)
			this.channel.send(packet).catch(err => this.logger?.debug?.({ err }, 'call rtcp send failed'))
		}
	}

	/** Classifies one inbound relay payload: STUN, RTCP or RTP. */
	handlePacket(packet) {
		if (isStunPacket(packet)) {
			this.handleStun(packet)
			return
		}
		if (isRtcpPacket(packet)) {
			this.pipeline.unprotectRtcp(packet)
			return
		}
		if (!isRtpVersion2(packet)) {
			return
		}
		const unprotected = this.pipeline.unprotectAudio(packet)
		if (!unprotected) {
			return
		}
		let samples
		try {
			samples = this.codec.decode(unprotected.payload)
		} catch (err) {
			this.logger?.debug?.({ err }, 'call audio decode failed')
			return
		}
		for (const listener of this.audioListeners) {
			try {
				listener(samples, unprotected.header)
			} catch (err) {
				this.logger?.debug?.({ err }, 'call audio listener failed')
			}
		}
	}

	handleStun(packet) {
		if (stunMessageType(packet) !== MsgBindingRequest || !this.allocate?.key) {
			return
		}
		const reply = buildBindingSuccess(packet, this.allocate.key)
		if (reply) {
			this.channel.send(reply).catch(() => {})
		}
	}
}
