// //// Neoffice — added file (no upstream equivalent)
// Live captions: cuts the microphone of ONE person into phrases, without
// decoding anything. The sender already writes, in each packet, how loud it is
// (RFC 6464): that is enough to hear a pause, and it costs the SFU no codec, no
// model and no process per microphone.
//
// A phrase lives in memory only, from its first packet to its recognition.

import { Buffer } from 'node:buffer';
import {
	OggOpusWriter,
	OPUS_SAMPLE_RATE,
	OPUS_SILENCE_20MS,
	opusPacketSamples,
	SILENCE_FRAME_SAMPLES,
} from '../seance/oggOpus';
import { parseRtp } from '../seance/rtp';

const SAMPLES_PER_MS = OPUS_SAMPLE_RATE / 1000;

/** Audio kept from before the first loud packet: a word starts softly. */
const PRE_ROLL_MS = 300;
/** Audio kept after the last loud packet: a word ends softly. */
const POST_ROLL_MS = 200;
/** A silence this long ends the phrase: as on the phone (phone_interpreter, sound.py), where a translation is heard too. */
const PAUSE_MS = 500;
/** Past this length, the first short silence ends it: a caption must come out. */
const LONG_PHRASE_MS = 8_000;
const LONG_PHRASE_PAUSE_MS = 200;
/** Somebody who never breathes is cut here. */
const MAX_PHRASE_MS = 15_000;
/** Less voice than this is a cough or a click, not a phrase. */
const MIN_VOICE_MS = 250;
/** Opened in the middle of a sentence: a silence this long is its end. */
const OPENING_PAUSE_MS = 200;
/** Somebody who never breathes is read all the same after this. */
const MAX_OPENING_WAIT_MS = 5_000;
/** A hole longer than this inside a phrase is not filled any further. */
const MAX_FILL_SAMPLES = 1_000 * SAMPLES_PER_MS;

// Loudness, in dBov (0 = loudest, -127 = silence).
const INITIAL_FLOOR = -70;
const HIGHEST_FLOOR = -50;
const FLOOR_RISE_PER_PACKET = 0.02; // 1 dB per second of 20 ms packets
const VOICE_ABOVE_FLOOR = 12;
const LOWEST_THRESHOLD = -58;
// Without the audio-level extension, a packet this big carries speech.
const FALLBACK_VOICE_MIN_BYTES = 30;

interface HeldPacket {
	payload: Buffer;
	samples: number;
	timestamp: number;
	atMs: number;
}

export interface Phrase {
	/** 1-based, per person. */
	index: number;
	/** One self-contained Ogg/Opus file. */
	audio: Buffer;
	/** Wall-clock time (ms) of the first and of the last loud packet. */
	startedMs: number;
	endedMs: number;
}

interface SpeechSegmenterOptions {
	/** Enough voice was heard: a phrase is under way. */
	onStart?: (index: number) => void;
	onPhrase: (phrase: Phrase) => void;
}

export class SpeechSegmenter {
	private readonly options: SpeechSegmenterOptions;
	private floor = INITIAL_FLOOR;
	private packets: HeldPacket[] = [];
	private lastSequence: number | null = null;
	private speaking = false;
	private announced = false;
	private startedMs = 0;
	private lastVoiceMs = 0;
	private voiceMs = 0;
	private count = 0;
	/** Set while the sentence under way at the opening is let go. */
	private opening: { sinceMs: number; lastVoiceMs: number } | null = null;

	constructor(options: SpeechSegmenterOptions) {
		this.options = options;
	}

	/** Number of the phrase under way, null between two phrases. */
	get current(): number | null {
		return this.speaking && this.announced ? this.count + 1 : null;
	}

	/**
	 * Reading starts now, maybe in the middle of a sentence: what is left of it
	 * is let go. Half a word is recognised as another one, and the person had not
	 * agreed yet when they began it.
	 */
	awaitPause(nowMs: number): void {
		this.discard();
		this.opening = { sinceMs: nowMs, lastVoiceMs: nowMs };
	}

	pushRtp(packet: Buffer, nowMs: number, audioLevelExtensionId?: number): void {
		const rtp = parseRtp(packet, audioLevelExtensionId);
		if (!rtp) return;
		const samples = opusPacketSamples(rtp.payload);
		if (samples === 0) return;
		if (this.isLate(rtp.sequence)) return;

		// close by the clock first: this packet may come after a long silence
		this.tick(nowMs);

		// the payload is a view on mediasoup's buffer: keep our own copy
		this.packets.push({
			payload: Buffer.from(rtp.payload),
			samples,
			timestamp: rtp.timestamp,
			atMs: nowMs,
		});

		const voice = this.isVoice(rtp.audioLevel, rtp.voice, rtp.payload.length);
		if (this.opening) {
			if (voice) this.opening.lastVoiceMs = nowMs;
			this.packets = [];
			return;
		}
		if (voice) {
			if (!this.speaking) {
				this.speaking = true;
				this.announced = false;
				this.startedMs = nowMs;
				this.voiceMs = 0;
			}
			this.lastVoiceMs = nowMs;
			this.voiceMs += samples / SAMPLES_PER_MS;
			if (!this.announced && this.voiceMs >= MIN_VOICE_MS) {
				this.announced = true;
				this.options.onStart?.(this.count + 1);
			}
		} else if (!this.speaking) {
			this.trimPreRoll(nowMs);
		}
		this.tick(nowMs);
	}

	/** Ends a phrase by the clock: a muted microphone sends nothing at all. */
	tick(nowMs: number): void {
		if (
			this.opening &&
			(nowMs - this.opening.lastVoiceMs >= OPENING_PAUSE_MS ||
				nowMs - this.opening.sinceMs >= MAX_OPENING_WAIT_MS)
		) {
			this.opening = null;
		}
		if (!this.speaking) return;
		const length = nowMs - this.startedMs;
		const silence = nowMs - this.lastVoiceMs;
		const pause = length >= LONG_PHRASE_MS ? LONG_PHRASE_PAUSE_MS : PAUSE_MS;
		if (silence >= pause || length >= MAX_PHRASE_MS) this.close(nowMs);
	}

	/** The phrase so far, for a draft (null when none is under way). */
	snapshot(): Buffer | null {
		if (this.current === null) return null;
		return this.toOgg(this.packets);
	}

	/** The microphone is closed or paused: what was said still counts. */
	flush(nowMs: number): void {
		if (this.speaking) this.close(nowMs);
		this.packets = [];
		this.lastSequence = null;
	}

	/** Forgets everything: the person no longer agrees to be read. */
	discard(): void {
		this.speaking = false;
		this.announced = false;
		this.packets = [];
		this.lastSequence = null;
	}

	private close(nowMs: number): void {
		const announced = this.announced;
		const until = this.lastVoiceMs + POST_ROLL_MS;
		const kept = this.packets.filter((packet) => packet.atMs <= until);
		this.speaking = false;
		this.announced = false;
		// what follows the last word may already be the breath before the next one
		this.packets = this.packets.filter((packet) => packet.atMs > until);
		this.trimPreRoll(nowMs);
		if (!announced) return;
		this.count++;
		this.options.onPhrase({
			index: this.count,
			audio: this.toOgg(kept),
			startedMs: this.startedMs,
			endedMs: this.lastVoiceMs,
		});
	}

	private trimPreRoll(nowMs: number): void {
		while (
			this.packets.length > 0 &&
			this.packets[0].atMs < nowMs - PRE_ROLL_MS
		) {
			this.packets.shift();
		}
	}

	private isLate(sequence: number): boolean {
		if (this.lastSequence !== null) {
			const step = (sequence - this.lastSequence) & 0xffff;
			if (step === 0 || step > 0x8000) return true;
		}
		this.lastSequence = sequence;
		return false;
	}

	private isVoice(
		level: number | null,
		flag: boolean | null,
		bytes: number,
	): boolean {
		if (level === null) return bytes >= FALLBACK_VOICE_MIN_BYTES;
		const loudness = -level;
		// the floor falls at once to the quietest sound and climbs back slowly, so
		// that a fan or an open-plan office is not taken for somebody speaking
		this.floor =
			loudness < this.floor
				? Math.max(loudness, INITIAL_FLOOR)
				: Math.min(this.floor + FLOOR_RISE_PER_PACKET, HIGHEST_FLOOR);
		if (flag === false) return false;
		return (
			loudness >= Math.max(this.floor + VOICE_ABOVE_FLOOR, LOWEST_THRESHOLD)
		);
	}

	private toOgg(packets: HeldPacket[]): Buffer {
		const writer = new OggOpusWriter({
			serial: Math.floor(Math.random() * 0xffffffff),
			vendor: 'neoffice-captions',
		});
		const pages: Buffer[] = [writer.headerPages()];
		let expected: number | null = null;
		for (const packet of packets) {
			if (expected !== null) {
				// lost packets and DTX: silence, so that the rhythm stays the speaker's
				const gap = (packet.timestamp - expected) | 0;
				const fill = Math.min(Math.max(gap, 0), MAX_FILL_SAMPLES);
				for (
					let done = SILENCE_FRAME_SAMPLES;
					done <= fill;
					done += SILENCE_FRAME_SAMPLES
				) {
					pages.push(
						...writer.addPacket(OPUS_SILENCE_20MS, SILENCE_FRAME_SAMPLES),
					);
				}
			}
			pages.push(...writer.addPacket(packet.payload, packet.samples));
			expected = (packet.timestamp + packet.samples) >>> 0;
		}
		pages.push(writer.end());
		return Buffer.concat(pages);
	}
}
