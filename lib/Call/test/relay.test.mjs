/**
 * Loopback test for the relay media transport: a local DTLS server + SCTP association
 * playing the relay role (active INIT sender, stream 0 / binary PPID). Verifies the
 * handshake, association establishment and bidirectional packet delivery.
 */
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import path from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'

import { DATA_CHANNEL_ID, RelayMediaChannel, createDtlsCertificate, loadWerift } from '../relay.js'

const withTimeout = (promise, ms, label) =>
	Promise.race([
		promise,
		new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms).unref())
	])

const waitFor = async (predicate, ms, label) => {
	const deadline = Date.now() + ms
	while (Date.now() < deadline) {
		if (predicate()) {
			return
		}
		await new Promise(r => setTimeout(r, 20))
	}
	throw new Error(`${label} timed out after ${ms}ms`)
}

test('relay media channel carries packets over DTLS+SCTP+DataChannel', async () => {
	const { UdpTransport, DtlsServer } = await loadWerift()
	const require = createRequire(import.meta.url)
	const { SCTP, WEBRTC_PPID } = await import(
		pathToFileURL(path.join(path.dirname(require.resolve('werift')), '..', '..', 'sctp', 'src', 'index.js')).href
	)

	const serverUdp = await UdpTransport.init('udp4', { port: 0 })
	const { certPem, keyPem, signatureHash } = await createDtlsCertificate()
	const serverDtls = new DtlsServer({ transport: serverUdp, cert: certPem, key: keyPem, signatureHash })

	const receivedByRelay = []
	const serverBridge = {
		type: 'bridge',
		address: serverUdp.address,
		closed: false,
		onData: () => {},
		send: async data => {
			await serverDtls.send(data)
		},
		close: async () => {}
	}
	// WARP: the DTLS server is the SCTP INIT sender (active side).
	const relaySctp = new SCTP(serverBridge, 5000)
	relaySctp.isServer = false
	serverDtls.onData.subscribe(data => serverBridge.onData(data))
	relaySctp.onReceive.subscribe((streamId, ppId, data) => {
		if (streamId === DATA_CHANNEL_ID && ppId === WEBRTC_PPID.BINARY) {
			receivedByRelay.push(Buffer.from(data))
		}
	})

	let client
	try {
		client = await withTimeout(
			RelayMediaChannel.connect({ host: '127.0.0.1', port: serverUdp.port }),
			15000,
			'relay connect'
		)
		await withTimeout(relaySctp.start(5000), 15000, 'relay sctp start')
		await withTimeout(client.waitForOpen(15000), 15000, 'client association')

		const payload = Buffer.from('90f800010000000012345678debe000010213243', 'hex')
		await withTimeout(client.send(payload), 10000, 'client send')
		await waitFor(() => receivedByRelay.length === 1, 10000, 'relay receive')
		assert.deepEqual(receivedByRelay[0], payload)

		const inbound = []
		client.onPacket(packet => inbound.push(packet))
		await withTimeout(relaySctp.send(DATA_CHANNEL_ID, WEBRTC_PPID.BINARY, Buffer.from('inbound-packet')), 10000, 'relay send')
		await waitFor(() => inbound.length === 1, 10000, 'client receive')
		assert.deepEqual(inbound[0], Buffer.from('inbound-packet'))

		const unsubscribe = client.onPacket(() => {})
		unsubscribe()
	} finally {
		await client?.close()
		await (relaySctp.stop ?? relaySctp.close)?.call(relaySctp).catch?.(() => {})
		await serverDtls.close?.().catch?.(() => {})
		await serverUdp.close().catch(() => {})
	}
})
