/**
 * WhatsApp STUN/WARP relay framing (ported from meowcaller/stun).
 *
 * An RFC 5389 TLV encoder plus WhatsApp's MESSAGE-INTEGRITY (HMAC-SHA1) and
 * FINGERPRINT (CRC-32), the WASM/Web allocate-request builders used by WhatsApp Web,
 * the consent ping (0x0801), and the response parsers.
 */
import { createHash, createHmac } from 'crypto'

const STUN_MAGIC = 0x2112a442
const STUN_FINGERPRINT_XOR = 0x5354554e
const STUN_XOR_PORT = 0x2112
const STUN_XOR_ADDR = Buffer.from([0x21, 0x12, 0xa4, 0x42])

export const ATTR_MESSAGE_INTEGRITY = 0x0008
export const ATTR_FINGERPRINT = 0x8028
export const ATTR_ERROR_CODE = 0x0009
export const ATTR_RELAY_TOKEN = 0x4000
export const ATTR_RECEIVER_SUBSCRIPTIONS = 0x4021
export const ATTR_STREAM_DESCRIPTORS = 0x4024
export const ATTR_WASM_RELAY_ENDPOINT = 0x0016
export const ATTR_SENDER_SUBSCRIPTIONS_V2 = 0x4025
export const ATTR_PARTICIPANT_COUNT = 0x805a

export const MsgBindingRequest = 0x0001
export const MsgAllocateRequest = 0x0003
export const MsgBindingSuccess = 0x0101
export const MsgAllocateSuccess = 0x0103
export const MsgAllocateError = 0x0113
export const MsgWhatsappPing = 0x0801
export const MsgWhatsappPong = 0x0802

const pad4 = n => (4 - (n % 4)) % 4

/** Encodes one STUN attribute (type, length, value, 4-byte aligned). */
export const stunAttr = (attrType, value) => {
	const buf = Buffer.alloc(4 + value.length + pad4(value.length))
	buf.writeUInt16BE(attrType, 0)
	buf.writeUInt16BE(value.length, 2)
	Buffer.from(value).copy(buf, 4)
	return buf
}

/** CRC-32 (IEEE) as used by STUN FINGERPRINT. */
export const stunFingerprint = buf => {
	// zlib.crc32 would be ideal but is only available on newer Node; hash-based fallback below.
	let crc = 0xffffffff
	for (const byte of buf) {
		crc ^= byte
		for (let i = 0; i < 8; i++) {
			crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1))
		}
	}
	return (crc ^ 0xffffffff) >>> 0
}

const stunPseudoHeader = (msgType, msgLen, transactionId) => {
	const header = Buffer.alloc(20)
	header.writeUInt16BE(msgType, 0)
	header.writeUInt16BE(msgLen, 2)
	header.writeUInt32BE(STUN_MAGIC, 4)
	transactionId.copy(header, 8, 0, 12)
	return header
}

/**
 * Encodes a STUN request: header + attributes, then optional MESSAGE-INTEGRITY and
 * optional FINGERPRINT (each computed over the message as it will appear on the wire).
 */
export const encodeStunRequest = (msgType, transactionId, attrs, integrityKey, includeFingerprint = false) => {
	let body = Buffer.from(attrs)

	if (integrityKey && integrityKey.length) {
		const header = stunPseudoHeader(msgType, body.length + 24, transactionId)
		const mac = createHmac('sha1', integrityKey).update(header).update(body).digest()
		body = Buffer.concat([body, stunAttr(ATTR_MESSAGE_INTEGRITY, mac)])
	}

	if (includeFingerprint) {
		const header = stunPseudoHeader(msgType, body.length + 8, transactionId)
		const fp = (stunFingerprint(Buffer.concat([header, body])) ^ STUN_FINGERPRINT_XOR) >>> 0
		const fpBuf = Buffer.alloc(4)
		fpBuf.writeUInt32BE(fp, 0)
		body = Buffer.concat([body, stunAttr(ATTR_FINGERPRINT, fpBuf)])
	}

	const out = Buffer.alloc(20 + body.length)
	out.writeUInt16BE(msgType, 0)
	out.writeUInt16BE(body.length, 2)
	out.writeUInt32BE(STUN_MAGIC, 4)
	transactionId.copy(out, 8, 0, 12)
	body.copy(out, 20)
	return out
}

/** Native WA sender subscription: 1-byte count + BE SSRC. */
export const createNativeSenderSubscription = ssrc => {
	const buf = Buffer.alloc(5)
	buf[0] = 1
	buf.writeUInt32BE(ssrc >>> 0, 1)
	return buf
}

/** XOR-encodes IPv4:port into 6 bytes (port ^ 0x2112, octets ^ magic cookie). */
export const encodeXorRelayEndpoint = (ipv4, port) => {
	const octets = String(ipv4)
		.split('.')
		.map(part => Number.parseInt(part, 10))
		.filter(n => Number.isInteger(n) && n >= 0 && n <= 255)
	if (octets.length !== 4) {
		return null
	}
	const buf = Buffer.alloc(6)
	buf.writeUInt16BE((port ^ STUN_XOR_PORT) & 0xffff, 0)
	for (let i = 0; i < 4; i++) {
		buf[2 + i] = octets[i] ^ STUN_XOR_ADDR[i]
	}
	return buf
}

const createWasmRelayEndpointAttr = endpointXor => {
	const buf = Buffer.alloc(8)
	buf.writeUInt16BE(1, 0)
	endpointXor.copy(buf, 2, 0, 6)
	return buf
}

const pbTag = (field, wire) => encodeUvarint((field << 3) | wire)
const pbLenDelim = (field, payload) => Buffer.concat([pbTag(field, 2), encodeUvarint(payload.length), payload])
const pbZigzag = n => BigInt((n << 1n) ^ (n >> 63n))

/** Minimal unsigned LEB128 varint encoder. */
export const encodeUvarint = value => {
	const out = []
	let v = BigInt(value)
	do {
		let byte = Number(v & 0x7fn)
		v >>= 7n
		if (v > 0n) {
			byte |= 0x80
		}
		out.push(byte)
	} while (v > 0n)
	return Buffer.from(out)
}

const WASM_STREAM_DESCRIPTOR_PLAN = [
	{ participant: 0, layer: 0 },
	{ participant: 0, layer: 1 },
	{ participant: 0, layer: 2 },
	{ participant: 1, layer: 0 },
	{ participant: 1, layer: 1 },
	{ participant: 1, layer: 2 },
	{ participant: 2, layer: 0 },
	{ participant: 2, layer: 1 },
	{ participant: 2, layer: 2 }
]

/**
 * WASM/Web attr 0x4024 payload: one stream descriptor per non-zero SSRC, in slot order.
 * @param {number[]} ssrcs nine SSRCs
 * @param {number[]} [hbhFecSsrcs] optional [tx, rx] hop-by-hop FEC SSRCs
 */
export const createWasmStreamDescriptors = (ssrcs, hbhFecSsrcs = []) => {
	const parts = []
	ssrcs.forEach((ssrc, i) => {
		if (!ssrc) {
			return
		}
		const plan = WASM_STREAM_DESCRIPTOR_PLAN[i]
		const inner = []
		if (plan.participant !== 0) {
			inner.push(pbTag(1, 0), encodeUvarint(plan.participant))
		}
		if (plan.layer !== 0) {
			inner.push(pbTag(2, 0), encodeUvarint(plan.layer))
		}
		inner.push(pbTag(3, 0), encodeUvarint(ssrc))
		parts.push(pbLenDelim(1, Buffer.concat(inner)))
	})
	hbhFecSsrcs.forEach((ssrc, i) => {
		if (!ssrc) {
			return
		}
		const inner = [
			pbTag(1, 0),
			encodeUvarint(i + 3),
			pbTag(2, 0),
			encodeUvarint(3),
			pbTag(3, 0),
			encodeUvarint(ssrc)
		]
		parts.push(pbLenDelim(1, Buffer.concat(inner)))
	})
	return Buffer.concat(parts)
}

/** Attr 0x4025 sender subscriptions (group mode). */
export const createWasmSenderSubscription = (ssrcs, participantPids, video) => {
	const packed = []
	for (const ssrc of ssrcs) {
		if (ssrc) {
			packed.push(encodeUvarint(ssrc))
		}
	}
	const fields = [pbLenDelim(1, Buffer.concat(packed))]
	for (const pid of participantPids) {
		const participant = [pbTag(1, 0), encodeUvarint(pid)]
		if (video) {
			participant.push(pbTag(2, 0), encodeUvarint(1))
		}
		fields.push(pbLenDelim(2, Buffer.concat(participant)))
	}
	return pbLenDelim(1, pbLenDelim(1, Buffer.concat(fields)))
}

/** Attr 0x4021 receiver subscriptions (group mode). */
export const createWasmGroupReceiverSubscriptions = participantPids =>
	Buffer.concat(participantPids.map(pid => pbLenDelim(2, Buffer.concat([pbTag(1, 0), encodeUvarint(pid)]))))

/**
 * Fixed stream-descriptor blob WhatsApp Web ships (attr 0x4024). Kept as a reference
 * vector: live calls must send descriptors built from the call's derived SSRCs.
 */
export const WASM_STREAM_DESCRIPTORS_TEMPLATE = Buffer.from(
	'0a0618cabc85ae040a08100118a5acafae0a0a08100218d6a4e6f90f0a08080118f7dd9eb60a0a0a0801100118abccb1f30d0a0a0801100218dadaef8a050a08080218c5e9ec8e0b0a0a0802100118fdc2b1b60f0a0a0802100218b097f7b209',
	'hex'
)

/**
 * WASM/Web Allocate: 0x4000 token + 0x4024 stream descriptors + 0x0016 endpoint + MI.
 * @param {Buffer} transactionId 12 bytes
 * @param {Buffer} relayToken
 * @param {Buffer} endpointXor 6 bytes from encodeXorRelayEndpoint
 * @param {number[]} streamSsrcs
 * @param {Buffer} integrityKey relay key from the <te>/<relay> node
 */
export const buildWasmStunAllocateRequest = (transactionId, relayToken, endpointXor, streamSsrcs, integrityKey, extra = {}) => {
	const parts = [stunAttr(ATTR_RELAY_TOKEN, relayToken)]
	if (extra.senderSubscriptions) {
		parts.push(stunAttr(ATTR_SENDER_SUBSCRIPTIONS_V2, extra.senderSubscriptions))
	}
	const descriptors = extra.rawStreamDescriptors ?? createWasmStreamDescriptors(streamSsrcs, extra.hbhFecSsrcs || [])
	parts.push(stunAttr(ATTR_STREAM_DESCRIPTORS, descriptors))
	if (extra.receiverSubscriptions) {
		parts.push(stunAttr(ATTR_RECEIVER_SUBSCRIPTIONS, extra.receiverSubscriptions))
	}
	parts.push(stunAttr(ATTR_WASM_RELAY_ENDPOINT, createWasmRelayEndpointAttr(endpointXor)))
	return encodeStunRequest(MsgAllocateRequest, transactionId, Buffer.concat(parts), integrityKey, false)
}

/** Allocate carrying the fixed WA-Web descriptor template (reference vector only). */
export const buildWasmStunAllocateRequestTemplate = (transactionId, relayToken, endpointXor, integrityKey) =>
	buildWasmStunAllocateRequest(transactionId, relayToken, endpointXor, null, integrityKey, {
		rawStreamDescriptors: WASM_STREAM_DESCRIPTORS_TEMPLATE
	})

/**
 * Group allocate: the 1:1 request plus sender/receiver participant subscriptions, the
 * participant count and, with more than one remote PID, the hop-by-hop FEC streams.
 * Without PIDs the relay cannot bridge participants, so it degrades to a plain allocate.
 */
export const buildWasmGroupAllocateRequest = ({
	transactionId,
	relayToken,
	endpointXor,
	streamSsrcs,
	appDataSsrc,
	participantPids,
	hbhFecSsrcs = [],
	integrityKey
}) => {
	const pids = [...new Set(participantPids ?? [])].sort((a, b) => a - b)
	if (!pids.length) {
		return buildWasmStunAllocateRequest(transactionId, relayToken, endpointXor, streamSsrcs, integrityKey)
	}
	const senderSubscriptions = Buffer.concat([
		createWasmSenderSubscription(streamSsrcs.slice(3, 6), pids, true),
		createWasmSenderSubscription(streamSsrcs.slice(6, 9), [], false),
		createWasmSenderSubscription(streamSsrcs.slice(0, 3), pids, false),
		createWasmSenderSubscription([appDataSsrc], pids, false)
	])
	const parts = [
		stunAttr(ATTR_RELAY_TOKEN, relayToken),
		stunAttr(ATTR_SENDER_SUBSCRIPTIONS_V2, senderSubscriptions),
		stunAttr(ATTR_RECEIVER_SUBSCRIPTIONS, createWasmGroupReceiverSubscriptions(pids)),
		stunAttr(ATTR_STREAM_DESCRIPTORS, createWasmStreamDescriptors(streamSsrcs, pids.length > 1 ? hbhFecSsrcs : [])),
		stunAttr(ATTR_PARTICIPANT_COUNT, encodeUvarint(pids.length)),
		stunAttr(ATTR_WASM_RELAY_ENDPOINT, createWasmRelayEndpointAttr(endpointXor))
	]
	return encodeStunRequest(MsgAllocateRequest, transactionId, Buffer.concat(parts), integrityKey, false)
}

/** Consent ping (0x0801, empty body). */
export const buildWhatsappPing = transactionId => {
	const out = Buffer.alloc(20)
	out.writeUInt16BE(MsgWhatsappPing, 0)
	out.writeUInt32BE(STUN_MAGIC, 4)
	transactionId.copy(out, 8, 0, 12)
	return out
}

/** Binding-success reply to an inbound binding request (ICE consent freshness). */
export const buildBindingSuccess = (request, integrityKey) => {
	const type = stunMessageType(request)
	if (type !== MsgBindingRequest || !integrityKey?.length) {
		return null
	}
	const tx = stunTransactionId(request)
	if (!tx) {
		return null
	}
	return encodeStunRequest(MsgBindingSuccess, tx, Buffer.alloc(0), integrityKey, true)
}

export const isStunPacket = data => data.length >= 2 && (data[0] & 0xc0) === 0x00

export const stunMessageType = data => {
	if (data.length < 2) {
		return null
	}
	return ((data[0] & 0x3f) << 8) | data[1]
}

export const stunTransactionId = data => (data.length < 20 ? null : data.subarray(8, 20))

export const isAllocateOrBindingSuccess = data => {
	if (!isStunPacket(data) || data.length < 20) {
		return false
	}
	const type = stunMessageType(data)
	return type === MsgAllocateSuccess || type === MsgBindingSuccess
}

export const isAllocateError = data => isStunPacket(data) && stunMessageType(data) === MsgAllocateError

export const isWhatsappPong = (data, transactionId) => {
	if (!isStunPacket(data) || stunMessageType(data) !== MsgWhatsappPong) {
		return false
	}
	if (!transactionId?.length) {
		return true
	}
	const tx = stunTransactionId(data)
	return !!tx && tx.equals(transactionId)
}

/** Parses the STUN attributes after the 20-byte header. @returns {{type: number, value: Buffer}[]} */
export const parseStunAttributes = data => {
	if (!isStunPacket(data) || data.length < 20) {
		return []
	}
	const attrs = []
	let off = 20
	while (off + 4 <= data.length) {
		const type = data.readUInt16BE(off)
		const length = data.readUInt16BE(off + 2)
		off += 4
		if (off + length > data.length) {
			break
		}
		attrs.push({ type, value: data.subarray(off, off + length) })
		off += length + pad4(length)
	}
	return attrs
}

/** Numeric STUN error code (class*100 + number) or null. */
export const parseStunErrorCode = data => {
	if (data.length < 20) {
		return null
	}
	const type = stunMessageType(data)
	if (type !== MsgAllocateError && type !== 0x0111) {
		return null
	}
	const bodyLen = data.readUInt16BE(2)
	const end = Math.min(20 + bodyLen, data.length)
	let off = 20
	while (off + 4 <= end) {
		const attrType = data.readUInt16BE(off)
		const length = data.readUInt16BE(off + 2)
		if (attrType === ATTR_ERROR_CODE && length >= 4 && off + 8 <= data.length) {
			return data[off + 6] * 100 + data[off + 7]
		}
		off += 4 + length + pad4(length)
	}
	return null
}

/** Stable digest used only for logging transaction ids. */
export const txIdHex = transactionId => createHash('sha1').update(transactionId).digest('hex').slice(0, 8)
