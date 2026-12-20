/**
 * Group-call signaling, ported from meowcaller's `signaling/group.go`.
 *
 * A group call is driven by `<group_info>` rosters: the caller's `<offer>` carries one,
 * the server answers with `<ack><group_info>` plus the authoritative `<relay>`, and every
 * later change (join, leave, mute, rekey request) arrives as a `<group_update>` action.
 * The media key is *not* in the offer: it is fan out per device as `<enc_rekey>` epochs.
 */
import { CALL_CAPABILITY_OFFER, CALL_CAPABILITY_VIDEO_OFFER, buildAccept, buildPreaccept, callWrap } from './signaling.js'
import { formatParticipantId } from './ssrc.js'

export const CALL_ACTION_GROUP_UPDATE = 'group_update'
export const CALL_ACTION_ENC_REKEY = 'enc_rekey'

/** Call-control JID used as the destination of group stanzas. */
export const groupCallTo = callId => `${callId}@call`

const child = (node, tag) => node?.content?.find?.(c => c?.tag === tag)
const children = (node, tag) => node?.content?.filter?.(c => c?.tag === tag) ?? []

const nodeBytes = node => (node?.content ? Buffer.from(node.content) : undefined)

const optionalUint = (attrs, key) => {
	const raw = attrs?.[key]
	if (raw === undefined) {
		return undefined
	}
	const value = Number.parseInt(raw, 10)
	return Number.isInteger(value) && value >= 0 ? value : undefined
}

const requiredUint = (attrs, key) => {
	const value = optionalUint(attrs, key)
	if (value === undefined) {
		throw new Error(`group signaling: missing or invalid ${key}`)
	}
	return value
}

const audioOpus = rate => ({ tag: 'audio', attrs: { enc: 'opus', rate: String(rate) } })
const videoNode = tag => ({ tag, attrs: { enc: 'h264', dec: 'h264' } })

const destinationTo = devices => ({
	tag: 'destination',
	content: devices.map(jid => ({ tag: 'to', attrs: { jid } }))
})

const callAction = (tag, callId, callCreator, content) => ({
	tag,
	attrs: { 'call-id': callId, 'call-creator': callCreator },
	content
})

/**
 * `<user jid state>` per participant, each with one `<device jid>` and its `<capability>`.
 * The creator's capability is swapped for the video blob when the offer advertises video.
 * @param {object[]} participants `{ jid, state, devices: [{ jid, pid, capability, capabilityVersion }] }`
 * @param {string} [creatorJid]
 * @param {boolean} [video]
 */
export const buildGroupUsers = (participants, creatorJid, video = false) => {
	return participants.map((participant, index) => {
		if (!participant?.jid || !participant.devices?.length) {
			throw new Error(`group signaling: participant ${index} has no jid or devices`)
		}
		const userAttrs = { jid: participant.jid }
		if (participant.state) {
			userAttrs.state = participant.state
		}
		const devices = participant.devices.map((device, deviceIndex) => {
			if (!device?.jid) {
				throw new Error(`group signaling: participant ${index} device ${deviceIndex} has no jid`)
			}
			let content
			if (device.capability) {
				let value = Buffer.from(device.capability)
				if (video && device.jid === creatorJid && value.equals(CALL_CAPABILITY_OFFER)) {
					value = Buffer.from(CALL_CAPABILITY_VIDEO_OFFER)
				}
				const attrs = {}
				if (device.capabilityVersion) {
					attrs.ver = String(device.capabilityVersion)
				}
				content = [{ tag: 'capability', attrs, content: value }]
			}
			return { tag: 'device', attrs: { jid: device.jid }, content }
		})
		return { tag: 'user', attrs: userAttrs, content: devices }
	})
}

/**
 * Ad-hoc or group-bound initial offer. `net medium=3` marks the multi-participant path
 * (1:1 offers use medium=2 plus `<destination>`).
 */
export const buildInitialGroupOffer = ({ callId, callCreator, groupJid, participants, video = false }) => {
	if (!callId || !callCreator) {
		throw new Error('group signaling: initial group offer needs a call id and creator')
	}
	if (!participants || participants.length < 3) {
		throw new Error('group signaling: initial group offer needs self and at least two participants')
	}
	const content = [audioOpus('8000'), audioOpus('16000')]
	if (video) {
		content.push(videoNode('video'))
	}
	content.push({ tag: 'net', attrs: { medium: '3' } })
	content.push({ tag: 'group_info', content: buildGroupUsers(participants, callCreator, video) })
	const offer = callAction('offer', callId, callCreator, content)
	if (groupJid) {
		offer.attrs['group-jid'] = groupJid
	}
	return callWrap(groupCallTo(callId), offer)
}

/** Rings or invites one participant into an already running group call. */
export const buildGroupInviteOffer = ({ callId, to, callCreator, targetDevices, participants, video = false }) => {
	if (!callId || !to || !callCreator) {
		throw new Error('group signaling: invite offer needs a call id, target and creator')
	}
	if (!targetDevices?.length || !participants?.length) {
		throw new Error('group signaling: invite offer needs target devices and a roster')
	}
	const content = [audioOpus('16000')]
	if (video) {
		content.push(videoNode('video'))
	}
	content.push({ tag: 'net', attrs: { medium: '2' } })
	content.push(destinationTo(targetDevices))
	content.push({ tag: 'group_info', content: buildGroupUsers(participants, undefined, false) })
	return callWrap(to, callAction('offer', callId, callCreator, content))
}

/** Eager `<preaccept>` sent when accepting an invite into an active call. */
export const buildActiveGroupPreaccept = ({ callId, callCreator, requestId, video = false }) => {
	if (!callId || !callCreator || !requestId) {
		throw new Error('group signaling: active preaccept needs call id, creator and request id')
	}
	return buildPreaccept({
		callId,
		to: groupCallTo(callId),
		callCreator,
		id: requestId,
		audioRates: [16000],
		video
	})
}

/** `<accept>` of an active-call invite; the request id is the stanza id. */
export const buildActiveGroupAccept = ({ callId, callCreator, requestId }) => {
	if (!callId || !callCreator || !requestId) {
		throw new Error('group signaling: active accept needs call id, creator and request id')
	}
	const accept = buildAccept({ callId, to: groupCallTo(callId), callCreator, audioRates: [16000] })
	accept.attrs.id = requestId
	return accept
}

/**
 * One keygen-v2 epoch delivery. The caller fans this out to every connected device of
 * every other participant; the ciphertext is a Signal message whose body holds the key.
 */
export const buildGroupEncRekey = ({ callId, to, callCreator, transactionId, requestId, deviceKey }) => {
	if (!callId || !to || !callCreator || !transactionId || !requestId) {
		throw new Error('group signaling: rekey needs call id, target, creator, transaction and request id')
	}
	if (deviceKey?.jid !== to || !deviceKey?.ciphertext?.length) {
		throw new Error('group signaling: rekey device key does not match the target or is empty')
	}
	if (deviceKey.encType !== 'msg' && deviceKey.encType !== 'pkmsg') {
		throw new Error(`group signaling: unsupported rekey encryption type ${deviceKey.encType}`)
	}
	const action = callAction('enc_rekey', callId, callCreator, [
		{ tag: 'encopt', attrs: { keygen: '2' } },
		{
			tag: 'enc',
			attrs: { v: '2', type: deviceKey.encType, count: '0' },
			content: Buffer.from(deviceKey.ciphertext)
		}
	])
	action.attrs['transaction-id'] = String(transactionId)
	return callWrap(to, action, requestId)
}

/**
 * Routing metadata of a raw `<call>` node plus its single action child.
 * @returns {{from?: string, participant?: string, recipient?: string, timestamp?: number, callId?: string, callCreator?: string, action?: object}}
 */
export const parseCallControlEnvelope = node => {
	if (!node || node.tag !== 'call') {
		throw new Error('group signaling: not a call envelope')
	}
	const actions = node.content ?? []
	if (actions.length !== 1) {
		throw new Error(`group signaling: envelope carries ${actions.length} actions, want 1`)
	}
	const action = actions[0]
	return {
		from: node.attrs?.from,
		participant: node.attrs?.participant,
		recipient: node.attrs?.recipient,
		timestamp: optionalUint(node.attrs, 't'),
		callId: action.attrs?.['call-id'],
		callCreator: action.attrs?.['call-creator'],
		action
	}
}

const parseGroupRelayEndpoint = node => {
	const attrs = node.attrs ?? {}
	const address = nodeBytes(node)
	const endpoint = {
		relayId: optionalUint(attrs, 'relay_id') ?? 0,
		tokenId: optionalUint(attrs, 'token_id') ?? 0,
		authTokenId: optionalUint(attrs, 'auth_token_id') ?? 0,
		relayName: attrs.relay_name,
		domainName: attrs.domain_name,
		rtt: optionalUint(attrs, 'c2r_rtt') ?? 0,
		isFna: attrs.is_fna === '1',
		address
	}
	if (address?.length === 6) {
		endpoint.ipv4 = `${address[0]}.${address[1]}.${address[2]}.${address[3]}`
		endpoint.port = address.readUInt16BE(4)
	}
	return endpoint
}

/** `<relay>` of a group ack/update: shared key, tokens and the endpoints to allocate on. */
export const parseGroupRelay = node => {
	if (!node) {
		return null
	}
	const attrs = node.attrs ?? {}
	const relay = {
		transactionId: optionalUint(attrs, 'transaction-id'),
		selfPid: optionalUint(attrs, 'self_pid'),
		uuid: attrs.uuid,
		participantUuid: attrs.participant_uuid,
		attributePadding: attrs.attribute_padding === '1',
		warpMiTagLength: optionalUint(attrs, 'warp_mi_tag_len'),
		tokens: [],
		authTokens: [],
		endpoints: []
	}
	const key = child(node, 'key')
	if (key) {
		relay.key = nodeBytes(key)
	}
	const hbhKey = child(node, 'hbh_key')
	if (hbhKey) {
		relay.hbhKey = nodeBytes(hbhKey)
	}
	for (const token of children(node, 'token')) {
		relay.tokens[optionalUint(token.attrs, 'id') ?? relay.tokens.length] = nodeBytes(token)
	}
	for (const token of children(node, 'auth_token')) {
		relay.authTokens[optionalUint(token.attrs, 'id') ?? relay.authTokens.length] = nodeBytes(token)
	}
	for (const endpoint of children(node, 'te2')) {
		relay.endpoints.push(parseGroupRelayEndpoint(endpoint))
	}
	return relay
}

export { parseGroupRelayEndpoint }

/**
 * Maps a group `<relay>` onto the same shape `parseRelayNode` produces, so relay
 * election and the STUN allocate builder work unchanged.
 */
export const groupRelayToRelay = groupRelay => {
	if (!groupRelay) {
		return { tokens: [], endpoints: [] }
	}
	return {
		key: groupRelay.key,
		hbhKey: groupRelay.hbhKey,
		tokens: groupRelay.tokens,
		peerPid: groupRelay.selfPid !== undefined ? String(groupRelay.selfPid) : undefined,
		endpoints: groupRelay.endpoints
			.filter(endpoint => endpoint.ipv4 && endpoint.port)
			.map(endpoint => ({
				relayId: endpoint.relayId,
				relayName: endpoint.relayName,
				tokenId: endpoint.tokenId,
				authTokenId: endpoint.authTokenId,
				isFna: endpoint.isFna,
				ipv4: endpoint.ipv4,
				port: endpoint.port
			}))
	}
}

const parseGroupDevice = node => {
	const attrs = node.attrs ?? {}
	const device = {
		jid: attrs.jid,
		platform: attrs.platform,
		pid: optionalUint(attrs, 'pid'),
		capabilityVersion: undefined,
		capability: undefined
	}
	const capability = child(node, 'capability')
	if (capability) {
		device.capabilityVersion = optionalUint(capability.attrs, 'ver')
		device.capability = nodeBytes(capability)
	}
	return device
}

const parseGroupParticipant = node => {
	const attrs = node.attrs ?? {}
	if (!attrs.jid) {
		throw new Error('group signaling: participant without jid')
	}
	return {
		jid: attrs.jid,
		pn: attrs.user_pn,
		state: attrs.state,
		type: attrs.type,
		devices: children(node, 'device').map(parseGroupDevice)
	}
}

const parseGroupInfo = (node, update) => {
	const attrs = node.attrs ?? {}
	update.groupJid = attrs['group-jid']
	update.media = attrs.media
	update.joinable = attrs.joinable === '1'
	update.rekeyRequested = attrs.rekey === '1'
	update.transactionId = requiredUint(attrs, 'transaction-id')
	update.connectedLimit = requiredUint(attrs, 'connected-limit')
	update.participants = children(node, 'user').map(parseGroupParticipant)
	return update
}

/**
 * Roster snapshot embedded in an active-call invite.
 * @returns {object|null} null when the offer carries no `<group_info>`
 */
export const parseGroupInviteSnapshot = offer => {
	if (!offer || offer.tag !== 'offer') {
		throw new Error('group signaling: invite snapshot needs an offer')
	}
	const groupInfo = child(offer, 'group_info')
	if (!groupInfo) {
		return null
	}
	const update = {
		callId: offer.attrs?.['call-id'],
		callCreator: offer.attrs?.['call-creator'],
		joinable: false
	}
	const callId = groupInfo.attrs?.['call-id']
	if (callId && callId !== update.callId) {
		throw new Error('group signaling: invite group_info call id mismatch')
	}
	const creator = groupInfo.attrs?.['call-creator']
	if (creator && creator !== update.callCreator) {
		throw new Error('group signaling: invite group_info creator mismatch')
	}
	parseGroupInfo(groupInfo, update)
	update.joinable = offer.attrs?.joinable === '1'
	return update
}

/**
 * Roster snapshot carried by the `<ack>` of an initial group offer (or a link join).
 * @returns {object|null} null when the ack carries no `<group_info>`
 */
export const parseInitialGroupCallAck = node => {
	if (!node || node.tag !== 'ack') {
		throw new Error('group signaling: initial group ack needs an ack node')
	}
	const groupInfo = child(node, 'group_info')
	if (!groupInfo) {
		return null
	}
	const update = {
		callId: groupInfo.attrs?.['call-id'],
		callCreator: groupInfo.attrs?.['call-creator']
	}
	parseGroupInfo(groupInfo, update)
	const relay = child(node, 'relay')
	if (relay) {
		update.relay = parseGroupRelay(relay)
	}
	return update
}

/** `<group_update>` action: roster delta plus, when present, a refreshed relay. */
export const parseGroupUpdate = node => {
	if (!node || node.tag !== 'group_update') {
		throw new Error('group signaling: not a group_update action')
	}
	const update = {
		callId: node.attrs?.['call-id'],
		callCreator: node.attrs?.['call-creator']
	}
	const groupInfo = child(node, 'group_info')
	if (!groupInfo) {
		throw new Error('group signaling: group_update without group_info')
	}
	parseGroupInfo(groupInfo, update)
	const avUpgrade = child(node, 'av_upgrade')
	if (avUpgrade) {
		update.avUpgradable = avUpgrade.attrs?.['av-upgradable'] === '1'
	}
	const relay = child(node, 'relay')
	if (relay) {
		update.relay = parseGroupRelay(relay)
	}
	return update
}

/** `<enc_rekey>` action: the encrypted epoch for this device. */
export const parseGroupCallEncRekey = node => {
	if (!node || node.tag !== 'enc_rekey') {
		throw new Error('group signaling: not an enc_rekey action')
	}
	const attrs = node.attrs ?? {}
	const encopt = child(node, 'encopt')
	const enc = child(node, 'enc')
	if (!encopt || !enc) {
		throw new Error('group signaling: enc_rekey without encopt or enc')
	}
	const keyGeneration = requiredUint(encopt.attrs, 'keygen')
	if (keyGeneration !== 2) {
		throw new Error(`group signaling: unsupported key generation ${keyGeneration}`)
	}
	const encAttrs = enc.attrs ?? {}
	const encryptionType = encAttrs.type
	const encryptionVersion = requiredUint(encAttrs, 'v')
	if ((encryptionType !== 'msg' && encryptionType !== 'pkmsg') || encryptionVersion !== 2) {
		throw new Error('group signaling: unsupported rekey encryption')
	}
	const ciphertext = nodeBytes(enc)
	if (!ciphertext?.length) {
		throw new Error('group signaling: enc_rekey has no ciphertext')
	}
	return {
		callId: attrs['call-id'],
		callCreator: attrs['call-creator'],
		transactionId: requiredUint(attrs, 'transaction-id'),
		keyGeneration,
		encryptionType,
		encryptionVersion,
		ciphertext
	}
}

/** Devices that must receive the next epoch: every connected remote device with a PID. */
export const groupRekeyRecipients = (update, selfId) => {
	const seen = new Set()
	const recipients = []
	for (const participant of update?.participants ?? []) {
		if (participant.state !== 'connected') {
			continue
		}
		for (const device of participant.devices ?? []) {
			if (device.pid === undefined || !device.jid || device.jid === selfId || seen.has(device.jid)) {
				continue
			}
			seen.add(device.jid)
			recipients.push(device.jid)
		}
	}
	return recipients
}

/** PIDs of connected remote devices, the receiver-subscription input of the allocate. */
export const connectedRemoteParticipantPids = (update, selfId) => {
	const pids = []
	for (const participant of update?.participants ?? []) {
		if (participant.state !== 'connected') {
			continue
		}
		for (const device of participant.devices ?? []) {
			if (device.pid === undefined || !device.jid) {
				continue
			}
			if (formatParticipantId(device.jid) === selfId) {
				continue
			}
			pids.push(device.pid)
		}
	}
	return [...new Set(pids)].sort((a, b) => a - b)
}
