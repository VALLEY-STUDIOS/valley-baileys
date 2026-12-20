/**
 * SSRC / participant-id derivation for WhatsApp calls (ported from meowcaller).
 *
 * Every stream on a call gets a deterministic SSRC derived from the call id, the
 * participant LID and a "slot word", so both peers compute the same value without
 * any negotiation.
 */
import { hkdfSha256 } from './crypto.js'

/** Relay stream slot words in the order the 9-stream allocate plan expects them. */
export const WASM_RELAY_STREAM_SLOT_WORDS = [0, 1, 4, 2, 3, 5, 7, 8, 6]

export const VIDEO_SLOT_WORD = 2
export const APP_DATA_SLOT_WORD = 6
export const HBH_FEC_TX_SLOT_WORD = 7
export const HBH_FEC_RX_SLOT_WORD = 8

/**
 * Device-qualified participant id used as the E2E-SRTP / SFrame HKDF info: strips the
 * resource and gives a bare `@lid` an implicit `:0` device suffix.
 * @param {string} jid
 * @returns {string}
 */
export const formatParticipantId = jid => {
	const bare = String(jid ?? '').split('/')[0].trim()
	const at = bare.lastIndexOf('@')
	if (at <= 0) {
		return bare
	}
	const user = bare.slice(0, at)
	const domain = bare.slice(at + 1)
	if (domain === 'lid' && !user.includes(':')) {
		return `${user}:0@${domain}`
	}
	return bare
}

/**
 * HKDF(salt=slotWord LE32, ikm=callId, info=lid, 4) read back as a LE u32.
 * @param {string} callId
 * @param {string} lid
 * @param {number} slotWord
 * @returns {number}
 */
export const deriveParticipantSsrc = (callId, lid, slotWord) => {
	const salt = Buffer.alloc(4)
	salt.writeUInt32LE(slotWord >>> 0, 0)
	const okm = hkdfSha256(salt, Buffer.from(callId, 'utf8'), formatParticipantId(lid), 4)
	return okm.readUInt32LE(0)
}

/** All nine relay-stream SSRCs, in slot order. */
export const deriveRelayStreamSsrcs = (callId, lid) => WASM_RELAY_STREAM_SLOT_WORDS.map(slot => deriveParticipantSsrc(callId, lid, slot))

/**
 * Participant-id variants a receiver should try as HKDF info, deduplicated in order:
 * bare jid, device-qualified jid, and `user:0@lid` / `user@lid` for device-scoped LIDs.
 */
export const participantIdVariants = jid => {
	const out = []
	const push = value => {
		const trimmed = String(value ?? '').trim()
		if (trimmed && !out.includes(trimmed)) {
			out.push(trimmed)
		}
	}
	const bare = String(jid ?? '').split('/')[0].trim()
	push(bare)
	push(formatParticipantId(jid))
	const at = bare.lastIndexOf('@')
	if (at > 0) {
		const user = bare.slice(0, at)
		const domain = bare.slice(at + 1)
		if (domain === 'lid' && user.includes(':')) {
			const base = user.split(':')[0]
			push(`${base}:0@${domain}`)
			push(`${base}@${domain}`)
		}
	}
	return out
}
