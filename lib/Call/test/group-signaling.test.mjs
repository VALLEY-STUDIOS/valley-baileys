import assert from 'node:assert/strict'
import test from 'node:test'

import {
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
	parseGroupRelay,
	parseGroupUpdate,
	parseInitialGroupCallAck
} from '../group-signaling.js'
import { CALL_CAPABILITY_OFFER, CALL_CAPABILITY_VIDEO_OFFER } from '../signaling.js'

const CALL_ID = 'A1B2C3D4E5F60718293A4B5C6D7E8F90'
const CREATOR = '5511999999999:3@lid'
const SELF = '5511888888888:2@lid'
const PEER = '5511777777777:5@lid'
const GROUP = '120363000000000001@g.us'

const participant = (jid, devices, state = 'connected') => ({
	jid,
	state,
	devices: devices.map(([deviceJid, pid]) => ({ jid: deviceJid, pid }))
})

const roster = () => [
	participant(SELF, [[SELF, 11]]),
	participant(PEER, [[PEER, 22]]),
	participant(CREATOR, [[CREATOR, 33]])
]

const groupInfoNode = (attrs, users) => ({ tag: 'group_info', attrs, content: users })

const userNode = (jid, state, devices) => ({
	tag: 'user',
	attrs: { jid, state },
	content: devices.map(([deviceJid, pid]) => ({ tag: 'device', attrs: { jid: deviceJid, pid: String(pid) } }))
})

const relayNode = () => ({
	tag: 'relay',
	attrs: {
		uuid: 'relay-uuid',
		participant_uuid: 'participant-uuid',
		'self_pid': '11',
		'transaction-id': '7',
		'warp_mi_tag_len': '4'
	},
	content: [
		{ tag: 'key', content: Buffer.alloc(16, 0xaa) },
		{ tag: 'hbh_key', content: Buffer.alloc(16, 0xbb) },
		{ tag: 'token', attrs: { id: '0' }, content: Buffer.alloc(8, 0x01) },
		{ tag: 'token', attrs: { id: '1' }, content: Buffer.alloc(8, 0x02) },
		{ tag: 'auth_token', attrs: { id: '0' }, content: Buffer.alloc(8, 0x03) },
		{
			tag: 'te2',
			attrs: { relay_name: 'gru1', relay_id: '4', token_id: '1', auth_token_id: '0', is_fna: '1', c2r_rtt: '31' },
			content: Buffer.from([203, 0, 113, 9, 0x1f, 0x90])
		},
		{
			tag: 'te2',
			attrs: { relay_name: 'gru2', relay_id: '5', token_id: '0', auth_token_id: '0' },
			content: Buffer.from([198, 51, 100, 7, 0x04, 0xd2])
		}
	]
})

test('initial group offer carries the roster, medium 3 and the group jid', () => {
	const node = buildInitialGroupOffer({
		callId: CALL_ID,
		callCreator: CREATOR,
		groupJid: GROUP,
		participants: roster()
	})
	assert.equal(node.tag, 'call')
	assert.equal(node.attrs.to, groupCallTo(CALL_ID))
	const offer = node.content[0]
	assert.equal(offer.tag, 'offer')
	assert.equal(offer.attrs['call-id'], CALL_ID)
	assert.equal(offer.attrs['call-creator'], CREATOR)
	assert.equal(offer.attrs['group-jid'], GROUP)
	const tags = offer.content.map(child => child.tag)
	assert.deepEqual(tags, ['audio', 'audio', 'net', 'group_info'])
	assert.equal(offer.content[0].attrs.rate, '8000')
	assert.equal(offer.content[1].attrs.rate, '16000')
	assert.equal(offer.content[2].attrs.medium, '3')
	assert.equal(offer.content[3].content.length, 3)
	assert.equal(offer.content[3].content[0].tag, 'user')
	assert.equal(offer.content[3].content[0].content[0].attrs.jid, SELF)
})

test('initial group offer advertises video and swaps the creator capability', () => {
	const participants = roster().map(entry => ({
		...entry,
		devices: entry.devices.map(device => ({ ...device, capability: CALL_CAPABILITY_OFFER }))
	}))
	const offer = buildInitialGroupOffer({
		callId: CALL_ID,
		callCreator: CREATOR,
		participants,
		video: true
	}).content[0]
	assert.ok(offer.content.some(child => child.tag === 'video'))
	const creatorUser = offer.content.find(child => child.tag === 'group_info').content.find(user => user.attrs.jid === CREATOR)
	assert.deepEqual(creatorUser.content[0].content[0].content, CALL_CAPABILITY_VIDEO_OFFER)
	const peerUser = offer.content.find(child => child.tag === 'group_info').content.find(user => user.attrs.jid === PEER)
	assert.deepEqual(peerUser.content[0].content[0].content, CALL_CAPABILITY_OFFER)
})

test('initial group offer rejects rosters without two remote participants', () => {
	assert.throws(() => buildInitialGroupOffer({ callId: CALL_ID, callCreator: CREATOR, participants: roster().slice(0, 2) }), /two participants/)
})

test('invite offer targets one device set and keeps the roster flat', () => {
	const node = buildGroupInviteOffer({
		callId: CALL_ID,
		to: PEER,
		callCreator: CREATOR,
		targetDevices: [PEER],
		participants: roster()
	})
	const offer = node.content[0]
	assert.equal(node.attrs.to, PEER)
	assert.deepEqual(
		offer.content.map(child => child.tag),
		['audio', 'net', 'destination', 'group_info']
	)
	assert.equal(offer.content[1].attrs.medium, '2')
	assert.equal(offer.content[2].content[0].attrs.jid, PEER)
})

test('active preaccept and accept use the request id', () => {
	const preaccept = buildActiveGroupPreaccept({ callId: CALL_ID, callCreator: CREATOR, requestId: 'req-1' })
	assert.equal(preaccept.tag, 'call')
	assert.equal(preaccept.attrs.id, 'req-1')
	assert.equal(preaccept.attrs.to, groupCallTo(CALL_ID))
	assert.equal(preaccept.content[0].tag, 'preaccept')
	assert.equal(preaccept.content[0].content.find(child => child.tag === 'audio').attrs.rate, '16000')

	const accept = buildActiveGroupAccept({ callId: CALL_ID, callCreator: CREATOR, requestId: 'req-2' })
	assert.equal(accept.attrs.id, 'req-2')
	assert.equal(accept.content[0].tag, 'accept')
})

test('enc_rekey round-trips and rejects foreign key generations', () => {
	const ciphertext = Buffer.alloc(48, 0x5a)
	const node = buildGroupEncRekey({
		callId: CALL_ID,
		to: PEER,
		callCreator: CREATOR,
		transactionId: 42,
		requestId: 'rk-1',
		deviceKey: { jid: PEER, ciphertext, encType: 'msg' }
	})
	assert.equal(node.attrs.to, PEER)
	assert.equal(node.attrs.id, 'rk-1')
	const action = node.content[0]
	assert.equal(action.tag, 'enc_rekey')
	assert.equal(action.attrs['transaction-id'], '42')
	assert.equal(action.content[0].attrs.keygen, '2')
	assert.equal(action.content[1].attrs.type, 'msg')

	const parsed = parseGroupCallEncRekey(action)
	assert.equal(parsed.transactionId, 42)
	assert.equal(parsed.encryptionType, 'msg')
	assert.equal(parsed.encryptionVersion, 2)
	assert.deepEqual(parsed.ciphertext, ciphertext)

	assert.throws(
		() =>
			buildGroupEncRekey({
				callId: CALL_ID,
				to: PEER,
				callCreator: CREATOR,
				transactionId: 42,
				requestId: 'rk-1',
				deviceKey: { jid: PEER, ciphertext, encType: 'plaintext' }
			}),
		/unsupported rekey encryption type/
	)
})

test('call control envelope exposes routing and the single action', () => {
	const node = {
		tag: 'call',
		attrs: { from: PEER, participant: SELF, t: '1700000000' },
		content: [{ tag: 'group_update', attrs: { 'call-id': CALL_ID, 'call-creator': CREATOR } }]
	}
	const envelope = parseCallControlEnvelope(node)
	assert.equal(envelope.from, PEER)
	assert.equal(envelope.participant, SELF)
	assert.equal(envelope.timestamp, 1700000000)
	assert.equal(envelope.callId, CALL_ID)
	assert.equal(envelope.action.tag, 'group_update')
	assert.throws(() => parseCallControlEnvelope({ tag: 'call', attrs: {}, content: [] }), /0 actions/)
})

test('group_update parses roster, relay and the rekey flag', () => {
	const node = {
		tag: 'group_update',
		attrs: { 'call-id': CALL_ID, 'call-creator': CREATOR },
		content: [
			groupInfoNode(
				{ 'group-jid': GROUP, media: 'audio', rekey: '1', 'transaction-id': '9', 'connected-limit': '32' },
				[
					userNode(SELF, 'connected', [[SELF, 11]]),
					userNode(PEER, 'connected', [[PEER, 22]]),
					userNode(CREATOR, 'ringing', [[CREATOR, 33]])
				]
			),
			{ tag: 'av_upgrade', attrs: { 'av-upgradable': '1' } },
			relayNode()
		]
	}
	const update = parseGroupUpdate(node)
	assert.equal(update.callId, CALL_ID)
	assert.equal(update.groupJid, GROUP)
	assert.equal(update.media, 'audio')
	assert.equal(update.rekeyRequested, true)
	assert.equal(update.transactionId, 9)
	assert.equal(update.connectedLimit, 32)
	assert.equal(update.avUpgradable, true)
	assert.equal(update.participants.length, 3)
	assert.equal(update.participants[1].devices[0].pid, 22)
	assert.equal(update.relay.selfPid, 11)
	assert.equal(update.relay.warpMiTagLength, 4)
	assert.deepEqual(update.relay.tokens[1], Buffer.alloc(8, 0x02))
	assert.equal(update.relay.endpoints.length, 2)
	assert.equal(update.relay.endpoints[0].ipv4, '203.0.113.9')
	assert.equal(update.relay.endpoints[0].port, 8080)
	assert.equal(update.relay.endpoints[0].isFna, true)
})

test('group_update without group_info is rejected', () => {
	assert.throws(() => parseGroupUpdate({ tag: 'group_update', attrs: {}, content: [] }), /without group_info/)
})

test('invite snapshot parses the offer roster and joinable flag', () => {
	const offer = {
		tag: 'offer',
		attrs: { 'call-id': CALL_ID, 'call-creator': CREATOR, joinable: '1' },
		content: [
			groupInfoNode(
				{ 'call-id': CALL_ID, 'call-creator': CREATOR, media: 'audio', 'transaction-id': '3', 'connected-limit': '8' },
				[userNode(PEER, 'connected', [[PEER, 22]])]
			)
		]
	}
	const snapshot = parseGroupInviteSnapshot(offer)
	assert.equal(snapshot.callId, CALL_ID)
	assert.equal(snapshot.joinable, true)
	assert.equal(snapshot.transactionId, 3)
	assert.equal(snapshot.participants[0].jid, PEER)
	assert.equal(parseGroupInviteSnapshot({ tag: 'offer', attrs: {}, content: [] }), null)

	const mismatched = {
		tag: 'offer',
		attrs: { 'call-id': CALL_ID, 'call-creator': CREATOR },
		content: [groupInfoNode({ 'call-id': 'other', 'transaction-id': '1', 'connected-limit': '8' }, [])]
	}
	assert.throws(() => parseGroupInviteSnapshot(mismatched), /call id mismatch/)
})

test('initial group ack carries the authoritative relay', () => {
	const ack = {
		tag: 'ack',
		attrs: {},
		content: [
			groupInfoNode(
				{ 'call-id': CALL_ID, 'call-creator': CREATOR, media: 'audio', 'transaction-id': '5', 'connected-limit': '16' },
				[userNode(SELF, 'connected', [[SELF, 11]])]
			),
			relayNode()
		]
	}
	const update = parseInitialGroupCallAck(ack)
	assert.equal(update.transactionId, 5)
	assert.equal(update.relay.endpoints.length, 2)
	assert.equal(parseInitialGroupCallAck({ tag: 'ack', attrs: {}, content: [] }), null)
})

test('group relay maps onto the 1:1 relay shape for the allocate builder', () => {
	const relay = groupRelayToRelay(parseGroupRelay(relayNode()))
	assert.deepEqual(relay.key, Buffer.alloc(16, 0xaa))
	assert.equal(relay.tokens.length, 2)
	assert.equal(relay.peerPid, '11')
	assert.equal(relay.endpoints[1].ipv4, '198.51.100.7')
	assert.equal(relay.endpoints[1].port, 1234)
	assert.equal(groupRelayToRelay(null).endpoints.length, 0)
})

test('rekey recipients and receiver PIDs only include connected remote devices', () => {
	const update = {
		participants: [
			participant(SELF, [[SELF, 11]]),
			participant(PEER, [[PEER, 22], [`${PEER.split(':')[0]}:9@lid`, 23]]),
			participant(CREATOR, [[CREATOR, 33]], 'ringing')
		]
	}
	const selfId = '5511888888888:2@lid'
	assert.deepEqual(groupRekeyRecipients(update, selfId), [PEER, '5511777777777:9@lid'])
	assert.deepEqual(connectedRemoteParticipantPids(update, selfId), [22, 23])
})
