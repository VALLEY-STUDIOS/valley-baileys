/**
 * WhatsApp VoIP crypto primitives, ported from meowcaller (Go).
 *
 * Layout of a 1:1 call packet on the relay:
 *   RTP header (PT 120, WARP extension 0xdebe) || E2E-SRTP payload || WARP MI tag (4B)
 *
 * The E2E layer is libsrtp-style AES-CM (AES-128-CTR) keyed per participant from the
 * callKey via HKDF-SHA256, authenticated with a truncated HMAC-SHA1 (the "WARP MI").
 * The hop-by-hop (HBH) layer is only used by the SFU in group calls and is provided
 * here for completeness.
 */
import { createCipheriv, createHmac, hkdfSync, timingSafeEqual } from 'crypto'

export const WARP_EXT_PROFILE = 0xdebe
export const WARP_MI_TAG_LEN = 4
export const SRTCP_AUTH_TAG_LEN = 10
export const RTCP_HEADER_LEN = 8

/**
 * HKDF-SHA256 (RFC 5869). Node's hkdfSync takes (digest, ikm, salt, info, keylen).
 * @param {Buffer} salt
 * @param {Buffer} ikm
 * @param {Buffer|string} info
 * @param {number} length
 * @returns {Buffer}
 */
export const hkdfSha256 = (salt, ikm, info, length) =>
	Buffer.from(hkdfSync('sha256', ikm, salt, typeof info === 'string' ? Buffer.from(info, 'utf8') : info, length))

/**
 * libsrtp AES-CM PRF: IV = master salt with `label` XORed into byte 7, then AES-128-CTR
 * keystream over `length` zero bytes.
 * @returns {Buffer}
 */
export const aesCmKdf = (masterKey, masterSalt, label, length) => {
	const iv = Buffer.alloc(16)
	masterSalt.copy(iv, 0, 0, 14)
	iv[7] ^= label
	return Buffer.from(createCipheriv('aes-128-ctr', masterKey, iv).update(Buffer.alloc(length)))
}

/**
 * Splits the 46-byte master (16 key + 14 salt + padding) and expands the three
 * session values with the given libsrtp labels.
 * @returns {{cipherKey: Buffer, salt: Buffer, authKey: Buffer}}
 */
export const deriveSessionKeysFromMaster = (master, cipherLabel = 0x00, authLabel = 0x01, saltLabel = 0x02) => {
	const masterKey = master.subarray(0, 16)
	const masterSalt = master.subarray(16, 30)
	return {
		cipherKey: aesCmKdf(masterKey, masterSalt, cipherLabel, 16),
		authKey: aesCmKdf(masterKey, masterSalt, authLabel, 20),
		salt: aesCmKdf(masterKey, masterSalt, saltLabel, 14)
	}
}

/**
 * E2E 1:1 SRTP keys for one participant (HKDF info = device-qualified LID).
 * @param {Buffer} callKey 32+ byte call key exchanged in the offer
 * @param {string} participantId
 */
export const deriveE2eKeys = (callKey, participantId) => {
	if (callKey.length < 32) {
		throw new Error('e2e srtp: callKey shorter than 32 bytes')
	}
	const master = hkdfSha256(Buffer.alloc(32), callKey.subarray(0, 32), participantId, 46)
	return deriveSessionKeysFromMaster(master)
}

/** E2E SRTCP keys for one participant (RFC 3711 labels 3/4/5). */
export const deriveE2eSrtcpKeys = (callKey, participantId) => {
	if (callKey.length < 32) {
		throw new Error('e2e srtcp: callKey shorter than 32 bytes')
	}
	const master = hkdfSha256(Buffer.alloc(32), callKey.subarray(0, 32), participantId, 46)
	return deriveSessionKeysFromMaster(master, 0x03, 0x04, 0x05)
}

/**
 * E2E RTP IV: salt right-aligned in 16 bytes, SSRC XORed into bytes 4-7 and the
 * 48-bit packet index (ROC<<16 | seq) XORed into bytes 8-13.
 */
export const buildE2eRtpIv = (salt, ssrc, roc, seq) => {
	const iv = Buffer.alloc(16)
	const off = 14 - salt.length
	salt.copy(iv, off, 0, salt.length)
	iv[4] ^= (ssrc >>> 24) & 0xff
	iv[5] ^= (ssrc >>> 16) & 0xff
	iv[6] ^= (ssrc >>> 8) & 0xff
	iv[7] ^= ssrc & 0xff
	const packetIndex = BigInt(roc) * 0x10000n + BigInt(seq)
	const hi16 = Number((packetIndex >> 32n) & 0xffffn)
	const lo32 = Number(packetIndex & 0xffffffffn)
	iv[8] ^= (hi16 >>> 8) & 0xff
	iv[9] ^= hi16 & 0xff
	iv[10] ^= (lo32 >>> 24) & 0xff
	iv[11] ^= (lo32 >>> 16) & 0xff
	iv[12] ^= (lo32 >>> 8) & 0xff
	iv[13] ^= lo32 & 0xff
	return iv
}

/** AES-128-CTR over the RTP payload (encrypt and decrypt are the same operation). */
export const cryptPayload = (keys, ssrc, seq, roc, payload) => {
	const iv = buildE2eRtpIv(keys.salt, ssrc, roc, seq)
	return Buffer.from(createCipheriv('aes-128-ctr', keys.cipherKey, iv).update(payload))
}

/** Encrypts + authenticates one RTCP packet (SRTCP). */
export const protectSrtcp = (keys, senderSsrc, index, rtcp) => {
	const split = Math.min(rtcp.length, RTCP_HEADER_LEN)
	const head = rtcp.subarray(0, split)
	const body = cryptPayload(keys, senderSsrc, index & 0xffff, index >>> 16, rtcp.subarray(split))
	const indexWord = Buffer.alloc(4)
	indexWord.writeUInt32BE((0x80000000 | index) >>> 0, 0)
	const out = Buffer.concat([head, body, indexWord])
	return Buffer.concat([out, createHmac('sha1', keys.authKey).update(out).digest().subarray(0, SRTCP_AUTH_TAG_LEN)])
}

/** Authenticates + decrypts one SRTCP packet. @returns {{rtcp: Buffer, index: number} | null} */
export const unprotectSrtcp = (keys, senderSsrc, packet) => {
	if (packet.length < RTCP_HEADER_LEN + 4 + SRTCP_AUTH_TAG_LEN) {
		return null
	}
	const tagStart = packet.length - SRTCP_AUTH_TAG_LEN
	const expected = createHmac('sha1', keys.authKey).update(packet.subarray(0, tagStart)).digest().subarray(0, SRTCP_AUTH_TAG_LEN)
	if (!timingSafeEqual(expected, packet.subarray(tagStart))) {
		return null
	}
	const indexStart = tagStart - 4
	const index = packet.readUInt32BE(indexStart) & 0x7fffffff
	const body = cryptPayload(keys, senderSsrc, index & 0xffff, index >>> 16, packet.subarray(RTCP_HEADER_LEN, indexStart))
	return { rtcp: Buffer.concat([packet.subarray(0, RTCP_HEADER_LEN), body]), index }
}

/** WARP MESSAGE-INTEGRITY: first 4 bytes of HMAC-SHA1(authKey, packet || ROC_be32). */
export const computeWarpMiTag = (authKey, packet, roc, tagLen = WARP_MI_TAG_LEN) => {
	const rocBuf = Buffer.alloc(4)
	rocBuf.writeUInt32BE(roc >>> 0, 0)
	return createHmac('sha1', authKey).update(packet).update(rocBuf).digest().subarray(0, tagLen)
}

export const appendWarpMiTag = (authKey, packet, roc, tagLen = WARP_MI_TAG_LEN) =>
	Buffer.concat([packet, computeWarpMiTag(authKey, packet, roc, tagLen)])

export const verifyWarpMiTag = (authKey, packet, roc, receivedTag, tagLen = WARP_MI_TAG_LEN) => {
	if (!receivedTag || receivedTag.length !== tagLen || tagLen <= 0 || tagLen > 20) {
		return false
	}
	const expected = computeWarpMiTag(authKey, packet, roc, tagLen)
	return timingSafeEqual(expected, receivedTag)
}

/** Send-side ROC tracker (bumps on a 16-bit wrap below -32768). */
export class RocTracker {
	constructor() {
		this.roc = 0
		this.lastSeq = 0
		this.initialized = false
	}

	advance(seq) {
		if (!this.initialized) {
			this.lastSeq = seq
			this.initialized = true
			return this.roc
		}
		const delta = seq - this.lastSeq
		if (delta < -32768) {
			this.roc = (this.roc + 1) >>> 0
		}
		this.lastSeq = seq
		return this.roc
	}
}

/** Receive-side ROC estimator (RFC 3711 guess-index), two-phase like the reference. */
export class RecvRocTracker {
	constructor() {
		this.roc = 0
		this.sL = 0
		this.initialized = false
	}

	estimateRoc(seq) {
		if (!this.initialized) {
			return this.roc
		}
		if (this.sL < 0x8000) {
			return seq - this.sL > 0x8000 ? (this.roc - 1) >>> 0 : this.roc
		}
		return this.sL - seq > 0x8000 ? (this.roc + 1) >>> 0 : this.roc
	}

	commitRoc(v, seq) {
		if (!this.initialized) {
			this.sL = seq
			this.initialized = true
			return
		}
		if (v === this.roc) {
			if (seq > this.sL) {
				this.sL = seq
			}
		} else if (v === ((this.roc + 1) >>> 0)) {
			this.roc = v
			this.sL = seq
		}
	}

	guessRoc(seq) {
		const v = this.estimateRoc(seq)
		this.commitRoc(v, seq)
		return v
	}
}

/**
 * HBH (relay/SFU) key schedule: HKDF(salt=masterSalt, ikm=masterKey, info=label, 30).
 * `direction` is "uplink" or "downlink".
 */
export const deriveHbhSrtpKey = (hbhKey, direction) => {
	if (hbhKey.length !== 30) {
		throw new Error('hbh srtp: key must be exactly 30 bytes')
	}
	const masterKey = hbhKey.subarray(0, 16)
	const masterSalt = hbhKey.subarray(16, 30)
	const srtcpSalt = hkdfSha256(Buffer.alloc(32), masterSalt, `${direction} hbh srtcp salt`, 32)
	return hkdfSha256(srtcpSalt, masterKey, `${direction} hbh srtcp key`, 30)
}

/** Splits a 30-byte HBH crypto key into master key + master salt. */
export const keyingFromHbhKey = hbhKey => ({
	masterKey: Buffer.from(hbhKey.subarray(0, 16)),
	masterSalt: Buffer.from(hbhKey.subarray(16, 30))
})

/**
 * libsrtp AES-ICM: counter = (salt padded to 16) XOR iv, incremented with a single
 * carry from byte 15 into byte 14 (faithful to libsrtp, not a 128-bit CTR).
 */
export const aesIcmCrypt = (key30, iv16, data) => {
	const counter = Buffer.alloc(16)
	key30.copy(counter, 0, 16, 30)
	for (let i = 0; i < 16; i++) {
		counter[i] ^= iv16[i]
	}
	const cipher = createCipheriv('aes-128-ecb', key30.subarray(0, 16), null)
	cipher.setAutoPadding(false)
	const out = Buffer.alloc(data.length)
	for (let pos = 0; pos < data.length; pos += 16) {
		const ks = cipher.update(counter)
		const n = Math.min(16, data.length - pos)
		for (let i = 0; i < n; i++) {
			out[pos + i] = data[pos + i] ^ ks[i]
		}
		counter[15] = (counter[15] + 1) & 0xff
		if (counter[15] === 0) {
			counter[14] = (counter[14] + 1) & 0xff
		}
	}
	return out
}

/** libsrtp srtp_kdf_generate: IV zero except byte 7 = label. */
const deriveSessionBytes = (masterKey, masterSalt, label, length) => {
	const iv = Buffer.alloc(16)
	iv[7] = label
	return aesIcmCrypt(Buffer.concat([masterKey.subarray(0, 16), masterSalt.subarray(0, 14)]), iv, Buffer.alloc(length))
}

/** Expands HBH keying material into AES_CM_128_HMAC_SHA1_80 session keys. */
export const expandLibsrtpSessionKeys = keying => ({
	sessionKey: deriveSessionBytes(keying.masterKey, keying.masterSalt, 0x00, 16),
	sessionSalt: deriveSessionBytes(keying.masterKey, keying.masterSalt, 0x02, 14),
	authKey: deriveSessionBytes(keying.masterKey, keying.masterSalt, 0x01, 20)
})

/** HBH AES-ICM nonce: zero, SSRC at 4-7, (packetIndex << 16) at 8-15. */
export const buildRtpIcmNonce = (ssrc, packetIndex) => {
	const iv = Buffer.alloc(16)
	iv.writeUInt32BE(ssrc >>> 0, 4)
	iv.writeBigUInt64BE((BigInt(packetIndex) << 16n) & 0xffffffffffffffffn, 8)
	return iv
}

/** HBH payload cipher (symmetric). */
export const cryptRtpPayloadHbh = (session, ssrc, packetIndex, payload) => {
	const icmKey = Buffer.concat([session.sessionKey, session.sessionSalt])
	return aesIcmCrypt(icmKey, buildRtpIcmNonce(ssrc, packetIndex), payload)
}
