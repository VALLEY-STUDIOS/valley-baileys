/**
 * Multi-participant media, ported from meowcaller's `group_media_receive.go` and
 * `relay/group_forwarding.go`.
 *
 * On a group call the relay bridges every participant's streams to every other one, so a
 * single socket carries RTP from N participants. Packets from a bridged participant are
 * prefixed with a forwarding header (marker 0x09) that has to be stripped before the RTP
 * header, and each participant's payload is protected with keys derived from the shared
 * epoch key and that participant's device-qualified id.
 */
import { EventEmitter } from 'events'
import { deriveE2eSrtcpKeys, unprotectSrtcp } from './crypto.js'
import { FRAME_INTERVAL_MS, FRAME_SAMPLES, KEEPALIVE_INTERVAL_MS, MediaPipeline, RTCP_INTERVAL_MS } from './media.js'
import { buildCompactRtcp208, buildSenderReport, isRtcpPacket, isRtpVersion2 } from './rtp.js'
import { APP_DATA_SLOT_WORD, VIDEO_SLOT_WORD, deriveParticipantSsrc, deriveRelayStreamSsrcs, formatParticipantId } from './ssrc.js'
import { buildBindingSuccess, buildWhatsappPing, isStunPacket, stunMessageType, MsgBindingRequest } from './stun.js'

export const GROUP_FORWARDING_MARKER = 0x09

/** Forwarding header sizes by subtype byte; anything else is a protocol we do not speak. */
const GROUP_FORWARDING_HEADER_BYTES = { 2: 8, 4: 12, 7: 18 }

/**
 * Strips a relay forwarding header. Ordinary RTP is returned unchanged.
 * @param {Buffer} packet
 * @returns {{payload: Buffer, wrapped: boolean, valid: boolean}}
 */
export const unwrapGroupForwardingPacket = packet => {
	if (!packet?.length || packet[0] !== GROUP_FORWARDING_MARKER) {
		return { payload: packet, wrapped: false, valid: true }
	}
	if (packet.length < 2) {
		return { payload: null, wrapped: true, valid: false }
	}
	const headerBytes = GROUP_FORWARDING_HEADER_BYTES[packet[1]]
	if (!headerBytes) {
		return { payload: null, wrapped: true, valid: false }
	}
	if (packet.length < headerBytes + 12 || packet[headerBytes] >> 6 !== 2) {
		return { payload: null, wrapped: true, valid: false }
	}
	return { payload: packet.subarray(headerBytes), wrapped: true, valid: true }
}

const rtcpSenderSsrc = packet => (packet.length >= 8 ? packet.readUInt32BE(4) : undefined)

/**
 * One participant device of a group call: its derived SSRCs, receive pipelines and the
 * key material of the current epoch.
 */
class GroupParticipant {
	constructor({ callId, deviceJid, userJid, pid, epochKey, logger }) {
		this.deviceJid = deviceJid
		this.userJid = userJid
		this.pid = pid
		this.participantId = formatParticipantId(deviceJid)
		this.streamSsrcs = deriveRelayStreamSsrcs(callId, this.participantId)
		this.videoSsrc = deriveParticipantSsrc(callId, this.participantId, VIDEO_SLOT_WORD)
		this.appDataSsrc = deriveParticipantSsrc(callId, this.participantId, APP_DATA_SLOT_WORD)
		this.audioSsrc = this.streamSsrcs[0]
		this.logger = logger
		this.installKeys(epochKey)
	}

	installKeys(epochKey) {
		if (!epochKey) {
			return
		}
		this.pipeline = new MediaPipeline({
			callKey: epochKey,
			selfId: this.participantId,
			peerId: this.participantId,
			ssrc: this.audioSsrc,
			logger: this.logger
		})
		this.rtcpKeys = deriveE2eSrtcpKeys(epochKey, this.participantId)
	}

	unprotectAudio(packet) {
		return this.pipeline?.unprotectAudio(packet) ?? null
	}

	unprotectRtcp(packet) {
		if (!this.rtcpKeys) {
			return null
		}
		return unprotectSrtcp(this.rtcpKeys, this.audioSsrc, packet)?.rtcp ?? null
	}
}

/**
 * Drives the group relay socket: allocates with participant subscriptions, demuxes inbound
 * RTP by SSRC, decodes each participant separately and sends local audio on our own slot.
 */
export class GroupMediaSession extends EventEmitter {
	/**
	 * @param {object} options
	 * @param {import('./relay.js').RelayMediaChannel} options.channel
	 * @param {string} options.callId
	 * @param {string} options.selfJid
	 * @param {{name: string, encode(samples: Int16Array): Buffer, decode(payload: Buffer): Int16Array}} options.codec
	 * @param {{packet: Buffer, key: Buffer}} [options.allocate]
	 * @param {any} [options.logger]
	 */
	constructor({ channel, callId, selfJid, codec, allocate, logger }) {
		super()
		this.channel = channel
		this.callId = callId
		this.selfJid = selfJid
		this.selfId = formatParticipantId(selfJid)
		this.codec = codec
		this.allocate = allocate
		this.logger = logger
		this.participants = new Map()
		this.bySsrc = new Map()
		this.epochKey = null
		this.epochTransactionId = 0
		this.streamSsrcs = deriveRelayStreamSsrcs(callId, this.selfId)
		this.sendPipeline = null
		this.audioQueue = []
		this.audioListeners = new Set()
		this.timers = []
		this.unsubscribe = null
		this.running = false
		this.packetsDropped = 0
	}

	/** Installs a new shared epoch; higher transaction ids replace the current one. */
	setEpoch(rawKey, transactionId = 0) {
		if (!rawKey?.length) {
			throw new Error('group media: empty epoch key')
		}
		if (transactionId && transactionId < this.epochTransactionId) {
			return false
		}
		this.epochKey = Buffer.from(rawKey)
		this.epochTransactionId = transactionId || this.epochTransactionId
		this.sendPipeline = new MediaPipeline({
			callKey: this.epochKey,
			selfId: this.selfId,
			peerId: this.selfId,
			ssrc: this.streamSsrcs[0],
			logger: this.logger
		})
		for (const participant of this.participants.values()) {
			participant.installKeys(this.epochKey)
			this.indexParticipant(participant)
		}
		this.emit('epoch', { callId: this.callId, transactionId: this.epochTransactionId })
		return true
	}

	/**
	 * Replaces the roster of remote devices.
	 * @param {object[]} roster `[{ jid, devices: [{ jid, pid }] }]`
	 */
	applyRoster(roster) {
		const wanted = new Map()
		for (const participant of roster ?? []) {
			for (const device of participant.devices ?? []) {
				if (!device?.jid) {
					continue
				}
				const participantId = formatParticipantId(device.jid)
				if (participantId === this.selfId) {
					continue
				}
				wanted.set(device.jid, { deviceJid: device.jid, userJid: participant.jid, pid: device.pid })
			}
		}
		for (const [deviceJid, entry] of this.participants) {
			if (!wanted.has(deviceJid)) {
				this.unindexParticipant(entry)
				this.participants.delete(deviceJid)
				this.emit('participant-left', { callId: this.callId, deviceJid, pid: entry.pid })
			}
		}
		for (const [deviceJid, entry] of wanted) {
			let participant = this.participants.get(deviceJid)
			if (!participant) {
				participant = new GroupParticipant({
					callId: this.callId,
					deviceJid,
					userJid: entry.userJid,
					pid: entry.pid,
					epochKey: this.epochKey,
					logger: this.logger
				})
				this.participants.set(deviceJid, participant)
				this.emit('participant-joined', { callId: this.callId, deviceJid, pid: entry.pid })
			} else if (entry.pid !== undefined) {
				participant.pid = entry.pid
			}
			this.indexParticipant(participant)
		}
		return this.participantCount
	}

	indexParticipant(participant) {
		this.bySsrc.set(participant.audioSsrc, participant)
		this.bySsrc.set(participant.videoSsrc, participant)
		this.bySsrc.set(participant.appDataSsrc, participant)
	}

	unindexParticipant(participant) {
		for (const ssrc of [participant.audioSsrc, participant.videoSsrc, participant.appDataSsrc]) {
			if (this.bySsrc.get(ssrc) === participant) {
				this.bySsrc.delete(ssrc)
			}
		}
	}

	get participantCount() {
		return this.participants.size
	}

	/** SSRCs the allocate advertises as our own streams. */
	get localStreamSsrcs() {
		return this.streamSsrcs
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
		this.audioQueue = []
	}

	setAudioSource(source) {
		this.audioSource = source
	}

	pushAudio(frame) {
		if (this.audioQueue.length >= 50) {
			this.audioQueue.shift()
		}
		this.audioQueue.push(frame)
	}

	onAudio(listener) {
		this.audioListeners.add(listener)
		return () => this.audioListeners.delete(listener)
	}

	handlePacket(raw) {
		const { payload, valid } = unwrapGroupForwardingPacket(raw)
		if (!valid) {
			this.packetsDropped++
			return
		}
		if (isStunPacket(payload)) {
			this.handleStun(payload)
			return
		}
		if (isRtcpPacket(payload)) {
			this.handleRtcp(payload)
			return
		}
		if (!isRtpVersion2(payload)) {
			return
		}
		this.handleRtp(payload)
	}

	handleRtp(packet) {
		const ssrc = packet.readUInt32BE(8)
		const participant = this.bySsrc.get(ssrc)
		if (!participant) {
			this.packetsDropped++
			return
		}
		const unprotected = participant.unprotectAudio(packet)
		if (!unprotected) {
			return
		}
		if (ssrc !== participant.audioSsrc) {
			// Video/app-data payloads are surfaced raw; decoding them is up to the caller.
			this.emit('stream', { callId: this.callId, deviceJid: participant.deviceJid, ssrc, payload: unprotected.payload })
			return
		}
		let samples
		try {
			samples = this.codec.decode(unprotected.payload)
		} catch (err) {
			this.logger?.debug?.({ err }, 'group audio decode failed')
			return
		}
		const event = {
			callId: this.callId,
			deviceJid: participant.deviceJid,
			userJid: participant.userJid,
			participantId: participant.participantId,
			pid: participant.pid,
			samples,
			header: unprotected.header
		}
		for (const listener of this.audioListeners) {
			try {
				listener(event)
			} catch (err) {
				this.logger?.debug?.({ err }, 'group audio listener failed')
			}
		}
		this.emit('audio', event)
	}

	handleRtcp(packet) {
		const senderSsrc = rtcpSenderSsrc(packet)
		const participant = senderSsrc === undefined ? undefined : this.bySsrc.get(senderSsrc)
		if (!participant) {
			return
		}
		const plain = participant.unprotectRtcp(packet)
		if (plain) {
			this.emit('rtcp', { callId: this.callId, deviceJid: participant.deviceJid, rtcp: plain })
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

	sendKeepalive() {
		if (this.allocate?.packet) {
			this.channel.send(this.allocate.packet).catch(() => {})
		}
		const txId = Buffer.from(Array.from({ length: 12 }, () => Math.floor(Math.random() * 256)))
		this.channel.send(buildWhatsappPing(txId)).catch(() => {})
	}

	sendFrame() {
		if (!this.sendPipeline) {
			return
		}
		let frame = null
		try {
			frame = this.audioSource?.() ?? this.audioQueue.shift() ?? null
		} catch (err) {
			this.logger?.debug?.({ err }, 'group audio source failed')
		}
		if (!frame) {
			frame = new Int16Array(FRAME_SAMPLES)
		}
		let payload
		try {
			payload = this.codec.encode(frame)
		} catch (err) {
			this.logger?.debug?.({ err }, 'group audio encode failed')
			return
		}
		const packet = this.sendPipeline.protectAudio(payload)
		this.channel.send(packet).catch(err => this.logger?.debug?.({ err }, 'group media send failed'))
	}

	sendRtcp() {
		if (!this.sendPipeline) {
			return
		}
		const ssrc = this.streamSsrcs[0]
		const report = buildSenderReport(ssrc, this.sendPipeline.senderStats, Date.now())
		const compact = buildCompactRtcp208(ssrc, ssrc)
		for (const rtcp of [report, compact]) {
			this.channel.send(this.sendPipeline.protectRtcp(rtcp)).catch(() => {})
		}
	}
}
