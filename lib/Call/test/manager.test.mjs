/**
 * Call manager tests: outbound offer construction, inbound routing by call id and
 * session cleanup once a call ends.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import { makeCallManager } from '../manager.js'
import { CALL_STATE } from '../session.js'
import { buildOffer, CALL_CAPABILITY_OFFER, parseCallAction } from '../signaling.js'

const SELF = '11111111-1111-4111-8111-111111111111:0@lid'
const PEER = '22222222-2222-4222-8222-222222222222:0@lid'

const makeManager = (sent = [], events = []) => {
	const manager = makeCallManager({
		selfId: SELF,
		sendNode: async node => sent.push(node),
		onEvent: event => events.push(event),
		decryptCallKey: async () => Buffer.alloc(32, 7),
		encryptCallKey: async (jids, callKey) => {
			assert.equal(callKey.length, 32)
			return jids.map(jid => ({ jid, ciphertext: Buffer.from(`enc:${jid}`), encType: 'pkmsg' }))
		}
	})
	return { manager, sent, events }
}

test('startCall sends an offer and tracks the session', async () => {
	const { manager, sent } = makeManager()
	const session = await manager.startCall({ peerJid: PEER, deviceJids: [`${PEER}:0`, `${PEER}:1`] })

	assert.equal(session.state, CALL_STATE.OFFERING)
	assert.equal(sent.length, 1)
	const { action, callId } = parseCallAction(sent[0])
	assert.equal(action, 'offer')
	assert.equal(callId, session.callId)
	assert.match(callId, /^[0-9A-F]{32}$/)
	assert.equal(manager.get(callId), session)

	const destination = sent[0].content[0].content.find(child => child.tag === 'destination')
	assert.equal(destination.content.length, 2)
})

test('inbound offers create sessions and later actions are routed by call id', async () => {
	const { manager, sent } = makeManager()
	const offer = buildOffer({
		callId: 'CALLID',
		to: SELF,
		callCreator: PEER,
		deviceKeys: [{ jid: PEER, ciphertext: Buffer.from('enc') }],
		capability: CALL_CAPABILITY_OFFER
	})

	const session = await manager.handleNode({ tag: 'call', attrs: { from: PEER }, content: offer.content })
	assert.equal(session.state, CALL_STATE.RINGING)
	assert.equal(manager.sessions.size, 1)

	const unknown = await manager.handleNode({
		tag: 'call',
		attrs: { from: PEER },
		content: [{ tag: 'accept', attrs: { 'call-id': 'OTHER', 'call-creator': PEER } }]
	})
	assert.equal(unknown, null, 'actions for unknown calls are ignored')

	await session.accept()
	assert.equal(session.state, CALL_STATE.CONNECTING)
	await manager.handleNode({
		tag: 'call',
		attrs: { from: PEER },
		content: [{ tag: 'terminate', attrs: { 'call-id': 'CALLID', 'call-creator': PEER, reason: 'hangup' } }]
	})
	assert.equal(session.state, CALL_STATE.ENDED)
	assert.equal(manager.sessions.size, 0, 'ended sessions are dropped')
	assert.equal(sent.at(-1).content[0].tag, 'accept')
})

test('inbound stanzas are emitted as `call` events', async () => {
	const { manager, events } = makeManager()
	const offer = buildOffer({
		callId: 'EVENTCALL',
		to: SELF,
		callCreator: PEER,
		deviceKeys: [{ jid: PEER, ciphertext: Buffer.from('enc') }],
		capability: CALL_CAPABILITY_OFFER
	})
	await manager.handleNode({ tag: 'call', attrs: { from: PEER }, content: offer.content })
	await manager.handleNode({
		tag: 'call',
		attrs: { from: PEER },
		content: [{ tag: 'terminate', attrs: { 'call-id': 'EVENTCALL', 'call-creator': PEER, reason: 'hangup' } }]
	})

	assert.equal(events.length, 2)
	assert.deepEqual(
		events.map(event => event.status),
		['offer', 'terminate']
	)
	const [first] = events
	assert.equal(first.id, 'EVENTCALL')
	assert.equal(first.chatId, PEER)
	assert.equal(first.from, PEER)
	assert.equal(first.offline, false)
	assert.equal(first.isGroup, false)
	assert.ok(first.date instanceof Date)
})

test('non-status actions and unknown calls emit nothing', async () => {
	const { manager, events } = makeManager()
	await manager.handleNode({
		tag: 'call',
		attrs: { from: PEER },
		content: [{ tag: 'heartbeat', attrs: { 'call-id': 'NOPE', 'call-creator': PEER } }]
	})
	assert.deepEqual(events, [])
})
