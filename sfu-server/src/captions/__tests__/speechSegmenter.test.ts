// //// Neoffice — added file (no upstream equivalent)
// Where a phrase starts and ends, from the packets alone.

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { describe, it } from 'node:test';
import {
	AUDIO_LEVEL_EXTENSION_ID,
	rtpPacket,
} from '../../seance/__tests__/helpers';
import { readOggPages } from '../../seance/oggOpus';
import { type Phrase, SpeechSegmenter } from '../speechSegmenter';

// one 20 ms Opus packet (CELT, one frame), whose bytes tell which one it is
const payload = (mark: number, size = 60) =>
	Buffer.concat([Buffer.from([0xf8]), Buffer.alloc(size - 1, mark)]);

class Microphone {
	now = 1_000_000;
	readonly phrases: Phrase[] = [];
	readonly starts: number[] = [];
	readonly breaths: Phrase[] = [];
	readonly segmenter = new SpeechSegmenter({
		onStart: (index) => this.starts.push(index),
		onBreath: (phrase) => this.breaths.push(phrase),
		onPhrase: (phrase) => this.phrases.push(phrase),
	});
	private sequence = 65_500; // wraps during the tests
	private timestamp = 0xffff0000;
	private mark = 1;

	/** Sends `ms` of sound at `level` (-dBov); null = no level extension. */
	sound(ms: number, level: number | null = 25, size = 60): this {
		for (let done = 0; done < ms; done += 20) {
			this.now += 20;
			this.segmenter.pushRtp(
				rtpPacket({
					sequence: this.sequence++,
					timestamp: this.timestamp,
					payload: payload(this.mark++ % 250, size),
					...(level === null ? {} : { level: { value: level, voice: true } }),
				}),
				this.now,
				AUDIO_LEVEL_EXTENSION_ID,
			);
			this.timestamp = (this.timestamp + 960) >>> 0;
		}
		return this;
	}

	quiet(ms: number): this {
		return this.sound(ms, 90);
	}

	/** Nothing is sent: a muted microphone, or DTX between two packets. */
	nothing(ms: number): this {
		for (let done = 0; done < ms; done += 100) {
			this.now += 100;
			this.segmenter.tick(this.now);
		}
		this.timestamp = (this.timestamp + ms * 48) >>> 0;
		return this;
	}
}

const packetsOf = (phrase: Phrase) =>
	readOggPages(phrase.audio)
		.flatMap((page) => page.packets)
		.slice(2);
const msOf = (phrase: Phrase) => packetsOf(phrase).length * 20;

describe('cutting speech into phrases', () => {
	it('makes one phrase of what is said between two pauses', () => {
		const mic = new Microphone();
		mic.quiet(2000).sound(1500).quiet(1000).sound(900).quiet(1000);
		assert.equal(mic.phrases.length, 2);
		assert.deepEqual(mic.starts, [1, 2]);
		assert.equal(mic.phrases[0].endedMs - mic.phrases[0].startedMs, 1480);
		assert.equal(mic.phrases[1].endedMs - mic.phrases[1].startedMs, 880);
	});

	it('keeps the soft start and the soft end, not the silence around them', () => {
		const mic = new Microphone();
		mic.quiet(3000).sound(1000).quiet(2000);
		// 300 ms before, 1 s of voice, 200 ms after
		assert.ok(Math.abs(msOf(mic.phrases[0]) - 1500) <= 40);
		assert.ok(readOggPages(mic.phrases[0].audio).every((p) => p.checksumOk));
	});

	it('does not cut at a hesitation', () => {
		const mic = new Microphone();
		mic.sound(1000).quiet(700).sound(1000).quiet(900);
		assert.equal(mic.phrases.length, 1);
	});

	it('ends the phrase after 0.75 s: whoever hears the translation is waiting', () => {
		const mic = new Microphone();
		mic.sound(1000).quiet(800).sound(1000).quiet(900);
		assert.equal(mic.phrases.length, 2);
	});

	it('asks for a shorter and shorter breath after 8 s, and never waits past 20 s', () => {
		const phrasesAfter = (voiceMs: number, breathMs: number) =>
			new Microphone().sound(voiceMs).quiet(breathMs).sound(1000).quiet(900)
				.phrases.length;
		assert.equal(phrasesAfter(7000, 600), 1, 'not long yet');
		assert.equal(phrasesAfter(8200, 300), 1, 'a hesitation is no end yet');
		assert.equal(phrasesAfter(8200, 520), 2);
		assert.equal(phrasesAfter(9000, 300), 2, 'a caption must come out');

		const breathless = new Microphone();
		breathless.sound(50_000).quiet(900);
		assert.equal(breathless.phrases.length, 3);
		assert.ok(breathless.phrases.every((p) => msOf(p) <= 20_400));
		// no sound is lost at a forced cut
		const total = breathless.phrases.reduce((sum, p) => sum + msOf(p), 0);
		assert.ok(total >= 50_000, `only ${total} ms kept`);
	});

	it('gives the phrase at the beginning of the silence, and the very same at its end', () => {
		const mic = new Microphone();
		mic.sound(1000).quiet(240);
		assert.equal(mic.breaths.length, 0);
		mic.quiet(200);
		assert.equal(mic.breaths.length, 1);
		assert.equal(mic.phrases.length, 0);
		mic.quiet(500);
		assert.equal(mic.breaths.length, 1, 'once for a silence');
		assert.equal(mic.phrases[0], mic.breaths[0]);
		assert.ok(Math.abs(msOf(mic.phrases[0]) - 1200) <= 40);

		// the clock alone ends a silence during which nothing is sent
		const muted = new Microphone();
		muted.sound(1000).nothing(900);
		assert.equal(muted.breaths.length, 1);
		assert.equal(muted.phrases[0], muted.breaths[0]);
	});

	it('gives another one when the person goes on', () => {
		const mic = new Microphone();
		mic.sound(1000).quiet(500).sound(600).quiet(900);
		assert.equal(mic.breaths.length, 2);
		assert.equal(mic.phrases.length, 1);
		assert.equal(mic.phrases[0], mic.breaths[1]);
		assert.ok(msOf(mic.phrases[0]) >= 2100, 'the beginning is lost');

		// a cough, or somebody who takes their yes back
		const cough = new Microphone();
		cough.sound(160).quiet(900);
		const gone = new Microphone();
		gone.sound(1000).quiet(100);
		gone.segmenter.discard();
		gone.quiet(900);
		assert.deepEqual([cough.breaths.length, gone.breaths.length], [0, 0]);
	});

	it('ignores a cough, and says nothing about it', () => {
		const mic = new Microphone();
		mic.quiet(500).sound(160).quiet(1500);
		assert.deepEqual([mic.phrases.length, mic.starts.length], [0, 0]);
	});

	it('closes the phrase when the microphone is muted and sends nothing', () => {
		const mic = new Microphone();
		mic.sound(1000).nothing(900);
		assert.equal(mic.phrases.length, 1);
	});

	it('fills lost packets with silence, up to a second', () => {
		const mic = new Microphone();
		mic.sound(600).nothing(300).sound(600).quiet(900);
		assert.equal(mic.phrases.length, 1);
		assert.ok(Math.abs(msOf(mic.phrases[0]) - (1500 + 200)) <= 40);
	});

	it('is not fooled by a steady background noise for long', () => {
		const mic = new Microphone();
		mic.sound(60_000, 52); // a fan, 52 dB under full scale
		const before = mic.phrases.length;
		mic.sound(30_000, 52);
		assert.equal(mic.phrases.length, before, 'the fan is still transcribed');
		mic.sound(1500, 25).sound(1500, 52);
		assert.equal(mic.phrases.length, before + 1, 'speech over the fan is lost');
	});

	it('works from the size of the packets when the sender gives no level', () => {
		const mic = new Microphone();
		mic.sound(1000, null).sound(1000, null, 6);
		assert.equal(mic.phrases.length, 1);
	});

	it('drops duplicated and late packets', () => {
		const mic = new Microphone();
		mic.sound(1000);
		const old = rtpPacket({
			sequence: 65_510,
			timestamp: 0,
			payload: payload(1),
			level: { value: 20, voice: true },
		});
		mic.segmenter.pushRtp(old, mic.now, AUDIO_LEVEL_EXTENSION_ID);
		mic.quiet(900);
		assert.ok(Math.abs(msOf(mic.phrases[0]) - 1200) <= 40);
	});

	it('starts at the next pause when it opens in the middle of a sentence', () => {
		const cut = new Microphone();
		cut.segmenter.awaitPause(cut.now);
		cut.sound(1200).quiet(700).sound(1000).quiet(900);
		assert.equal(cut.phrases.length, 1);
		// 1 s of voice and its edges: nothing of the sentence under way
		assert.ok(msOf(cut.phrases[0]) <= 1540, `${msOf(cut.phrases[0])} ms`);

		// somebody who stays silent, then speaks, loses nothing
		const muted = new Microphone();
		muted.segmenter.awaitPause(muted.now);
		muted.nothing(3000).sound(1000).quiet(900);
		assert.equal(muted.phrases.length, 1);
		assert.ok(msOf(muted.phrases[0]) >= 1000);

		// somebody who never breathes is read all the same
		const breathless = new Microphone();
		breathless.segmenter.awaitPause(breathless.now);
		breathless.sound(9000).quiet(900);
		assert.equal(breathless.phrases.length, 1);
		assert.ok(msOf(breathless.phrases[0]) >= 3800);
	});

	it('gives the phrase so far for a draft, and forgets it when told to', () => {
		const mic = new Microphone();
		assert.equal(mic.segmenter.snapshot(), null);
		mic.sound(1000);
		assert.equal(mic.segmenter.current, 1);
		assert.ok(mic.segmenter.snapshot());
		mic.segmenter.discard();
		assert.equal(mic.segmenter.snapshot(), null);
		mic.quiet(1500);
		assert.equal(mic.phrases.length, 0);
	});
});
