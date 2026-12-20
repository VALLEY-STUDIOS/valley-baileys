/**
 * One call's lifecycle: signaling state, relay allocation and the media session.
 *
 * The session is transport-agnostic. The socket layer supplies `sendNode` (to emit call
 * stanzas), `decryptCallKey` (libsignal, to recover the 32-byte call key from an inbound
 * <enc>) and `connectRelay` (opens a RelayMediaChannel to a relay endpoint), so the state
 * machine can be exercised without a live socket.
 */
import { EventEmitter } from 'node:events'

import { MediaPipeline, CallMediaSession, FRAME_SAMPLES } from './media.js'
import {
	buildAccept,
	buildHeartbeat,
	buildMuteV2,
	buildRelayLatency,
	buildReject,
	buildTerminate,
	buildTransport,
	CALL_CAPABILITY_OFFER,
	chooseRelayEndpoint,
	parseOffer
} from './signaling.js'
import { deriveParticipantSsrc, formatParticipantId } from './ssrc.js'
import { buildWasmStunAllocateRequest, encodeXorRelayEndpoint } from './stun.js'

/** Call lifecycle states emitted by `CallSession`. */
export const CALL_STATE = {
	RINGING: 'ringing',
	OFFERING: 'offering',
	CONNECTING: 'connecting',
	CONNECTED: 'connected',
	ENDED: 'ended'
}

export const CALL_HEARTBEAT_INTERVAL_MS = 5000

/** One second of queued audio; a stalled producer must not grow the queue without bound. */
const MAX_QUEUED_FRAMES = 50

const randomTransactionId = () => {
	const id = Buffer.alloc(12)
	for (let i = 0; i < id.length; i++) {
		id[i] = Math.floor(Math.random() * 256)
	}
	return id
}

/**
 * Builds the STUN allocate for one relay endpoint. The allocate is also the keepalive
 * packet the media session re-sends every second.
 * @returns {{packet: Buffer, key: Buffer} | null}
 */
export const buildRelayAllocate = ({ relay, endpoint, ssrcs, transactionId = randomTransactionId() }) => {
	if (!relay?.key || !endpoint) {
		return null
	}
	const token = relay.tokens?.[endpoint.tokenId]
	if (!token) {
		return null
	}
	const endpointXor = encodeXorRelayEndpoint(endpoint.ipv4, endpoint.port)
	if (!endpointXor) {
		return null
	}
	return {
		packet: buildWasmStunAllocateRequest(transactionId, token, endpointXor, ssrcs, relay.key),
		key: relay.key
	}
}

export class CallSession extends EventEmitter {
	/**
	 * @param {object} options
	 * @param {string} options.callId
	 * @param {string} options.peerJid
	 * @param {string} options.callCreator
	 * @param {boolean} [options.inbound]
	 * @param {(node: object) => Promise<void>} options.sendNode
	 * @param {(enc: Buffer, encType: string, peerJid: string) => Promise<Buffer>} [options.decryptCallKey]
	 * @param {(options: {host: string, port: number}) => Promise<import('./relay.js').RelayMediaChannel>} [options.connectRelay]
	 * @param {any} [options.logger]
	 */
	constructor({ callId, peerJid, callCreator, inbound = false, sendNode, decryptCallKey, connectRelay, logger }) {
		super()
		this.callId = callId
		this.peerJid = peerJid
		this.callCreator = callCreator || peerJid
		this.inbound = inbound
		this.sendNode = sendNode
		this.decryptCallKey = decryptCallKey
		this.connectRelay = connectRelay
		this.logger = logger

		this.state = inbound ? CALL_STATE.RINGING : CALL_STATE.OFFERING
		this.callKey = null
		this.relay = null
		this.video = false
		this.audioCodec = null
		this.media = null
		this.channel = null
		this.heartbeatTimer = null
		this.audioQueue = []
		this.muted = false
	}

	/** Idempotent transition that emits `state` with the previous state. */
	setState(state) {
		if (this.state === state) {
			return
		}
		const previous = this.state
		this.state = state
		this.emit('state', { callId: this.callId, state, previous })
	}

	/**
	 * Applies one inbound call action (already unwrapped from `<call>`).
	 * @param {{action: string, node: object}} action
	 */
	async handleAction({ action, node }) {
		switch (action) {
			case 'offer': {
				const offer = parseOffer(node)
				this.video = offer.video
				this.relay = offer.relay
				const inline = offer.deviceKeys[0]
				if (inline && this.decryptCallKey) {
					this.callKey = await this.decryptCallKey(inline.ciphertext, inline.encType, this.peerJid)
				}
				this.emit('offer', { callId: this.callId, peerJid: this.peerJid, video: offer.video, offer })
				return
			}
			case 'accept': {
				this.relay = parseOffer(node).relay
				this.setState(CALL_STATE.CONNECTING)
				this.emit('accept', { callId: this.callId, peerJid: this.peerJid })
				return
			}
			case 'preaccept': {
				// The peer's device picked up the offer and started preparing; media still waits for <accept>.
				this.emit('preaccept', { callId: this.callId, peerJid: this.peerJid })
				return
			}
			case 'transport': {
				this.emit('transport', { callId: this.callId, node })
				return
			}
			case 'relaylatency': {
				// Relay election: echo every <te> probe back so the caller can compare RTTs.
				for (const probe of (node.content ?? []).filter(child => child?.tag === 'te')) {
					const latency = Number.parseInt(probe.attrs?.latency ?? '', 10)
					const reply = buildRelayLatency({
						callId: this.callId,
						to: this.peerJid,
						callCreator: this.callCreator,
						latencyMs: Number.isFinite(latency) ? latency - 0x02000000 : 0,
						relayName: probe.attrs?.relay_name ?? '',
						addressBytes: Buffer.from(probe.content ?? [])
					})
					reply.attrs.id = `${this.callId}-rl-${probe.attrs?.relay_name ?? '0'}`
					await this.sendNode(reply)
				}
				return
			}
			case 'terminate':
			case 'reject': {
				await this.end(node.attrs?.reason || action)
				return
			}
			case 'mute_v2': {
				this.emit('mute', { callId: this.callId, muteState: node.attrs?.['mute-state'] })
				return
			}
			case 'heartbeat':
				return
			default:
				this.logger?.debug?.({ action, callId: this.callId }, 'call session: unhandled action')
		}
	}

	/** Answers an inbound offer with `<accept>` (relay election happens via relaylatency). */
	async accept({ audioRates = [8000, 16000] } = {}) {
		if (this.state !== CALL_STATE.RINGING && this.state !== CALL_STATE.OFFERING) {
			throw new Error(`baileys calls: cannot accept a call in state ${this.state}`)
		}
		await this.sendNode(
			buildAccept({
				callId: this.callId,
				to: this.peerJid,
				callCreator: this.callCreator,
				audioRates,
				capability: CALL_CAPABILITY_OFFER,
				video: this.video
			})
		)
		this.setState(CALL_STATE.CONNECTING)
	}

	/** Declines an inbound call. */
	async reject(reason = 'rejected') {
		await this.sendNode(
			buildReject({ callId: this.callId, to: this.peerJid, callCreator: this.callCreator, reason })
		).catch(() => {})
		await this.end(reason)
	}

	/** Hangs up. */
	async terminate(reason = 'terminated') {
		await this.sendNode(
			buildTerminate({ callId: this.callId, to: this.peerJid, callCreator: this.callCreator, reason })
		).catch(() => {})
		await this.end(reason)
	}

	/** Sends `<mute_v2>`; the media session keeps sending silence while muted. */
	async setMuted(muted) {
		this.muted = !!muted
		await this.sendNode(
			buildMuteV2({
				callId: this.callId,
				to: this.peerJid,
				callCreator: this.callCreator,
				muteState: this.muted ? 'muted' : 'unmuted'
			})
		)
	}

	/**
	 * Opens the relay transport and starts the media session.
	 * @param {object} options
	 * @param {string} options.selfId participant id used to derive E2E keys
	 * @param {object} options.codec `{ name, encode, decode }`
	 * @param {number} [options.ssrc] local audio SSRC (derived from the call id by default)
	 * @param {Buffer} [options.callKey] overrides the key recovered from the offer
	 */
	async connectMedia({ selfId, codec, ssrc, callKey }) {
		if (!this.relay) {
			throw new Error('baileys calls: no relay in the call offer')
		}
		const key = callKey ?? this.callKey
		if (!key) {
			throw new Error('baileys calls: no call key available for media')
		}
		const endpoint = chooseRelayEndpoint(this.relay, { inbound: this.inbound })
		if (!endpoint) {
			throw new Error('baileys calls: relay offer has no usable endpoint')
		}
		if (!this.connectRelay) {
			throw new Error('baileys calls: no relay connector configured')
		}

		const localSsrc = ssrc ?? deriveParticipantSsrc(this.callId, selfId, 0)
		this.channel = await this.connectRelay({ host: endpoint.ipv4, port: endpoint.port })
		const pipeline = new MediaPipeline({
			callKey: key,
			selfId: formatParticipantId(selfId),
			peerId: formatParticipantId(this.peerJid),
			ssrc: localSsrc,
			logger: this.logger
		})
		const allocate = buildRelayAllocate({ relay: this.relay, endpoint, ssrcs: [localSsrc] })
		this.media = new CallMediaSession({ channel: this.channel, pipeline, codec, allocate, logger: this.logger })
		this.media.setAudioSource(() => this.audioQueue.shift() ?? null)
this.media.onAudio((samples, header) => this.emit('audio', { callId: this.callId, samples, header }))
		this.media.start()
		this.startHeartbeat()
		this.setState(CALL_STATE.CONNECTED)
	}

	/** Queues one PCM frame (960 samples) for the next media tick; drops the oldest when full. */
	pushAudio(frame) {
		if (this.audioQueue.length >= MAX_QUEUED_FRAMES) {
			this.audioQueue.shift()
		}
		this.audioQueue.push(frame)
	}

	/** Replaces the default queue with a pull-based source (`() => Int16Array | null`). */
	setAudioSource(source) {
		this.media?.setAudioSource(source)
	}

	startHeartbeat() {
		if (this.heartbeatTimer) {
			return
		}
		this.heartbeatTimer = setInterval(() => {
			this.sendNode(
				buildHeartbeat({
					callId: this.callId,
					callCreator: this.callCreator,
					id: `${this.callId}-hb`
				})
			).catch(err => this.logger?.debug?.({ err }, 'call heartbeat failed'))
		}, CALL_HEARTBEAT_INTERVAL_MS)
	}

	/** Stops media and timers, then emits `ended` once. */
	async end(reason) {
		if (this.state === CALL_STATE.ENDED) {
			return
		}
		clearInterval(this.heartbeatTimer)
		this.heartbeatTimer = null
		await this.media?.stop().catch(() => {})
		await this.channel?.close().catch(() => {})
		this.media = null
		this.channel = null
		this.callKey = null
		this.audioQueue = []
		this.setState(CALL_STATE.ENDED)
		this.emit('ended', { callId: this.callId, reason })
	}
}

export { FRAME_SAMPLES }
