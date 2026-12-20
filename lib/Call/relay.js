/**
 * WhatsApp media relay transport: UDP -> DTLS -> SCTP -> pre-negotiated DataChannel.
 *
 * Ported from meowcaller/relay. The relay speaks WebRTC data channels but there is no
 * ICE/SDP: the endpoint comes from the call's `<relay>` node, DTLS is a plain client
 * handshake with a self-signed certificate (media authenticity comes from the WARP
 * MESSAGE-INTEGRITY, not from DTLS), and the channel is negotiated out of band: stream
 * id 0, label "pre-negotiated", so no DCEP OPEN is ever exchanged.
 *
 * WARP assigns the SCTP INIT sender to the DTLS server, so this side is passive: it
 * waits for the relay's INIT and only sends its own after a short grace period.
 *
 * `werift` is an optional peer dependency, loaded lazily so bots that never place
 * calls do not need it.
 */
import { createRequire } from 'node:module'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const DATA_CHANNEL_LABEL = 'pre-negotiated'
export const DATA_CHANNEL_ID = 0
export const SCTP_PORT = 5000
const PASSIVE_INIT_GRACE_MS = 1500

let weriftPromise
let sctpModulePromise

/**
 * Lazily loads werift, turning a missing dependency into an actionable error.
 * @returns {Promise<any>}
 */
export const loadWerift = async () => {
	if (!weriftPromise) {
		weriftPromise = import('werift').catch(err => {
			weriftPromise = undefined
			throw new Error(
				`baileys calls: media transport requires the optional "werift" package (npm i werift): ${err.message}`
			)
		})
	}
	return weriftPromise
}

/**
 * werift does not re-export its SCTP association, which is what a raw (ICE-less) relay
 * connection needs, so resolve it from the installed package tree.
 */
const loadSctp = async () => {
	if (!sctpModulePromise) {
		sctpModulePromise = (async () => {
			await loadWerift()
			const require = createRequire(import.meta.url)
			const entry = path.join(path.dirname(require.resolve('werift')), '..', '..', 'sctp', 'src', 'index.js')
			const mod = await import(pathToFileURL(entry).href)
			if (typeof mod.SCTP !== 'function') {
				throw new Error('baileys calls: installed werift does not expose its SCTP association')
			}
			return mod
		})().catch(err => {
			sctpModulePromise = undefined
			throw err
		})
	}
	return sctpModulePromise
}

/** Self-signed DTLS certificate (ECDSA P-256, SHA-256). */
export const createDtlsCertificate = async () => {
	const { createSelfSignedCertificate, SignatureAlgorithm, HashAlgorithm } = await loadWerift()
	return createSelfSignedCertificate({ hash: HashAlgorithm.sha256_4, signature: SignatureAlgorithm.ecdsa_3 })
}

const withTimeout = (promise, ms, label) =>
	Promise.race([
		promise,
		new Promise((_, reject) =>
			setTimeout(() => reject(new Error(`baileys calls: ${label} timed out after ${ms}ms`)), ms).unref()
		)
	])

/** Awaits teardown work without letting a stuck peer block shutdown. */
const settle = (promise, ms = 2000) =>
	Promise.race([
		Promise.resolve(promise).catch(() => {}),
		new Promise(resolve => setTimeout(resolve, ms).unref())
	])

/**
 * One connected relay media channel. Packets handed to `send` must already be
 * E2E-SRTP protected; inbound payloads are raw RTP/RTCP/STUN datagrams.
 */
export class RelayMediaChannel {
	constructor({ udp, dtls, sctp, binaryPpid, logger }) {
		this.udp = udp
		this.dtls = dtls
		this.sctp = sctp
		this.binaryPpid = binaryPpid
		this.logger = logger
		this.closed = false
		this.packetListeners = new Set()
		this._subscription = sctp.onReceive.subscribe((streamId, ppId, data) => {
			if (streamId !== DATA_CHANNEL_ID || ppId !== this.binaryPpid) {
				return
			}
			const packet = Buffer.from(data)
			for (const listener of this.packetListeners) {
				try {
					listener(packet)
				} catch (err) {
					this.logger?.debug?.({ err }, 'relay packet listener failed')
				}
			}
		})
	}

	/**
	 * Connects the whole stack to one relay endpoint.
	 * @param {{host: string, port: number, logger?: any, timeoutMs?: number}} options
	 * @returns {Promise<RelayMediaChannel>}
	 */
	static async connect({ host, port, logger, timeoutMs = 15000 }) {
		const { UdpTransport, DtlsClient } = await loadWerift()
		const { SCTP, WEBRTC_PPID } = await loadSctp()

		const udp = await UdpTransport.init('udp4', { port: 0 })
		// The DTLS socket sends through the transport without an explicit address.
		udp.rinfo = { address: host, port }

		let dtls
		let sctp
		try {
			const { certPem, keyPem, signatureHash } = await createDtlsCertificate()
			dtls = new DtlsClient({ transport: udp, cert: certPem, key: keyPem, signatureHash })
			await withTimeout(dtls.connect(), timeoutMs, 'dtls handshake')

			// SCTP takes over transport.onData, so the bridge reads it lazily.
			const bridge = {
				type: 'bridge',
				address: udp.address,
				closed: false,
				onData: () => {},
				send: async data => {
					await dtls.send(data)
				},
				close: async () => {}
			}
			sctp = new SCTP(bridge, SCTP_PORT)
			sctp.isServer = true
			dtls.onData.subscribe(data => bridge.onData(data))
			await sctp.start(SCTP_PORT)
			const fallback = setTimeout(() => {
				sctp?.startPassiveFallbackInit?.().catch(() => {})
			}, PASSIVE_INIT_GRACE_MS)
			fallback.unref?.()

			logger?.info?.({ host, port }, 'relay media channel connected')
			return new RelayMediaChannel({ udp, dtls, sctp, binaryPpid: WEBRTC_PPID.BINARY, logger })
		} catch (err) {
			await settle((sctp?.stop ?? sctp?.close)?.call(sctp))
			await settle(dtls?.close?.())
			await settle(udp.close())
			throw err
		}
	}

	get isOpen() {
		return !this.closed && this.sctp.state === 'connected'
	}

	/** Resolves once the SCTP association is established. */
	async waitForOpen(timeoutMs = 15000) {
		if (this.isOpen) {
			return
		}
		const { connected, closed } = this.sctp.stateChanged
		await withTimeout(
			new Promise((resolve, reject) => {
				const disposers = [
					connected.subscribe(() => {
						dispose()
						resolve()
					}),
					closed.subscribe(() => {
						dispose()
						reject(new Error('baileys calls: relay SCTP association closed before opening'))
					})
				]
				const dispose = () => disposers.forEach(d => d.unSubscribe())
			}),
			timeoutMs,
			'sctp association'
		)
	}

	/** Subscribes to inbound DataChannel payloads. @returns {() => void} unsubscribe */
	onPacket(listener) {
		this.packetListeners.add(listener)
		return () => this.packetListeners.delete(listener)
	}

	/** Sends one already-protected media packet. */
	async send(packet) {
		if (this.closed) {
			return
		}
		await this.waitForOpen()
		await this.sctp.send(DATA_CHANNEL_ID, this.binaryPpid, Buffer.from(packet))
	}

	async close() {
		if (this.closed) {
			return
		}
		this.closed = true
		this.packetListeners.clear()
		this._subscription?.unSubscribe?.()
		// stop() clears the association timers; the graceful close() can wait on a peer
		// that already went away, which would leave retransmit timers running.
		const stopSctp = this.sctp?.stop ?? this.sctp?.close
		await settle(stopSctp?.call(this.sctp))
		await settle(this.dtls?.close?.())
		await settle(this.udp?.close?.())
	}
}
