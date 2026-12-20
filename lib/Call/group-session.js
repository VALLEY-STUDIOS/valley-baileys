/**
 * Group-call session: roster, relay allocation and shared media key epochs.
 *
 * Ported from meowcaller's `engine_group_control.go` / `engine_group_relay.go`. A group
 * call differs from 1:1 in three ways: the roster arrives as `<group_info>` snapshots, the
 * relay is authoritative (allocated once and handed to every participant), and the media
 * key is a shared 32-byte epoch that is fanned out per device as `<enc_rekey>` stanzas.
 */
import { EventEmitter } from 'events'
import { randomBytes } from 'crypto'
import { GroupMediaSession } from './group-media.js'
import {
	CALL_ACTION_ENC_REKEY,
	CALL_ACTION_GROUP_UPDATE,
	buildActiveGroupAccept,
	buildActiveGroupPreaccept,
	buildGroupEncRekey,
	buildGroupInviteOffer,
	buildInitialGroupOffer,
	connectedRemoteParticipantPids,
	groupCallTo,
	groupRelayToRelay,
	groupRekeyRecipients,
	parseCallControlEnvelope,
	parseGroupCallEncRekey,
	parseGroupInviteSnapshot,
	parseGroupUpdate,
	parseInitialGroupCallAck
} from './group-signaling.js'
import { CALL_HEARTBEAT_INTERVAL_MS, CALL_STATE } from './session.js'
import { buildHeartbeat, buildMuteV2, buildReject, buildRelayLatency, buildTerminate, chooseRelayEndpoint } from './signaling.js'
import { APP_DATA_SLOT_WORD, deriveParticipantSsrc, deriveRelayStreamSsrcs, formatParticipantId } from './ssrc.js'
import { buildWasmGroupAllocateRequest, encodeXorRelayEndpoint } from './stun.js'

const randomTransactionId = () => randomBytes(12)

/** Allocates on the group relay, advertising our streams and subscribing to the roster's PIDs. */
export const buildGroupRelayAllocate = ({ relay, endpoint, streamSsrcs, appDataSsrc, participantPids, hbhFecSsrcs }) => {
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
		packet: buildWasmGroupAllocateRequest({
			transactionId: randomTransactionId(),
			relayToken: token,
			endpointXor,
			streamSsrcs,
			appDataSsrc,
			participantPids,
			hbhFecSsrcs,
			integrityKey: relay.key
		}),
		key: relay.key
	}
}

export class GroupCallSession extends EventEmitter {
	/**
	 * @param {object} options
	 * @param {string} options.callId
	 * @param {string} options.callCreator
	 * @param {string} options.selfJid
	 * @param {string} [options.groupJid]
	 * @param {boolean} [options.inbound]
	 * @param {boolean} [options.video]
	 * @param {(node: object) => Promise<void>} options.sendNode
	 * @param {(ciphertext: Buffer, encType: string, fromJid: string) => Promise<Buffer>} [options.decryptCallKey]
	 * @param {(deviceJids: string[], callKey: Buffer) => Promise<object[]>} [options.encryptCallKey]
	 * @param {(options: {host: string, port: number}) => Promise<object>} [options.connectRelay]
	 * @param {{name: string, encode(samples: Int16Array): Buffer, decode(payload: Buffer): Int16Array}} [options.codec]
	 * @param {boolean} [options.autoConnect] open media as soon as relay and epoch exist
	 * @param {any} [options.logger]
	 */
	constructor({
		callId,
		callCreator,
		selfJid,
		groupJid,
		inbound = false,
		video = false,
		codec = null,
		sendNode,
		decryptCallKey,
		encryptCallKey,
		connectRelay,
		autoConnect = true,
		logger
	}) {
		super()
		if (!callId) {
			throw new Error('group call: call id is required')
		}
		this.callId = callId
		this.callCreator = callCreator
		this.selfJid = selfJid
		this.groupJid = groupJid
		this.inbound = inbound
		this.video = video
		this.codec = codec
		this.sendNode = sendNode
		this.decryptCallKey = decryptCallKey
		this.encryptCallKey = encryptCallKey
		this.connectRelay = connectRelay
		this.autoConnect = autoConnect
		this.logger = logger
		this.state = inbound ? CALL_STATE.RINGING : CALL_STATE.OFFERING
		this.update = null
		this.relay = null
		this.epoch = null
		this.media = null
		this.channel = null
		this.heartbeatTimer = null
		this.rekeySeq = 0
		this.connected = false
	}

	get participants() {
		return this.update?.participants ?? []
	}

	get participantCount() {
		return this.participants.length
	}

	get connectedParticipants() {
		return this.participants.filter(participant => participant.state === 'connected')
	}

	/** Our own device-qualified participant id, the HKDF info for the send keys. */
	get selfId() {
		return formatParticipantId(this.selfJid)
	}

	/** Sends the initial group offer (caller side); the server answers with `<ack>`. */
	async sendInitialOffer({ participants, groupJid = this.groupJid, video = this.video }) {
		if (!participants?.length) {
			throw new Error('group call: an initial offer needs the participant roster')
		}
		this.update = { callId: this.callId, callCreator: this.callCreator, groupJid, participants, transactionId: 0 }
		await this.sendNode(
			buildInitialGroupOffer({
				callId: this.callId,
				callCreator: this.callCreator,
				groupJid,
				participants,
				video
			})
		)
		this.setState(CALL_STATE.OFFERING)
	}

	/** Invites one participant into a running call (ring/short-ring path). */
	async invite({ to, targetDevices, participants = this.participants, video = this.video }) {
		await this.sendNode(
			buildGroupInviteOffer({
				callId: this.callId,
				to,
				callCreator: this.callCreator,
				targetDevices,
				participants,
				video
			})
		)
	}

	/** Answers an invite into an active call: `<preaccept>` first, then `<accept>`. */
	async acceptInvite(requestId) {
		await this.sendNode(
			buildActiveGroupPreaccept({
				callId: this.callId,
				callCreator: this.callCreator,
				requestId,
				video: this.video
			})
		)
		await this.sendNode(buildActiveGroupAccept({ callId: this.callId, callCreator: this.callCreator, requestId }))
		this.setState(CALL_STATE.CONNECTING)
	}

	/**
	 * Routes one inbound `<call>` node. The manager resolves the session by call id and
	 * passes the raw node so `requestId`/`from` stay available here.
	 */
	async handleNode(node) {
		let envelope
		try {
			envelope = parseCallControlEnvelope(node)
		} catch (err) {
			this.logger?.debug?.({ err }, 'group call: unparseable call envelope')
			return
		}
		if (envelope.callId && envelope.callId !== this.callId) {
			return
		}
		await this.handleAction({
			action: envelope.action?.tag,
			node: envelope.action,
			requestId: node.attrs?.id,
			from: envelope.from ?? envelope.action?.attrs?.['call-creator']
		})
	}

	async handleAction({ action, node, requestId, from }) {
		switch (action) {
			case 'offer': {
				const snapshot = parseGroupInviteSnapshot(node)
				if (!snapshot) {
					return
				}
				this.inbound = true
				this.applyUpdate(snapshot, { initial: true })
				this.emit('offer', { callId: this.callId, callCreator: this.callCreator, requestId, update: snapshot })
				return
			}
			case 'ack': {
				const update = parseInitialGroupCallAck(node)
				if (update) {
					this.applyUpdate(update, { initial: true })
				}
				return
			}
			case 'accept': {
				const snapshot = parseGroupInviteSnapshot(node)
				if (snapshot) {
					this.applyUpdate(snapshot)
				}
				this.setState(CALL_STATE.CONNECTING)
				this.emit('accept', { callId: this.callId })
				return
			}
			case 'preaccept': {
				this.emit('preaccept', { callId: this.callId })
				return
			}
			case CALL_ACTION_GROUP_UPDATE: {
				const update = parseGroupUpdate(node)
				const applied = this.applyUpdate(update)
				if (applied && update.rekeyRequested) {
					await this.distributeEpoch().catch(err =>
						this.logger?.error?.({ err, callId: this.callId }, 'group call: rekey fan-out failed')
					)
				}
				return
			}
			case CALL_ACTION_ENC_REKEY: {
				await this.ingestEpoch(node, from)
				return
			}
			case 'relaylatency': {
				await this.echoRelayLatency(node)
				return
			}
			case 'terminate':
			case 'reject': {
				await this.end(node?.attrs?.reason || action)
				return
			}
			case 'mute_v2': {
				this.emit('mute', { callId: this.callId, from, muteState: node?.attrs?.['mute-state'] })
				return
			}
			case 'heartbeat':
				return
			default:
				this.logger?.debug?.({ action, callId: this.callId }, 'group call: unhandled action')
		}
	}

	/**
	 * Installs a roster/relay snapshot. Transaction ids are monotonic per call, so stale
	 * updates are dropped.
	 * @returns {boolean} whether the update was applied
	 */
	applyUpdate(update, { initial = false } = {}) {
		if (!update?.callId && !initial) {
			return false
		}
		const previous = this.update
		if (!initial && previous && update.transactionId !== undefined && update.transactionId <= (previous.transactionId ?? 0)) {
			return false
		}
		const merged = {
			callId: this.callId,
			callCreator: update.callCreator || this.callCreator,
			groupJid: update.groupJid ?? previous?.groupJid ?? this.groupJid,
			transactionId: update.transactionId ?? previous?.transactionId ?? 0,
			media: update.media ?? previous?.media,
			connectedLimit: update.connectedLimit ?? previous?.connectedLimit,
			joinable: update.joinable ?? previous?.joinable,
			avUpgradable: update.avUpgradable ?? previous?.avUpgradable,
			rekeyRequested: !!update.rekeyRequested,
			participants: update.participants ?? previous?.participants ?? [],
			relay: update.relay ?? previous?.relay
		}
		this.update = merged
		this.callCreator = merged.callCreator
		this.groupJid = merged.groupJid
		if (merged.relay) {
			this.relay = groupRelayToRelay(merged.relay)
		}
		if (this.media) {
			this.media.applyRoster(merged.participants)
			this.refreshSubscriptions()
		}
		this.emit('update', { callId: this.callId, update: merged })
		this.maybeConnect()
		return true
	}

	/**
	 * Rebuilds the relay allocate when the roster's PIDs change: the relay only bridges the
	 * participants we subscribed to, so a join or leave needs a new allocate. The media
	 * session re-sends it on its next keepalive.
	 */
	refreshSubscriptions() {
		if (!this.media || !this.relay?.key) {
			return false
		}
		const pids = connectedRemoteParticipantPids(this.update, this.selfId)
		const unchanged =
			this.subscribedPids &&
			pids.length === this.subscribedPids.length &&
			pids.every((pid, index) => pid === this.subscribedPids[index])
		if (unchanged) {
			return false
		}
		const endpoint = chooseRelayEndpoint(this.relay, { inbound: this.inbound })
		if (!endpoint) {
			return false
		}
		const allocate = buildGroupRelayAllocate({
			relay: this.relay,
			endpoint,
			streamSsrcs: this.media.localStreamSsrcs,
			appDataSsrc: deriveParticipantSsrc(this.callId, this.selfId, APP_DATA_SLOT_WORD),
			participantPids: pids
		})
		if (!allocate) {
			return false
		}
		this.media.allocate = allocate
		this.subscribedPids = pids
		return true
	}


	/** Decrypts one epoch delivery and installs it. */
	async ingestEpoch(node, from) {
		const rekey = parseGroupCallEncRekey(node)
		if (rekey.callId && rekey.callId !== this.callId) {
			return
		}
		if (!this.decryptCallKey) {
			throw new Error('group call: no call-key decryptor configured')
		}
		const rawKey = await this.decryptCallKey(rekey.ciphertext, rekey.encryptionType, from)
		await this.installEpoch(rawKey, rekey.transactionId)
	}

	/**
	 * Installs the shared epoch. Older transactions are ignored, an equal transaction with a
	 * different key is a protocol violation.
	 */
	async installEpoch(rawKey, transactionId) {
		if (!rawKey?.length || rawKey.length !== 32) {
			throw new Error(`group call: epoch key is ${rawKey?.length ?? 0} bytes, want 32`)
		}
		if (!transactionId) {
			throw new Error('group call: epoch transaction id is required')
		}
		if (this.epoch) {
			if (transactionId < this.epoch.transactionId) {
				return false
			}
			if (transactionId === this.epoch.transactionId) {
				if (this.epoch.rawKey.equals(Buffer.from(rawKey))) {
					return false
				}
				throw new Error(`group call: conflicting epoch for transaction ${transactionId}`)
			}
		}
		this.epoch = { rawKey: Buffer.from(rawKey), transactionId }
		this.media?.setEpoch(this.epoch.rawKey, transactionId)
		this.emit('epoch', { callId: this.callId, transactionId })
		this.maybeConnect()
		return true
	}

	/**
	 * Generates a new epoch and fans it out to every connected remote device. The server
	 * asks for this with `rekey=1` whenever the roster changes.
	 */
	async distributeEpoch() {
		const recipients = groupRekeyRecipients(this.update, this.selfId)
		if (!recipients.length) {
			throw new Error('group call: rekey has no connected remote devices')
		}
		if (!this.encryptCallKey) {
			throw new Error('group call: no call-key encryptor configured')
		}
		const transactionId = this.update?.transactionId
		if (!transactionId) {
			throw new Error('group call: rekey needs a transaction id from the roster')
		}
		const rawKey = randomBytes(32)
		const deviceKeys = await this.encryptCallKey(recipients, rawKey)
		for (const deviceKey of deviceKeys) {
			const node = buildGroupEncRekey({
				callId: this.callId,
				to: deviceKey.jid,
				callCreator: this.callCreator,
				transactionId,
				requestId: `${this.callId}-rk${++this.rekeySeq}`,
				deviceKey
			})
			await this.sendNode(node)
		}
		await this.installEpoch(rawKey, transactionId)
	}

	maybeConnect() {
		if (!this.autoConnect || this.media || !this.codec) {
			return
		}
		if (!this.relay?.key || !this.epoch) {
			return
		}
		this.connectMedia().catch(err => this.logger?.error?.({ err, callId: this.callId }, 'group call: media start failed'))
	}

	/**
	 * Opens the relay transport and starts the multi-participant media session.
	 * @param {object} [options]
	 * @param {{name: string, encode(samples: Int16Array): Buffer, decode(payload: Buffer): Int16Array}} [options.codec]
	 */
	async connectMedia({ codec = this.codec } = {}) {
		if (!codec) {
			throw new Error('group call: connectMedia needs a codec')
		}
		if (!this.relay?.key) {
			throw new Error('group call: no authoritative relay yet')
		}
		if (!this.epoch) {
			throw new Error('group call: no media key epoch yet')
		}
		if (!this.connectRelay) {
			throw new Error('group call: no relay connector configured')
		}
		const endpoint = chooseRelayEndpoint(this.relay, { inbound: this.inbound })
		if (!endpoint) {
			throw new Error('group call: relay has no usable endpoint')
		}
		this.codec = codec
		const streamSsrcs = deriveRelayStreamSsrcs(this.callId, this.selfId)
		const appDataSsrc = deriveParticipantSsrc(this.callId, this.selfId, APP_DATA_SLOT_WORD)
		const participantPids = connectedRemoteParticipantPids(this.update, this.selfId)
		const allocate = buildGroupRelayAllocate({
			relay: this.relay,
			endpoint,
			streamSsrcs,
			appDataSsrc,
			participantPids
		})
		this.channel = await this.connectRelay({ host: endpoint.ipv4, port: endpoint.port })
		this.media = new GroupMediaSession({
			channel: this.channel,
			callId: this.callId,
			selfJid: this.selfJid,
			codec,
			allocate,
			logger: this.logger
		})
		this.media.setEpoch(this.epoch.rawKey, this.epoch.transactionId)
		this.media.applyRoster(this.participants)
		this.media.on('audio', event => this.emit('audio', event))
		this.media.on('participant-joined', event => this.emit('participant-joined', event))
		this.media.on('participant-left', event => this.emit('participant-left', event))
		this.media.start()
		this.connected = true
		this.setState(CALL_STATE.CONNECTED)
		this.startHeartbeat()
		return this.media
	}

	/** Queues one 60 ms PCM frame for our audio stream. */
	pushAudio(frame) {
		this.media?.pushAudio(frame)
	}

	setAudioSource(source) {
		this.media?.setAudioSource(source)
	}

	async setMuted(muted) {
		await this.sendNode(
			buildMuteV2({
				callId: this.callId,
				to: groupCallTo(this.callId),
				callCreator: this.callCreator,
				muteState: muted ? 'muted' : 'unmuted'
			})
		)
	}

	startHeartbeat() {
		if (this.heartbeatTimer) {
			return
		}
		this.heartbeatTimer = setInterval(() => {
			this.sendNode(buildHeartbeat({ callId: this.callId, callCreator: this.callCreator, id: `${this.callId}-hb` })).catch(
				err => this.logger?.debug?.({ err }, 'group heartbeat failed')
			)
		}, CALL_HEARTBEAT_INTERVAL_MS)
	}

	async echoRelayLatency(node) {
		for (const probe of (node?.content ?? []).filter(child => child?.tag === 'te')) {
			const latency = Number.parseInt(probe.attrs?.latency ?? '', 10)
			const reply = buildRelayLatency({
				callId: this.callId,
				to: groupCallTo(this.callId),
				callCreator: this.callCreator,
				latencyMs: Number.isFinite(latency) ? latency - 0x02000000 : 0,
				relayName: probe.attrs?.relay_name ?? '',
				addressBytes: Buffer.from(probe.content ?? [])
			})
			reply.attrs.id = `${this.callId}-rl-${probe.attrs?.relay_name ?? '0'}`
			await this.sendNode(reply)
		}
	}

	async leave(reason = 'terminated') {
		await this.sendNode(
			buildTerminate({ callId: this.callId, to: groupCallTo(this.callId), callCreator: this.callCreator, reason })
		).catch(() => {})
		await this.end(reason)
	}

	async reject(reason = 'rejected') {
		await this.sendNode(
			buildReject({ callId: this.callId, to: groupCallTo(this.callId), callCreator: this.callCreator, reason })
		).catch(() => {})
		await this.end(reason)
	}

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
		this.connected = false
		this.setState(CALL_STATE.ENDED)
		this.emit('ended', { callId: this.callId, reason })
	}

	setState(state) {
		if (this.state === state) {
			return
		}
		const previous = this.state
		this.state = state
		this.emit('state', { callId: this.callId, state, previous })
	}
}
