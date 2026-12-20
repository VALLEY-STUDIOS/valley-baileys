/**
 * Signaling tests: the load-bearing child order of <offer>/<accept>, relay parsing and
 * codec selection from <voip_settings>.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
	AUDIO_CODEC_MLOW,
	AUDIO_CODEC_OPUS,
	CALL_CAPABILITY_OFFER,
	CALL_CAPABILITY_VIDEO_OFFER,
	buildAccept,
	buildHeartbeat,
	buildOffer,
	buildPreaccept,
	buildTransport,
	chooseRelayEndpoint,
	encodeLatency,
	parseCallAction,
	parseOffer,
	parseRelayNode,
	parseVoipSettings,
	selectAudioCodec
} from '../signaling.js'

const TAGS = node => node.content.map(child => child.tag)
const actionOf = node => node.content[0]

test('offer keeps the mandatory child order', () => {
	const offer = actionOf(
		buildOffer({
			callId: 'CALL',
			to: 'peer@s.whatsapp.net',
			callCreator: 'me@s.whatsapp.net',
			deviceKeys: [{ jid: 'peer:0@s.whatsapp.net', ciphertext: Buffer.from('key'), encType: 'pkmsg' }],
			capability: CALL_CAPABILITY_OFFER
		})
	)
	assert.deepEqual(TAGS(offer), ['audio', 'audio', 'net', 'capability', 'enc', 'encopt'])
	assert.equal(offer.attrs['call-id'], 'CALL')
	assert.equal(offer.content[0].attrs.rate, '8000')
	assert.equal(offer.content[1].attrs.rate, '16000')
	assert.equal(offer.content[2].attrs.medium, '3')
	assert.equal(offer.content[4].attrs.type, 'pkmsg')

	const withPrivacy = actionOf(
		buildOffer({
			callId: 'CALL',
			to: 'peer@s.whatsapp.net',
			callCreator: 'me@s.whatsapp.net',
			deviceKeys: [{ ciphertext: Buffer.from('key') }],
			privacyToken: Buffer.from('token'),
			deviceIdentity: Buffer.from('identity')
		})
	)
	assert.deepEqual(TAGS(withPrivacy), ['privacy', 'audio', 'audio', 'net', 'enc', 'encopt', 'device-identity'])
})

test('multi-device offers use <destination> and video swaps the capability blob', () => {
	const offer = actionOf(
		buildOffer({
			callId: 'CALL',
			to: 'peer@s.whatsapp.net',
			callCreator: 'me@s.whatsapp.net',
			deviceKeys: [
				{ jid: 'peer:0@s.whatsapp.net', ciphertext: Buffer.from('a') },
				{ jid: 'peer:1@s.whatsapp.net', ciphertext: Buffer.from('b') }
			],
			capability: CALL_CAPABILITY_OFFER,
			video: true
		})
	)
	assert.ok(TAGS(offer).includes('video'))
	const destination = offer.content.find(child => child.tag === 'destination')
	assert.equal(destination.content.length, 2)
	assert.equal(destination.content[0].content[0].tag, 'enc')
	const capability = offer.content.find(child => child.tag === 'capability')
	assert.deepEqual(capability.content, CALL_CAPABILITY_VIDEO_OFFER, 'video offers advertise the video capability blob')
})

test('accept and preaccept keep their child order', () => {
	const accept = actionOf(buildAccept({ callId: 'CALL', to: 'peer@s.whatsapp.net', callCreator: 'peer@s.whatsapp.net' }))
	assert.deepEqual(TAGS(accept), ['audio', 'audio', 'net', 'encopt'])
	assert.equal(accept.content[2].attrs.medium, '2')

	const full = actionOf(
		buildAccept({
			callId: 'CALL',
			to: 'peer@s.whatsapp.net',
			callCreator: 'peer@s.whatsapp.net',
			relayTe: Buffer.from('te'),
			rte: Buffer.from('rte'),
			voipSettings: Buffer.from('{}'),
			capability: CALL_CAPABILITY_OFFER,
			metadata: { foo: 'bar' }
		})
	)
	assert.deepEqual(TAGS(full), ['audio', 'audio', 'te', 'net', 'encopt', 'capability', 'metadata', 'rte', 'voip_settings'])
	assert.equal(full.content[2].attrs.priority, '2')
	assert.equal(full.content[8].attrs.uncompressed, '1')

	const preaccept = buildPreaccept({ callId: 'CALL', to: 'peer@s.whatsapp.net', callCreator: 'me@s.whatsapp.net', id: 'WRAP' })
	assert.equal(preaccept.attrs.id, 'WRAP')
	assert.deepEqual(TAGS(actionOf(preaccept)), ['audio', 'audio', 'encopt', 'capability'])
})

test('transport drops the net protocol only for type 9', () => {
	const netOf = node => actionOf(node).content.find(child => child.tag === 'net')
	assert.equal(netOf(buildTransport({ callId: 'C', to: 'p', callCreator: 'c' })).attrs.protocol, '0')
	assert.equal(netOf(buildTransport({ callId: 'C', to: 'p', callCreator: 'c', transportMessageType: '9' })).attrs.protocol, undefined)
	assert.equal(netOf(buildTransport({ callId: 'C', to: 'p', callCreator: 'c', transportMessageType: '3' })).attrs.protocol, '0')
})

test('heartbeat is addressed to <callId>@call and latency is offset-encoded', () => {
	assert.equal(buildHeartbeat({ callId: 'ABC', callCreator: 'c', id: 'i' }).attrs.to, 'ABC@call')
	assert.equal(encodeLatency(0), '33554432')
	assert.equal(encodeLatency(137), '33554569')
})

test('relay parsing handles indexed tokens, IPv4 endpoints and peer participants', () => {
	const relay = {
		tag: 'relay',
		attrs: { peer_pid: '42' },
		content: [
			{ tag: 'key', content: Buffer.from('relay-key') },
			{ tag: 'token', attrs: { id: '1' }, content: Buffer.from('second') },
			{ tag: 'token', attrs: { id: '0' }, content: Buffer.from('first') },
			{ tag: 'participant', attrs: { pid: '42', jid: 'peer:0@s.whatsapp.net' } },
			{
				tag: 'te2',
				attrs: { relay_id: '7', relay_name: 'gru1', token_id: '1', auth_token_id: '0', is_fna: '1' },
				content: Buffer.from([10, 0, 0, 1, 0x1f, 0x90])
			},
			{
				tag: 'te2',
				attrs: { relay_id: '8', relay_name: 'gru2', token_id: '0', auth_token_id: '3' },
				content: Buffer.from([10, 0, 0, 2, 0x0d, 0x05])
			},
			{ tag: 'te2', attrs: { relay_name: 'ipv6' }, content: Buffer.alloc(18) }
		]
	}
	const parsed = parseRelayNode(relay)
	assert.equal(parsed.key.toString(), 'relay-key')
	assert.deepEqual(parsed.tokens.map(t => t.toString()), ['first', 'second'])
	assert.equal(parsed.peerJid, 'peer:0@s.whatsapp.net')
	assert.equal(parsed.endpoints.length, 2, 'IPv6 endpoints are skipped')
	assert.deepEqual(parsed.endpoints[0], {
		relayId: 7,
		relayName: 'gru1',
		tokenId: 1,
		authTokenId: 0,
		isFna: true,
		ipv4: '10.0.0.1',
		port: 8080
	})

	assert.equal(chooseRelayEndpoint(parsed, { inbound: true }).relayName, 'gru1')
	assert.equal(chooseRelayEndpoint(parsed).relayName, 'gru2')
})

test('voip settings default to MLow and only explicit false selects Opus', () => {
	assert.deepEqual(parseVoipSettings(undefined), { present: false, useMlowCodecV1: true, frameMs: 0, targetBitrate: 0 })
	assert.equal(selectAudioCodec(parseVoipSettings(undefined)), AUDIO_CODEC_MLOW)

	const mlow = parseVoipSettings(Buffer.from(JSON.stringify({ encode: { use_mlow_codec_v1: 'true', frame_ms: '60' }, rc: { target_bitrate: '24000' } })))
	assert.deepEqual(mlow, { present: true, useMlowCodecV1: true, frameMs: 60, targetBitrate: 24000 })
	assert.equal(selectAudioCodec(mlow), AUDIO_CODEC_MLOW)

	const opus = parseVoipSettings(Buffer.from('{"encode":{"use_mlow_codec_v1":"false"}}'))
	assert.equal(selectAudioCodec(opus), AUDIO_CODEC_OPUS)

	assert.equal(parseVoipSettings(Buffer.from('not json')).present, false, 'malformed JSON keeps the MLow default')
})

test('parseOffer collects per-device keys, audio rates and relay data', () => {
	const offer = actionOf(
		buildOffer({
			callId: 'CALL',
			to: 'peer@s.whatsapp.net',
			callCreator: 'me@s.whatsapp.net',
			deviceKeys: [
				{ jid: 'peer:0@s.whatsapp.net', ciphertext: Buffer.from('k0') },
				{ jid: 'peer:1@s.whatsapp.net', ciphertext: Buffer.from('k1') }
			],
			deviceIdentity: Buffer.from('identity')
		})
	)
	offer.content.push({ tag: 'relay', content: [{ tag: 'key', content: Buffer.from('rk') }] })
	offer.content.push({ tag: 'voip_settings', content: Buffer.from('{"encode":{"use_mlow_codec_v1":"false"}}') })

	const parsed = parseOffer(offer)
	assert.deepEqual(parsed.deviceKeys.map(k => k.ciphertext.toString()), ['k0', 'k1'])
	assert.deepEqual(parsed.audioRates, [8000, 16000])
	assert.equal(parsed.video, false)
	assert.equal(parsed.relay.key.toString(), 'rk')
	assert.equal(selectAudioCodec(parsed.voipSettings), AUDIO_CODEC_OPUS)
	assert.equal(parsed.deviceIdentity.toString(), 'identity')

	assert.deepEqual(parseCallAction({ tag: 'call', attrs: { id: 'W' }, content: [offer] }), {
		action: 'offer',
		callId: 'CALL',
		callCreator: 'me@s.whatsapp.net',
		wrapperId: 'W',
		node: offer
	})
})
