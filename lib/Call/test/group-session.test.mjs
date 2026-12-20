import assert from 'node:assert/strict'
import test from 'node:test'

import { GroupCallSession, buildGroupRelayAllocate } from '../group-session.js'
import { makeCallManager } from '../manager.js'
import { CALL_STATE } from '../session.js'

const CALL_ID = 'A1B2C3D4E5F60718293A4B5C6D7E8F90'
const SELF = '5511888888888:2@lid'
const PEER_A = '5511777777777:5@lid'
const PEER_B = '5511666666666:4@lid'
const GROUP = '120363000000000001@g.us'

const roster = [
	{ jid: SELF, state: 'connected', devices: [{ jid: SELF, pid: 11 }] },
	{ jid: PEER_A, state: 'connected', devices: [{ jid: PEER_A, pid: 22 }] },
	{ jid: PEER_B, state: 'connected', devices: [{ jid: PEER_B, pid: 33 }] }
]

const userNode = (jid, state, devices) => ({
	tag: 'user',
	attrs: { jid, state },
	content: devices.map(([deviceJid, pid]) => ({ tag: 'device', attrs: { jid: deviceJid, pid: String(pid) } }))
})

const groupInfo = (attrs, users) => ({ tag: 'group_info', attrs, content: users })

const relayNode = () => ({
	tag: 'relay',
	attrs: { 'self_pid': '11', 'transaction-id': '4', 'warp_mi_tag_len': '4' },
	content: [
		{ tag: 'key', content: Buffer.alloc(16, 0xaa) },
		{ tag: 'token', attrs: { id: '0' }, content: Buffer.alloc(8, 0x01) },
		{
			tag: 'te2',
			attrs: { relay_name: 'gru1', relay_id: '1', token_id: '0', auth_token_id: '0' },
			content: Buffer.from([203, 0, 113, 9, 0x1f, 0x90])
		}
	]
})

const updateNode = ({ transactionId = 5, rekey = false, users = roster } = {}) => ({
	tag: 'call',
	attrs: { from: PEER_A },
	content: [
		{
			tag: 'group_update',
			attrs: { 'call-id': CALL_ID, 'call-creator': SELF },
			content: [
				groupInfo(
					{ 'group-jid': GROUP, media: 'audio', rekey: rekey ? '1' : '0', 'transaction-id': String(transactionId), 'connected-limit': '32' },
					users.map(({ jid, state, devices }) => userNode(jid, state, devices.map(device => [device.jid, device.pid])))
				),
				relayNode()
			]
		}
	]
})

const encRekeyNode = ({ transactionId = 6, ciphertext = Buffer.alloc(48, 0x5a) } = {}) => ({
	tag: 'call',
	attrs: { from: PEER_A },
	content: [
		{
			tag: 'enc_rekey',
			attrs: { 'call-id': CALL_ID, 'call-creator': SELF, 'transaction-id': String(transactionId) },
			content: [
				{ tag: 'encopt', attrs: { keygen: '2' } },
				{ tag: 'enc', attrs: { v: '2', type: 'msg', count: '0' }, content: ciphertext }
			]
		}
	]
})

const makeSession = (overrides = {}) => {
	const sent = []
	const session = new GroupCallSession({
		callId: CALL_ID,
		callCreator: SELF,
		selfJid: SELF,
		sendNode: async node => sent.push(node),
		decryptCallKey: async () => Buffer.alloc(32, 0x11),
		encryptCallKey: async (jids, key) => jids.map(jid => ({ jid, ciphertext: Buffer.concat([key, Buffer.from(jid)]), encType: 'msg' })),
		autoConnect: false,
		...overrides
	})
	return { session, sent }
}

const stunAttributes = packet => {
	const attrs = []
	let offset = 20
	while (offset + 4 <= packet.length) {
		const type = packet.readUInt16BE(offset)
		const length = packet.readUInt16BE(offset + 2)
		attrs.push({ type, value: packet.subarray(offset + 4, offset + 4 + length) })
		offset += 4 + length + ((4 - (length % 4)) % 4)
	}
	return attrs
}

test('group allocate advertises subscriptions, stream descriptors and the participant count', () => {
	const relay = {
		key: Buffer.alloc(16, 0xaa),
		tokens: [Buffer.alloc(8, 0x01)],
		endpoints: [{ ipv4: '203.0.113.9', port: 8080, tokenId: 0 }]
	}
	const allocate = buildGroupRelayAllocate({
		relay,
		endpoint: relay.endpoints[0],
		streamSsrcs: [1, 2, 3, 4, 5, 6, 7, 8, 9],
		appDataSsrc: 10,
		participantPids: [22, 33],
		hbhFecSsrcs: [11, 12]
	})
	assert.ok(allocate)
	assert.deepEqual(allocate.key, relay.key)
	const attrs = stunAttributes(allocate.packet)
	const types = attrs.map(attr => attr.type)
	assert.deepEqual(types, [0x4000, 0x4025, 0x4021, 0x4024, 0x805a, 0x0016, 0x0008])
	assert.deepEqual(attrs.find(attr => attr.type === 0x805a).value, Buffer.from([0x02]))
	assert.equal(allocate.packet.readUInt16BE(0), 0x0003)
})

test('initial group offer goes out and the ack installs the relay', async () => {
	const { session, sent } = makeSession()
	await session.sendInitialOffer({ participants: roster, groupJid: GROUP })
	assert.equal(sent.length, 1)
	assert.equal(sent[0].content[0].tag, 'offer')
	assert.equal(session.state, CALL_STATE.OFFERING)

	await session.handleNode({
		tag: 'call',
		attrs: {},
		content: [
			{
				tag: 'ack',
				attrs: {},
				content: [
					groupInfo(
						{ 'call-id': CALL_ID, 'call-creator': SELF, media: 'audio', 'transaction-id': '4', 'connected-limit': '32' },
						roster.map(({ jid, state, devices }) => userNode(jid, state, devices.map(device => [device.jid, device.pid])))
					),
					relayNode()
				]
			}
		]
	})
	assert.equal(session.participantCount, 3)
	assert.equal(session.connectedParticipants.length, 3)
	assert.equal(session.relay.key.toString('hex'), Buffer.alloc(16, 0xaa).toString('hex'))
	assert.equal(session.relay.endpoints[0].ipv4, '203.0.113.9')
})

test('rekey=1 fans a fresh epoch out to every connected remote device', async () => {
	const encrypted = []
	const { session, sent } = makeSession({
		encryptCallKey: async (jids, key) => {
			encrypted.push({ jids, key })
			return jids.map(jid => ({ jid, ciphertext: Buffer.concat([key, Buffer.from(jid)]), encType: 'msg' }))
		}
	})
	await session.handleNode(updateNode({ transactionId: 7, rekey: true }))

	assert.equal(encrypted.length, 1)
	assert.deepEqual(encrypted[0].jids, [PEER_A, PEER_B])
	assert.equal(encrypted[0].key.length, 32)
	const rekeys = sent.filter(node => node.content[0]?.tag === 'enc_rekey')
	assert.equal(rekeys.length, 2)
	assert.deepEqual(
		rekeys.map(node => node.attrs.to),
		[PEER_A, PEER_B]
	)
	assert.equal(rekeys[0].content[0].attrs['transaction-id'], '7')
	assert.equal(session.epoch.transactionId, 7)
	assert.deepEqual(session.epoch.rawKey, encrypted[0].key)
})

test('an inbound epoch is decrypted and installed once', async () => {
	const seen = []
	const { session } = makeSession({
		decryptCallKey: async (ciphertext, encType, from) => {
			seen.push({ ciphertext, encType, from })
			return Buffer.alloc(32, 0x22)
		}
	})
	await session.handleNode(encRekeyNode({ transactionId: 6 }))
	assert.equal(seen.length, 1)
	assert.equal(seen[0].encType, 'msg')
	assert.equal(seen[0].from, PEER_A)
	assert.equal(session.epoch.transactionId, 6)
	assert.deepEqual(session.epoch.rawKey, Buffer.alloc(32, 0x22))

	await session.handleNode(encRekeyNode({ transactionId: 6 }))
	assert.equal(seen.length, 2, 'the ciphertext is decrypted again')
	assert.equal(session.epoch.transactionId, 6)

	await session.handleNode(encRekeyNode({ transactionId: 5 }))
	assert.equal(session.epoch.transactionId, 6, 'older epochs are ignored')

	await assert.rejects(() => session.installEpoch(Buffer.alloc(32, 0x33), 6), /conflicting epoch/)
	await assert.rejects(() => session.installEpoch(Buffer.alloc(16, 0x33), 9), /want 32/)
})

test('an invite is answered with preaccept then accept under the request id', async () => {
	const { session, sent } = makeSession({ inbound: true })
	await session.handleNode({
		tag: 'call',
		attrs: { id: 'req-9', from: PEER_A },
		content: [
			{
				tag: 'offer',
				attrs: { 'call-id': CALL_ID, 'call-creator': SELF, joinable: '1' },
				content: [
					groupInfo(
						{ 'call-id': CALL_ID, 'call-creator': SELF, media: 'audio', 'transaction-id': '4', 'connected-limit': '32' },
						roster.map(({ jid, state, devices }) => userNode(jid, state, devices.map(device => [device.jid, device.pid])))
					)
				]
			}
		]
	})
	assert.equal(session.participantCount, 3)
	assert.equal(session.update.joinable, true)

	await session.acceptInvite('req-9')
	assert.deepEqual(
		sent.map(node => node.content[0].tag),
		['preaccept', 'accept']
	)
	assert.deepEqual(
		sent.map(node => node.attrs.id),
		['req-9', 'req-9']
	)
	assert.equal(session.state, CALL_STATE.CONNECTING)
})

test('stale roster updates are ignored and terminate ends the call', async () => {
	const { session } = makeSession()
	await session.handleNode(updateNode({ transactionId: 8 }))
	assert.equal(session.update.transactionId, 8)
	await session.handleNode(updateNode({ transactionId: 7, users: roster.slice(0, 1) }))
	assert.equal(session.participantCount, 3)
	await session.handleNode(updateNode({ transactionId: 8, users: roster.slice(0, 1) }))
	assert.equal(session.participantCount, 3)

	const ended = []
	session.on('ended', event => ended.push(event.reason))
	await session.handleNode({ tag: 'call', attrs: {}, content: [{ tag: 'terminate', attrs: { 'call-id': CALL_ID, reason: 'timeout' } }] })
	assert.equal(session.state, CALL_STATE.ENDED)
	assert.deepEqual(ended, ['timeout'])
})

test('a roster change refreshes the relay allocate subscriptions', async () => {
	const { session } = makeSession()
	await session.handleNode(updateNode({ transactionId: 5 }))
	session.media = { applyRoster() {}, localStreamSsrcs: [1, 2, 3, 4, 5, 6, 7, 8, 9], allocate: null }
	session.relay = {
		key: Buffer.alloc(16, 0xaa),
		tokens: [Buffer.alloc(8, 0x01)],
		endpoints: [{ ipv4: '203.0.113.9', port: 8080, tokenId: 0 }]
	}
	assert.equal(session.refreshSubscriptions(), true)
	assert.deepEqual(session.subscribedPids, [22, 33])
	const first = session.media.allocate.packet
	assert.equal(session.refreshSubscriptions(), false, 'an unchanged roster does not re-allocate')

	await session.handleNode(
		updateNode({
			transactionId: 6,
			users: [
				roster[0],
				roster[1],
				{ jid: PEER_B, state: 'left', devices: [{ jid: PEER_B, pid: 33 }] }
			]
		})
	)
	assert.deepEqual(session.subscribedPids, [22])
	assert.notDeepEqual(session.media.allocate.packet, first)
})

test('the manager routes group offers to a group session and exposes startGroupCall', async () => {
	const sent = []
	const manager = makeCallManager({
		sendNode: async node => sent.push(node),
		decryptCallKey: async () => Buffer.alloc(32, 0x01),
		encryptCallKey: async jids => jids.map(jid => ({ jid, ciphertext: Buffer.alloc(8), encType: 'msg' })),
		selfId: () => SELF
	})
	const session = await manager.handleNode({
		tag: 'call',
		attrs: { from: PEER_A },
		content: [
			{
				tag: 'offer',
				attrs: { 'call-id': CALL_ID, 'call-creator': SELF },
				content: [
					groupInfo(
						{ 'call-id': CALL_ID, 'call-creator': SELF, media: 'audio', 'transaction-id': '2', 'connected-limit': '32' },
						[userNode(PEER_A, 'connected', [[PEER_A, 22]])]
					)
				]
			}
		]
	})
	assert.ok(session instanceof GroupCallSession)
	assert.equal(manager.groupSessions.get(CALL_ID), session)
	assert.equal(manager.get(CALL_ID), session)

	const started = await manager.startGroupCall({ groupJid: GROUP, participants: roster })
	assert.ok(started instanceof GroupCallSession)
	assert.equal(started.groupJid, GROUP)
	const offer = sent.at(-1)
	assert.equal(offer.content[0].tag, 'offer')
	assert.equal(offer.content[0].attrs['group-jid'], GROUP)
})

test('group invites surface as `call` events flagged as group calls', async () => {
	const events = []
	const manager = makeCallManager({
		sendNode: async () => {},
		decryptCallKey: async () => Buffer.alloc(32, 0x01),
		encryptCallKey: async jids => jids.map(jid => ({ jid, ciphertext: Buffer.alloc(8), encType: 'msg' })),
		selfId: () => SELF,
		onEvent: event => events.push(event)
	})
	await manager.handleNode({
		tag: 'call',
		attrs: { from: PEER_A },
		content: [
			{
				tag: 'offer',
				attrs: { 'call-id': CALL_ID, 'call-creator': SELF, 'group-jid': GROUP },
				content: [
					groupInfo(
						{ 'call-id': CALL_ID, 'call-creator': SELF, media: 'audio', 'transaction-id': '2', 'connected-limit': '32' },
						[userNode(PEER_A, 'connected', [[PEER_A, 22]])]
					)
				]
			}
		]
	})

	assert.equal(events.length, 1)
	assert.equal(events[0].status, 'offer')
	assert.equal(events[0].isGroup, true)
	assert.equal(events[0].chatId, GROUP)
	assert.equal(events[0].groupJid, GROUP)
})
