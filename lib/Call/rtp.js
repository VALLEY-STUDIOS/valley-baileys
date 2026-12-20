/**
 * WhatsApp RTP framing and RTCP (ported from meowcaller/rtp).
 *
 * Speech packets carry a 16-byte header: the 12-byte RTP fixed header plus one
 * extension word block with profile 0xdebe (WARP) and zero words. DTX packets carry
 * 20 bytes (one extra extension word). Payload type 120 is WhatsApp audio; 121 also
 * appears on the wire.
 */
import { WARP_EXT_PROFILE } from './crypto.js'

export const RTP_PAYLOAD_TYPE_AUDIO = 120
export const RTP_PAYLOAD_TYPE_AUDIO_ALT = 121
export const RTP_PAYLOAD_TYPE_APP_DATA = 119
export const RTP_PAYLOAD_TYPE_H264 = 97

export const RTP_HEADER_SPEECH = 16
export const RTP_HEADER_DTX = 20
export const RTP_HEADER_VIDEO = 28
export const DTX_EXTENSION_WORD = 0x30010000

export const RTCP_PT_SR = 200
export const RTCP_PT_SDES = 202
export const RTCP_PT_PSFB = 206
export const RTCP_PT_WA_COMPACT = 208
export const RTCP_PT_WA_COMPACT2 = 209
export const RTCP_HEADER_LEN = 8

const NTP_UNIX_OFFSET_SECS = 2208988800

export const isWhatsappOpusPayloadType = pt => pt === RTP_PAYLOAD_TYPE_AUDIO || pt === RTP_PAYLOAD_TYPE_AUDIO_ALT

/** DTX / comfort-noise frames (RFC 0x10, mlow 0x90, warmup). */
export const isOpusDtxPayload = payload => {
	if (payload.length === 0) {
		return false
	}
	if (payload.length === 1) {
		return payload[0] === 0x10 || payload[0] === 0x88 || payload[0] === 0x90
	}
	if (payload.length > 15) {
		return false
	}
	const b0 = payload[0]
	if ((b0 & 0xf8) === 0x08 || b0 === 0x0a) {
		return true
	}
	return (b0 & 0xf0) === 0x30 && payload.length <= 6
}

/** MLow speech frames (20 ms 0x48..0x4f or 60 ms 0x50..0x57). */
export const isMlowSpeechPayload = payload => {
	if (payload.length < 18) {
		return false
	}
	const b0 = payload[0]
	return (b0 & 0xf8) === 0x48 || (b0 & 0xf8) === 0x50
}

export const isRtpVersion2 = data => data.length >= 12 && ((data[0] >> 6) & 0x03) === 2

/** Full on-wire header length (12 + CSRC + extension words) or null when malformed. */
export const rtpHeaderByteLength = data => {
	if (data.length < 12 || (data[0] >> 6) & 0x03 !== 2) {
		return null
	}
	const cc = data[0] & 0x0f
	let headerLen = 12 + cc * 4
	if (data.length < headerLen) {
		return null
	}
	if ((data[0] >> 4) & 1) {
		if (data.length < headerLen + 4) {
			return null
		}
		const extWords = data.readUInt16BE(headerLen + 2)
		headerLen += 4 + extWords * 4
		if (data.length < headerLen) {
			return null
		}
	}
	return headerLen
}

/** Parses the fixed RTP header fields (the extension payload is left undecoded). */
export const parseRtpHeader = data => {
	const headerLen = rtpHeaderByteLength(data)
	if (headerLen === null) {
		return null
	}
	return {
		marker: ((data[1] >> 7) & 1) === 1,
		payloadType: data[1] & 0x7f,
		sequenceNumber: data.readUInt16BE(2),
		timestamp: data.readUInt32BE(4),
		ssrc: data.readUInt32BE(8),
		headerLength: headerLen
	}
}

/**
 * Encodes an RTP header with the WARP extension.
 * @param {{ssrc: number, sequenceNumber: number, timestamp: number, payloadType?: number, marker?: boolean, extensionWord?: number|null}} header
 */
export const encodeRtpHeader = header => {
	const hasExtWord = header.extensionWord != null
	const size = hasExtWord ? RTP_HEADER_DTX : RTP_HEADER_SPEECH
	const buf = Buffer.alloc(size)
	buf[0] = 2 << 6
	if (size > 12) {
		buf[0] |= 0x10
	}
	buf[1] = (header.payloadType ?? RTP_PAYLOAD_TYPE_AUDIO) & 0x7f
	if (header.marker) {
		buf[1] |= 0x80
	}
	buf.writeUInt16BE(header.sequenceNumber & 0xffff, 2)
	buf.writeUInt32BE(header.timestamp >>> 0, 4)
	buf.writeUInt32BE(header.ssrc >>> 0, 8)
	buf.writeUInt16BE(WARP_EXT_PROFILE, 12)
	buf.writeUInt16BE(hasExtWord ? 1 : 0, 14)
	if (hasExtWord) {
		buf.writeUInt32BE(header.extensionWord >>> 0, 16)
	}
	return buf
}

/** Send-side RTP sequencer: sequence starts at 1, timestamp advances per packet. */
export class RtpStream {
	constructor(ssrc, samplesPerPacket = 320) {
		this.ssrc = ssrc >>> 0
		this.samplesPerPacket = samplesPerPacket
		this.seq = 0
		this.timestamp = 0
		this.packetIndex = 0
	}

	nextPacket(marker = false) {
		this.seq = (this.seq + 1) & 0xffff
		const header = {
			ssrc: this.ssrc,
			sequenceNumber: this.seq,
			timestamp: this.timestamp >>> 0,
			payloadType: RTP_PAYLOAD_TYPE_AUDIO,
			marker,
			extensionWord: null
		}
		this.timestamp = (this.timestamp + this.samplesPerPacket) >>> 0
		this.packetIndex++
		return header
	}
}

export const isRtcpPacket = data => {
	if (data.length < RTCP_HEADER_LEN) {
		return false
	}
	if ((data[0] >> 6) & 0x03 !== 2) {
		return false
	}
	return data[1] >= 192 && data[1] <= 223
}

export const parseRtcpSenderSsrc = data => (data.length < 8 || (data[0] >> 6) & 0x03 !== 2 ? null : data.readUInt32BE(4))

/** 12-byte WhatsApp compact report (PT 208). */
export const buildCompactRtcp208 = (localSsrc, remoteSsrc) => {
	const buf = Buffer.alloc(12)
	buf[0] = 0x81
	buf[1] = RTCP_PT_WA_COMPACT
	buf[3] = 2
	buf.writeUInt32BE(localSsrc >>> 0, 4)
	buf.writeUInt32BE(remoteSsrc >>> 0, 8)
	return buf
}

/** 8-byte WhatsApp compact report (PT 209). */
export const buildCompactRtcp209 = localSsrc => {
	const buf = Buffer.alloc(8)
	buf[0] = 0x81
	buf[1] = RTCP_PT_WA_COMPACT2
	buf[3] = 1
	buf.writeUInt32BE(localSsrc >>> 0, 4)
	return buf
}

/**
 * 28-byte RTCP Sender Report (PT 200, RC=0).
 * @param {{packetsSent: number, octetsSent: number, rtpTimestamp: number}} stats
 * @param {number} nowMs wall clock in ms
 */
export const buildSenderReport = (localSsrc, stats, nowMs) => {
	const buf = Buffer.alloc(28)
	buf[0] = 0x80
	buf[1] = RTCP_PT_SR
	buf[3] = 6
	buf.writeUInt32BE(localSsrc >>> 0, 4)
	const ntpSec = Math.floor(nowMs / 1000) + NTP_UNIX_OFFSET_SECS
	const ntpFrac = Math.floor(((nowMs % 1000) / 1000) * 4294967296)
	buf.writeUInt32BE(ntpSec >>> 0, 8)
	buf.writeUInt32BE(ntpFrac >>> 0, 12)
	buf.writeUInt32BE(stats.rtpTimestamp >>> 0, 16)
	buf.writeUInt32BE(stats.packetsSent >>> 0, 20)
	buf.writeUInt32BE(stats.octetsSent >>> 0, 24)
	return buf
}
