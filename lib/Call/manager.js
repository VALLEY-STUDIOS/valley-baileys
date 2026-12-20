/**
 * Call manager: routes inbound `<call>` stanzas to per-call sessions and starts outbound
 * calls, both 1:1 (`CallSession`) and group (`GroupCallSession`). It is deliberately
 * transport-free — the socket layer passes `sendNode`, `decryptCallKey`, `encryptCallKey`
 * and `connectRelay` — so the routing logic can be tested without a live connection.
 *
 * Wiring (socket layer):
 *   ws.on('CB:call', node => calls.handleNode(node))
 *   sock.calls.startCall({ peerJid })
 *   sock.calls.startGroupCall({ groupJid, participants })
 *   onEvent: event => ev.emit('call', [event])   // WACallEvent, same style as other events
 */
import { randomBytes } from 'node:crypto'

import { GroupCallSession } from './group-session.js'
import { CallSession } from './session.js'
import { CALL_CAPABILITY_OFFER, buildOffer, parseCallAction } from './signaling.js'

const child = (node, tag) => node?.content?.find?.(c => c?.tag === tag)

/** Action tags that map onto `WACallUpdateType`; the rest (group_update, enc_rekey, …) are not statuses. */
const CALL_EVENT_STATUSES = new Set([
        'offer',
        'ringing',
        'preaccept',
        'transport',
        'relaylatency',
        'timeout',
        'reject',
        'accept',
        'terminate'
])

/** A group call is any call whose action carries a roster (`<group_info>`) or a group id. */
export const isGroupCallNode = node => {
	const action = child(node, 'offer') ?? child(node, 'accept') ?? child(node, 'group_update')
	if (!action) {
		return false
	}
	return !!child(action, 'group_info') || !!action.attrs?.['group-jid'] || node?.attrs?.type === 'group'
}

export const makeCallManager = ({ sendNode, decryptCallKey, encryptCallKey, connectRelay, logger, selfId, onEvent }) => {
	const sessions = new Map()
	const groupSessions = new Map()

	const currentSelfId = () => (typeof selfId === 'function' ? selfId() : selfId)

	const createSession = options => {
		const session = new CallSession({ sendNode, decryptCallKey, connectRelay, logger, ...options })
		sessions.set(session.callId, session)
		session.once('ended', () => sessions.delete(session.callId))
		return session
	}

	const createGroupSession = options => {
		const session = new GroupCallSession({
			sendNode,
			decryptCallKey,
			encryptCallKey,
			connectRelay,
			logger,
			selfJid: currentSelfId(),
			...options
		})
		groupSessions.set(session.callId, session)
		session.once('ended', () => groupSessions.delete(session.callId))
		return session
	}

        /** Emits the `call` event for a routed stanza, in the same array shape as other events. */
        const emitCallEvent = (node, parsed, session, group) => {
                if (!onEvent || !CALL_EVENT_STATUSES.has(parsed.action)) {
                        return
                }
                const groupJid = group ? (session?.groupJid ?? parsed.node?.attrs?.['group-jid']) : undefined
                onEvent({
                        id: parsed.callId,
                        chatId: groupJid ?? (group ? `${parsed.callId}@call` : node.attrs?.from),
                        from: node.attrs?.from,
                        date: new Date(),
                        status: parsed.action,
                        offline: false,
                        isGroup: !!group,
                        groupJid,
                        isVideo: !!session?.video
                })
        }

	/**
	 * Handles one inbound `<call>` stanza.
	 * @returns {Promise<CallSession | GroupCallSession | null>} the affected session, if any
	 */
	const handleNode = async node => {
		const parsed = parseCallAction(node)
		if (!parsed) {
			return null
		}
		const { action, callId } = parsed
		if (!callId) {
			return null
		}
		const from = node.attrs?.from
		const callCreator = parsed.callCreator || from

		if (action === 'offer' && isGroupCallNode(node)) {
			const existing = groupSessions.get(callId)
			const session =
				existing ??
				createGroupSession({
					callId,
					callCreator,
					groupJid: parsed.node?.attrs?.['group-jid'],
					inbound: true
				})
			await session.handleNode(node)
			emitCallEvent(node, parsed, session, true)
			return session
		}

		if (groupSessions.has(callId)) {
			const session = groupSessions.get(callId)
			await session.handleNode(node)
			emitCallEvent(node, parsed, session, true)
			return session
		}

		if (action === 'offer') {
			const existing = sessions.get(callId)
			const session = existing ?? createSession({ callId, peerJid: from, callCreator, inbound: true })
			await session.handleAction(parsed)
			emitCallEvent(node, parsed, session, false)
			return session
		}

		const session = sessions.get(callId)
		if (!session) {
			return null
		}
		await session.handleAction(parsed)
		emitCallEvent(node, parsed, session, false)
		return session
	}

	/**
	 * Starts an outbound call: generates the call key, encrypts it per peer device and
	 * sends the `<offer>`.
	 * @param {object} options
	 * @param {string} options.peerJid
	 * @param {(deviceJids: string[], callKey: Buffer) => Promise<{jid?: string, ciphertext: Buffer, encType: string}[]>} options.encryptCallKey
	 * @param {string[]} [options.deviceJids] peer devices; a single inline `<enc>` is used for one
	 * @param {Buffer} [options.callKey] 32-byte key (generated when omitted)
	 * @param {boolean} [options.video]
	 * @returns {Promise<CallSession>}
	 */
	const startCall = async ({ peerJid, encryptCallKey: encrypt = encryptCallKey, deviceJids, callKey, video = false }) => {
		const me = currentSelfId()
		if (!encrypt) {
			throw new Error('baileys calls: startCall needs an encryptCallKey implementation')
		}
		const key = callKey ?? randomBytes(32)
		const deviceKeys = await encrypt(deviceJids?.length ? deviceJids : [peerJid], key)
		const session = createSession({
			callId: randomBytes(16).toString('hex').toUpperCase(),
			peerJid,
			callCreator: me,
			inbound: false
		})
		session.callKey = key
		session.video = video
		await sendNode(
			buildOffer({
				callId: session.callId,
				to: peerJid,
				callCreator: me,
				deviceKeys,
				capability: CALL_CAPABILITY_OFFER,
				video
			})
		)
		return session
	}

	/**
	 * Starts a group call: sends the initial `<offer>` with the roster. The media key is
	 * not in the offer — the server answers with the relay plus a `rekey=1` update, and the
	 * session then fans the first epoch out to every participant device.
	 * @param {object} options
	 * @param {string} [options.groupJid] binds the call to a chat; omit for an ad-hoc call
	 * @param {object[]} options.participants `[{ jid, state, devices: [{ jid, pid }] }]`, self included
	 * @param {boolean} [options.video]
	 * @param {string} [options.callId]
	 * @param {{name: string, encode(samples: Int16Array): Buffer, decode(payload: Buffer): Int16Array}} [options.codec]
	 *   when given, media opens as soon as the relay and the first epoch arrive
	 * @returns {Promise<GroupCallSession>}
	 */
	const startGroupCall = async ({ groupJid, participants, video = false, callId, codec }) => {
		const me = currentSelfId()
		if (!me) {
			throw new Error('baileys calls: startGroupCall needs a paired socket')
		}
		if (!participants?.length) {
			throw new Error('baileys calls: startGroupCall needs the participant roster')
		}
		const session = createGroupSession({
			callId: callId ?? randomBytes(16).toString('hex').toUpperCase(),
			callCreator: me,
			groupJid,
			inbound: false,
			video,
			codec
		})
		await session.sendInitialOffer({ participants, groupJid, video })
		return session
	}

	return {
		sessions,
		groupSessions,
		handleNode,
		startCall,
		startGroupCall,
		get: callId => sessions.get(callId) ?? groupSessions.get(callId)
	}
}
