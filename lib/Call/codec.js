/**
 * Audio codec adapters for call media.
 *
 * WhatsApp 1:1 audio is carried in RTP payload type 120 whether it is Meta's MLow codec
 * (the default) or RFC Opus, and signaling decides which one (`selectAudioCodec`). MLow
 * is a proprietary CELP-family codec that is not implemented here, so:
 *
 *  - `loadOpusCodec()` returns a real codec when the optional `opusscript` or
 *    `@discordjs/opus` package is installed;
 *  - `createPcmCodec()` is a passthrough codec for tests and for transports that carry
 *    raw PCM;
 *  - an MLow call needs a codec object supplied by the caller — `assertCodecSupports`
 *    turns a missing one into an actionable error instead of silence.
 *
 * A codec is `{ name, encode(samples: Int16Array): Buffer, decode(payload: Buffer): Int16Array }`.
 */
import { SAMPLE_RATE } from './media.js'

const FRAME_SAMPLES = 960

/**
 * Loads an Opus codec from whichever optional dependency is installed.
 * @param {{sampleRate?: number, channels?: number, bitrate?: number}} [options]
 */
export const loadOpusCodec = async ({ sampleRate = SAMPLE_RATE, channels = 1, bitrate = 24000 } = {}) => {
	let OpusScript
	try {
		OpusScript = (await import('opusscript')).default
	} catch {
		OpusScript = undefined
	}
	if (OpusScript) {
		const encoder = new OpusScript(sampleRate, channels, OpusScript.Application.AUDIO)
		const decoder = new OpusScript(sampleRate, channels, OpusScript.Application.AUDIO)
		encoder.setBitrate?.(bitrate)
		return {
			name: 'opus',
			encode: samples => encoder.encode(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength), FRAME_SAMPLES),
			decode: payload => new Int16Array(decoder.decode(payload, FRAME_SAMPLES).buffer.slice(0))
		}
	}

	let discordOpus
	try {
		discordOpus = await import('@discordjs/opus')
	} catch {
		discordOpus = undefined
	}
	if (discordOpus) {
		const encoder = new discordOpus.OpusEncoder(sampleRate, channels)
		const decoder = new discordOpus.OpusDecoder(sampleRate, channels)
		encoder.applyEncoderCTL?.(4002, bitrate) // OPUS_SET_BITRATE
		return {
			name: 'opus',
			encode: samples => encoder.encode(Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength)),
			decode: payload => {
				const pcm = decoder.decode(payload, FRAME_SAMPLES)
				return new Int16Array(pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength))
			}
		}
	}

	throw new Error(
		'baileys calls: no Opus codec available — install the optional "opusscript" or "@discordjs/opus" package'
	)
}

/** Passthrough codec: the payload is the PCM frame itself. */
export const createPcmCodec = () => ({
	name: 'pcm',
	encode: samples => Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength),
	decode: payload => new Int16Array(payload.buffer.slice(payload.byteOffset, payload.byteOffset + payload.byteLength))
})

/**
 * Guard used before starting a media session: MLow has no built-in implementation, so a
 * missing codec must fail loudly rather than send silence the peer cannot decode.
 */
export const assertCodecSupports = (codec, audioCodec) => {
	if (!codec) {
		throw new Error(
			`baileys calls: this call negotiated ${audioCodec} audio and no codec was supplied — pass { codec } with encode/decode`
		)
	}
	return codec
}
