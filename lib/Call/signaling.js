/**
 * Call signaling stanzas: the `<call>` actions exchanged over the normal binary socket
 * (offer, accept, preaccept, transport, relaylatency, heartbeat, terminate, mute_v2,
 * reject) plus the parsers for inbound ones.
 *
 * Ported from meowcaller/signaling. Child order inside <offer>/<accept> is load-bearing:
 * the server answers 439 when it is wrong, so the builders below must keep the sequence
 * documented on each one.
 *
 * These functions are pure: they take JIDs as strings and return plain binary nodes
 * (`{ tag, attrs, content }`), so the call manager owns ids, encryption and transport.
 */
/** Local node helpers keep this module free of the binary-socket dependency graph. */
const child = (node, tag) => node?.content?.find?.(c => c?.tag === tag)
const children = (node, tag) => node?.content?.filter?.(c => c?.tag === tag) ?? []

/** Capability blobs for <offer>/<accept> (ver=1). */
export const CALL_CAPABILITY_OFFER = Buffer.from([0x01, 0x05, 0xf7, 0x09, 0xe0, 0xbb, 0x13])
export const CALL_CAPABILITY_VIDEO_OFFER = Buffer.from([0x01, 0x05, 0xf7, 0x09, 0xe0, 0xfa, 0x13])
export const CALL_CAPABILITY_PREACCEPT = Buffer.from([0x01, 0x05, 0xf7, 0x09, 0xe0, 0xbb, 0x07])

export const CALL_ACTION_OFFER = 'offer'
export const CALL_ACTION_ACCEPT = 'accept'
export const CALL_ACTION_PREACCEPT = 'preaccept'
export const CALL_ACTION_TRANSPORT = 'transport'
export const CALL_ACTION_RELAY_LATENCY = 'relaylatency'
export const CALL_ACTION_HEARTBEAT = 'heartbeat'
export const CALL_ACTION_TERMINATE = 'terminate'
export const CALL_ACTION_MUTE = 'mute_v2'
export const CALL_ACTION_REJECT = 'reject'

/** Audio codec chosen by signaling (both are carried in RTP payload type 120). */
export const AUDIO_CODEC_MLOW = 'mlow'
export const AUDIO_CODEC_OPUS = 'opus'

const MAX_RELAY_TOKENS = 8

/** Relay latency wire encoding: 0x2000000 + rttMs. */
export const encodeLatency = rttMs => String(0x02000000 + Math.max(0, Math.round(rttMs)))

const audioOpus = rate => ({ tag: 'audio', attrs: { enc: 'opus', rate: String(rate) } })
const videoNode = tag => ({ tag, attrs: { enc: 'h264', dec: 'h264' } })

const encNode = deviceKey => ({
	tag: 'enc',
	attrs: { v: '2', type: deviceKey.encType ?? 'pkmsg', count: '0' },
	content: deviceKey.ciphertext
})

const destinationTo = devices => ({
	tag: 'destination',
	content: devices.map(jid => ({ tag: 'to', attrs: { jid } }))
})

export const callWrap = (to, action, id) => ({
	tag: 'call',
	attrs: id ? { to, id } : { to },
	content: [action]
})

const callAction = (tag, callId, callCreator, children) => ({
	tag,
	attrs: { 'call-id': callId, 'call-creator': callCreator },
	content: children
})

/**
 * `<offer>`: privacy → audio 8k → audio 16k → [video] → net → capability →
 * destination|enc → encopt → device-identity.
 */
export const buildOffer = ({
	callId,
	to,
	callCreator,
	deviceKeys,
	privacyToken,
	capability,
	deviceIdentity,
	video = false
}) => {
	const children = []
	if (privacyToken) {
		children.push({ tag: 'privacy', content: privacyToken })
	}
	children.push(audioOpus(8000), audioOpus(16000))
	if (video) {
		children.push(videoNode('video'))
	}
	children.push({ tag: 'net', attrs: { medium: '3' } })

	let cap = capability
	if (cap && video && cap.equals(CALL_CAPABILITY_OFFER)) {
		cap = CALL_CAPABILITY_VIDEO_OFFER
	}
	if (cap) {
		children.push({ tag: 'capability', attrs: { ver: '1' }, content: cap })
	}

	if (deviceKeys.length > 1) {
		children.push({
			tag: 'destination',
			content: deviceKeys.map(dk => ({
				tag: 'to',
				attrs: { jid: dk.jid },
				content: [encNode(dk)]
			}))
		})
	} else if (deviceKeys.length === 1) {
		children.push(encNode(deviceKeys[0]))
	}
	children.push({ tag: 'encopt', attrs: { keygen: '2' } })
	if (deviceIdentity) {
		children.push({ tag: 'device-identity', content: deviceIdentity })
	}
	return callWrap(to, callAction(CALL_ACTION_OFFER, callId, callCreator, children))
}

/**
 * `<accept>`: audio rates → [video] → [te priority=2] → net medium=2 → encopt →
 * [capability] → [metadata] → [rte] → [voip_settings].
 */
export const buildAccept = ({
	callId,
	to,
	callCreator,
	audioRates = [8000, 16000],
	relayTe,
	rte,
	voipSettings,
	capability,
	metadata,
	video = false
}) => {
	const children = audioRates.map(audioOpus)
	if (video) {
		children.push(videoNode('video'))
	}
	if (relayTe) {
		children.push({ tag: 'te', attrs: { priority: '2' }, content: relayTe })
	}
	children.push({ tag: 'net', attrs: { medium: '2' } })
	children.push({ tag: 'encopt', attrs: { keygen: '2' } })
	if (capability) {
		children.push({ tag: 'capability', attrs: { ver: '1' }, content: capability })
	}
	if (metadata) {
		children.push({ tag: 'metadata', attrs: metadata })
	}
	if (rte) {
		children.push({ tag: 'rte', content: rte })
	}
	if (voipSettings) {
		children.push({ tag: 'voip_settings', attrs: { uncompressed: '1' }, content: voipSettings })
	}
	return callWrap(to, callAction(CALL_ACTION_ACCEPT, callId, callCreator, children))
}

/** `<preaccept>`: audio rates → [video] → encopt → capability, with a random wrapper id. */
export const buildPreaccept = ({ callId, to, callCreator, id, audioRates = [8000, 16000], video = false }) => {
	const children = audioRates.map(audioOpus)
	if (video) {
		children.push(videoNode('video'))
	}
	children.push({ tag: 'encopt', attrs: { keygen: '2' } })
	children.push({
		tag: 'capability',
		attrs: { ver: '1' },
		content: video ? CALL_CAPABILITY_OFFER : CALL_CAPABILITY_PREACCEPT
	})
	return callWrap(to, callAction(CALL_ACTION_PREACCEPT, callId, callCreator, children), id)
}

/** `<transport>`: [te priority=1] then <net medium=2 [protocol=0]> (protocol dropped for type 9). */
export const buildTransport = ({ callId, to, callCreator, p2pCandRound, transportMessageType, relayTe }) => {
	const attrs = { 'call-id': callId, 'call-creator': callCreator }
	if (p2pCandRound != null) {
		attrs['p2p-cand-round'] = String(p2pCandRound)
	}
	if (transportMessageType != null) {
		attrs['transport-message-type'] = String(transportMessageType)
	}
	const children = []
	if (relayTe) {
		children.push({ tag: 'te', attrs: { priority: '1' }, content: relayTe })
	}
	const netAttrs = { medium: '2' }
	if (transportMessageType == null || String(transportMessageType) !== '9') {
		netAttrs.protocol = '0'
	}
	children.push({ tag: 'net', attrs: netAttrs })
	return callWrap(to, { tag: CALL_ACTION_TRANSPORT, attrs, content: children })
}

/** `<relaylatency>`: <te latency relay_name> plus an optional <destination>. */
export const buildRelayLatency = ({ callId, to, callCreator, latencyMs, relayName, addressBytes, devices }) => {
	const children = [
		{ tag: 'te', attrs: { latency: encodeLatency(latencyMs), relay_name: relayName }, content: addressBytes }
	]
	if (devices?.length) {
		children.push(destinationTo(devices))
	}
	return callWrap(to, callAction(CALL_ACTION_RELAY_LATENCY, callId, callCreator, children))
}

/** `<call to={callId}@call id=…><heartbeat/></call>` keeps the call alive. */
export const buildHeartbeat = ({ callId, callCreator, id }) => ({
	tag: 'call',
	attrs: { to: `${callId}@call`, id },
	content: [{ tag: CALL_ACTION_HEARTBEAT, attrs: { 'call-id': callId, 'call-creator': callCreator } }]
})

/** `<terminate>` with an optional reason and target devices. */
export const buildTerminate = ({ callId, to, callCreator, reason, targetDevices }) => {
	const attrs = { 'call-id': callId, 'call-creator': callCreator }
	if (reason) {
		attrs.reason = reason
	}
	const content = targetDevices?.length ? [destinationTo(targetDevices)] : []
	return callWrap(to, { tag: CALL_ACTION_TERMINATE, attrs, content })
}

/** `<mute_v2 mute-state>` (`muted` / `unmuted`). */
export const buildMuteV2 = ({ callId, to, callCreator, muteState }) =>
	callWrap(to, {
		tag: CALL_ACTION_MUTE,
		attrs: { 'call-id': callId, 'call-creator': callCreator, 'mute-state': muteState }
	})

/** `<reject>`: decline an inbound call. */
export const buildReject = ({ callId, to, callCreator }) =>
	callWrap(to, { tag: CALL_ACTION_REJECT, attrs: { 'call-id': callId, 'call-creator': callCreator } })

/**
 * Reads the action out of an inbound `<call>` node.
 * @returns {{action: string, callId?: string, callCreator?: string, node: any, wrapperId?: string} | null}
 */
export const parseCallAction = callNode => {
	const action = callNode?.content?.find?.(child => child?.tag)
	if (!action) {
		return null
	}
	return {
		action: action.tag,
		callId: action.attrs?.['call-id'],
		callCreator: action.attrs?.['call-creator'],
		wrapperId: callNode.attrs?.id,
		node: action
	}
}

/**
 * Parses the `<relay>` child of an offer/accept into endpoints plus the tokens used for
 * the STUN allocate.
 * @returns {{key?: Buffer, tokens: Buffer[], peerPid?: string, peerJid?: string, endpoints: object[]}}
 */
export const parseRelayNode = relayNode => {
	const result = { tokens: [], endpoints: [] }
	if (!relayNode) {
		return result
	}
	const key = child(relayNode, 'key')
	if (key?.content) {
		result.key = Buffer.from(key.content)
	}
	for (const token of children(relayNode, 'token')) {
		if (!token.content) {
			continue
		}
		const id = Number.parseInt(token.attrs?.id ?? '', 10)
		const index = Number.isInteger(id) && id >= 0 ? id : result.tokens.length
		if (index >= MAX_RELAY_TOKENS) {
			continue
		}
		while (result.tokens.length <= index) {
			result.tokens.push(undefined)
		}
		result.tokens[index] = Buffer.from(token.content)
	}
	result.peerPid = relayNode.attrs?.peer_pid
	for (const child of relayNode.content ?? []) {
		if (child?.tag === 'participant' && result.peerPid && child.attrs?.pid === result.peerPid) {
			result.peerJid = child.attrs?.jid
			continue
		}
		if (child?.tag !== 'te2' || !child.content) {
			continue
		}
		const address = Buffer.from(child.content)
		if (address.length !== 6) {
			// IPv6 endpoints are not supported by the relay allocate builder.
			continue
		}
		result.endpoints.push({
			relayId: Number.parseInt(child.attrs?.relay_id ?? '', 10) || 0,
			relayName: child.attrs?.relay_name ?? '',
			tokenId: Number.parseInt(child.attrs?.token_id ?? '', 10) || 0,
			authTokenId: Number.parseInt(child.attrs?.auth_token_id ?? '', 10) || 0,
			isFna: child.attrs?.is_fna === '1',
			ipv4: `${address[0]}.${address[1]}.${address[2]}.${address[3]}`,
			port: address.readUInt16BE(4)
		})
	}
	return result
}

/**
 * Picks the relay to allocate on. An inbound call must use the caller's FNA-marked
 * relay: that is where the caller's uplink RTP lands, and the relay only bridges the
 * peer's media when both sides are allocated on it.
 */
export const chooseRelayEndpoint = (relay, { inbound = false } = {}) => {
	const endpoints = relay?.endpoints ?? []
	if (inbound) {
		const fna = endpoints.find(e => e.isFna)
		if (fna) {
			return fna
		}
	}
	return (
		endpoints.find(e => !e.isFna && e.authTokenId !== 0) ?? endpoints.find(e => !e.isFna) ?? endpoints[0] ?? null
	)
}

/**
 * Parses the `<voip_settings>` JSON blob. The values are stringly typed on the wire
 * ("true", "60"), and `use_mlow_codec_v1` defaults to true unless it is literally "false".
 * @returns {{present: boolean, useMlowCodecV1: boolean, frameMs: number, targetBitrate: number}}
 */
export const parseVoipSettings = raw => {
	const settings = { present: false, useMlowCodecV1: true, frameMs: 0, targetBitrate: 0 }
	if (!raw?.length) {
		return settings
	}
	let doc
	try {
		doc = JSON.parse(Buffer.from(raw).toString('utf8'))
	} catch {
		return settings
	}
	const toInt = value => {
		const n = Number.parseInt(value ?? '', 10)
		return Number.isFinite(n) ? n : 0
	}
	settings.useMlowCodecV1 = doc?.encode?.use_mlow_codec_v1 !== 'false'
	settings.frameMs = toInt(doc?.encode?.frame_ms)
	settings.targetBitrate = toInt(doc?.rc?.target_bitrate)
	settings.present = true
	return settings
}

/** Only `use_mlow_codec_v1=false` moves the call to RFC Opus. */
export const selectAudioCodec = voipSettings =>
	voipSettings?.present && voipSettings.useMlowCodecV1 === false ? AUDIO_CODEC_OPUS : AUDIO_CODEC_MLOW

/**
 * Reads an inbound `<offer>`: per-device encrypted call keys, advertised audio rates and
 * the optional blobs the manager forwards to the relay/media layers.
 */
export const parseOffer = offerNode => {
	const result = { deviceKeys: [], audioRates: [], video: false }
	if (!offerNode) {
		return result
	}
	const inlineEnc = child(offerNode, 'enc')
	if (inlineEnc) {
		result.deviceKeys.push({ ciphertext: Buffer.from(inlineEnc.content ?? []), encType: inlineEnc.attrs?.type })
	}
	for (const to of children(child(offerNode, 'destination'), 'to')) {
		const enc = child(to, 'enc')
		if (enc) {
			result.deviceKeys.push({
				jid: to.attrs?.jid,
				ciphertext: Buffer.from(enc.content ?? []),
				encType: enc.attrs?.type
			})
		}
	}
	for (const audio of children(offerNode, 'audio')) {
		const rate = Number.parseInt(audio.attrs?.rate ?? '', 10)
		if (Number.isFinite(rate)) {
			result.audioRates.push(rate)
		}
	}
	result.video = !!child(offerNode, 'video')
	result.privacyToken = child(offerNode, 'privacy')?.content
	result.deviceIdentity = child(offerNode, 'device-identity')?.content
	result.capability = child(offerNode, 'capability')?.content
	result.relay = parseRelayNode(child(offerNode, 'relay'))
	result.voipSettings = parseVoipSettings(child(offerNode, 'voip_settings')?.content)
	return result
}
