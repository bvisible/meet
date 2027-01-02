// //// Neoffice — added file (no upstream equivalent)
// A meeting heard in one's own language: who hears whom, in which voice, in which
// order, and what is left when the voice is silent.

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { describe, it } from 'node:test';
import { FakeMedia, ROOM } from '../../seance/__tests__/fixtures';
import {
	AUDIO_LEVEL_EXTENSION_ID,
	rtpPacket,
} from '../../seance/__tests__/helpers';
import type { CaptionEngines, CaptionLanguage } from '../boxClient';
import { type CaptionsContext, CaptionsManager } from '../CaptionsManager';
import { loadCaptionsConfig } from '../config';
import { type SpokenBy, sameWords, sayAloud } from '../speech';
import { put } from './translation';
import { voiceAt } from './voice';

const settle = async () => {
	for (let i = 0; i < 40; i++) await new Promise((r) => setImmediate(r));
};

interface Said {
	text: string;
	voice: SpokenBy;
	language: CaptionLanguage;
}

/** The voice says one piece, then waits to be let go on: what overlaps is seen. */
class Engines implements CaptionEngines {
	words = 'Bonjour à tous';
	said: Said[] = [];
	stopped = 0;
	down = false;
	holding = false;
	seconds = 0;
	private goOn: Array<() => void> = [];

	async transcribe(): Promise<string> {
		return this.words;
	}
	async translate(text: string, language: CaptionLanguage): Promise<string> {
		return language === 'fr' ? `${text}.` : put(language, text);
	}
	async *speak(
		text: string,
		voice: SpokenBy,
		language: CaptionLanguage,
	): AsyncGenerator<Buffer> {
		this.said.push({ text, voice, language });
		if (this.down) throw new Error('voice: closed 1011');
		let whole = false;
		try {
			yield Buffer.from([1, 0]);
			if (this.holding)
				await new Promise<void>((resolve) => this.goOn.push(resolve));
			yield this.seconds
				? Buffer.alloc(this.seconds * 32_000, 1)
				: Buffer.from([2, 0]);
			whole = true;
		} finally {
			if (!whole) this.stopped++;
		}
	}
	release(): void {
		this.goOn.shift()?.();
	}
}

interface Heard {
	from: string;
	phrase: number;
	audio: Buffer;
	last: boolean;
}

class Call {
	now = 5_000_000;
	readonly media = new FakeMedia();
	readonly engines = new Engines();
	readonly manager: CaptionsManager;
	readonly sent: Array<{
		to: string;
		event: string;
		payload: Record<string, unknown>;
	}> = [];
	private sequence = 0;

	constructor(engines?: CaptionEngines) {
		this.manager = new CaptionsManager({
			engines: engines ?? this.engines,
			media: this.media,
			now: () => this.now,
		});
		const keep = (to: string, event: string, payload: unknown) =>
			this.sent.push({
				to,
				event,
				payload: payload as Record<string, unknown>,
			});
		this.manager.setNotifier({ emitToRoom: keep, emitToSocket: keep });
	}
	ctx(who: string): CaptionsContext {
		return {
			socketId: `socket-${who}`,
			participantId: who,
			name: who.toUpperCase(),
			roomId: ROOM,
			e2eeRequired: false,
		};
	}
	hears(who: string, language: CaptionLanguage | 'original', hears = true) {
		return this.manager.toggle(this.ctx(who), true, language, hears);
	}
	/** These people are in the call and let their voice be read. */
	async speakers(...people: string[]): Promise<void> {
		for (const who of people) {
			this.media.addProducer(who);
			this.manager.setVoice(this.ctx(who), true);
			await settle();
		}
	}
	async speak(index: number): Promise<void> {
		const consumer = this.media.consumers()[index];
		assert.ok(consumer, `microphone ${index} is not listened to`);
		for (const [ms, level] of [
			[240, 100],
			[1000, 25],
			[900, 100],
		]) {
			for (let done = 0; done < ms; done += 20) {
				this.now += 20;
				this.sequence++;
				consumer.emit(
					'rtp',
					rtpPacket({
						sequence: this.sequence,
						timestamp: this.sequence * 960,
						payload: Buffer.concat([Buffer.from([0xf8]), Buffer.alloc(50, 7)]),
						level: { value: level, voice: true, id: AUDIO_LEVEL_EXTENSION_ID },
					}),
				);
			}
		}
		await settle();
	}
	ear(who: string): Heard[] {
		return this.sent
			.filter((s) => s.to === `socket-${who}` && s.event === 'stt:speech')
			.map(({ payload }) => ({
				from: payload.participantId as string,
				phrase: payload.phrase as number,
				audio: payload.audio as Buffer,
				last: payload.last as boolean,
			}));
	}
	finals(who: string) {
		return this.sent
			.filter((s) => s.to === `socket-${who}` && s.event === 'stt:segment')
			.map((s) => s.payload.segment as Record<string, unknown>)
			.filter((segment) => segment.isFinal && segment.text);
	}
	states() {
		return this.sent
			.filter((s) => s.event === 'stt:state')
			.map((s) => s.payload.speech);
	}
}

describe('a meeting heard in one’s own language', () => {
	it('says the translation to those who hear, and only writes it for the others', async () => {
		const call = new Call();
		call.hears('ben', 'de');
		call.hears('cleo', 'de', false);
		await call.speakers('ana');
		await call.speak(0);

		assert.deepEqual(
			call.ear('ben').map(({ from, audio, last }) => [from, [...audio], last]),
			[
				['ana', [1, 0], false],
				['ana', [2, 0], false],
				['ana', [], true],
			],
		);
		assert.deepEqual(call.ear('cleo'), []);
		assert.equal(call.finals('cleo').length, 1);
		assert.equal(call.finals('ben')[0].translated, true);
		call.manager.shutdown();
	});

	it('tells the others whether the person who started it hears or only reads', () => {
		const call = new Call();
		assert.equal(call.hears('ben', 'de').startedToHear, true);
		assert.equal(call.hears('cleo', 'de', false).startedToHear, true);
		call.manager.toggle(call.ctx('ben'), false, null);
		call.manager.toggle(call.ctx('cleo'), false, null);
		assert.equal(call.manager.getState(call.ctx('ana')).startedToHear, false);
		assert.equal(call.hears('cleo', 'de', false).startedToHear, false);
		assert.equal(call.hears('ben', 'de').startedToHear, false);
		call.manager.shutdown();
	});

	it('makes one voice per language, however many people hear it', async () => {
		const call = new Call();
		for (const who of ['r1', 'r2', 'r3']) call.hears(who, 'de');
		call.hears('r4', 'it');
		await call.speakers('ana');
		await call.speak(0);
		assert.deepEqual(call.engines.said.map((s) => s.language).sort(), [
			'de',
			'it',
		]);
		assert.equal(call.ear('r3').length, 3);
		call.manager.shutdown();
	});

	it('says nothing over a person who speaks the language of the one who hears', async () => {
		const call = new Call();
		call.hears('ben', 'fr');
		await call.speakers('ana');
		await call.speak(0);
		assert.deepEqual(call.engines.said, []);
		assert.equal(call.finals('ben')[0].translated, false);
		call.manager.shutdown();
	});

	it('never says to somebody their own words', async () => {
		const call = new Call();
		call.hears('ana', 'de');
		await call.speakers('ana');
		await call.speak(0);
		assert.deepEqual(call.engines.said, []);
		call.manager.shutdown();
	});

	it('speaks for each person in the voice they chose, a woman’s until they did', async () => {
		const call = new Call();
		call.hears('cleo', 'de');
		await call.speakers('ana', 'ben');
		assert.equal(
			call.manager.setVoice(call.ctx('ben'), true, null, 'man').spokenBy,
			'man',
		);
		await call.speak(0);
		await call.speak(1);
		assert.deepEqual(
			call.engines.said.map((s) => s.voice),
			['woman', 'man'],
		);
		call.manager.shutdown();
	});

	it('says one phrase after the other when two people speak at once, and the text does not wait', async () => {
		const call = new Call();
		call.engines.holding = true;
		call.hears('cleo', 'de');
		await call.speakers('ana', 'ben');
		await call.speak(0);
		await call.speak(1);
		assert.equal(call.engines.said.length, 1, 'ben waits for ana to end');
		assert.equal(call.finals('cleo').length, 2);

		call.engines.release();
		await settle();
		call.engines.release();
		await settle();
		const order = call.ear('cleo').map((h) => h.from);
		assert.deepEqual(order, ['ana', 'ana', 'ana', 'ben', 'ben', 'ben']);
		call.manager.shutdown();
	});

	it('waits for the end of what is being heard, not only of what is being made', async () => {
		const call = new Call();
		call.engines.seconds = 0.6;
		call.hears('cleo', 'de');
		await call.speakers('ana', 'ben');
		await call.speak(0);
		await call.speak(1);
		assert.equal(call.engines.said.length, 1);
		await new Promise((r) => setTimeout(r, 150));
		assert.equal(call.engines.said.length, 1, 'ana is still being heard');
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(call.engines.said.length, 2);
		call.manager.shutdown();
	});

	it('stops in the middle when the person takes their yes back, and ends the phrase for the ear', async () => {
		const call = new Call();
		call.engines.holding = true;
		call.hears('ben', 'de');
		await call.speakers('ana');
		await call.speak(0);
		call.manager.setVoice(call.ctx('ana'), false);
		call.engines.release();
		await settle();
		assert.equal(call.engines.stopped, 1);
		assert.deepEqual(
			call.ear('ben').map((h) => [[...h.audio], h.last]),
			[
				[[1, 0], false],
				[[], true],
			],
		);
		call.manager.shutdown();
	});

	it('gives nobody the end of a phrase they did not hear begin', async () => {
		const call = new Call();
		call.engines.holding = true;
		call.hears('ben', 'de');
		await call.speakers('ana');
		await call.speak(0);
		call.hears('cleo', 'de');
		call.engines.release();
		await settle();
		assert.deepEqual(call.ear('cleo'), []);
		call.manager.shutdown();
	});

	it('goes on writing when the voice is silent, says so after three phrases, and when it is back', async () => {
		const call = new Call();
		call.engines.down = true;
		call.hears('ben', 'de');
		await call.speakers('ana');
		for (let i = 0; i < 3; i++) await call.speak(0);
		assert.equal(call.finals('ben').length, 3);
		assert.equal(call.states().at(-1), 'silent');
		assert.equal(call.manager.getState(call.ctx('ben')).working, true);

		call.engines.down = false;
		await call.speak(0);
		assert.equal(call.states().at(-1), 'on');
		call.manager.shutdown();
	});

	it('offers nothing to hear without a voice, nor to who reads as it is spoken', () => {
		const mute: CaptionEngines = {
			transcribe: async () => '',
			translate: async () => '',
		};
		const without = new Call(mute);
		const view = without.hears('ben', 'de');
		assert.deepEqual([view.speech, view.hears], ['none', false]);
		without.manager.shutdown();

		const call = new Call();
		assert.equal(call.hears('ben', 'original').hears, false);
		assert.equal(call.hears('ben', 'de').hears, true);
		assert.equal(call.hears('ben', 'de', false).hears, false);
		call.manager.shutdown();
	});
});

describe('the words of a phrase and of its translation', () => {
	it('knows a phrase that was only repeated', () => {
		assert.ok(
			sameWords('Bonjour à tous, on commence', 'Bonjour à tous, on commence ?'),
		);
		assert.ok(sameWords('Ça fait 120 francs', 'ça fait 120 francs.'));
		assert.ok(!sameWords('Bonjour à tous', 'Guten Tag zusammen'));
		assert.ok(!sameWords('Das macht 120 Franken', 'Ça fait 120 francs'));
	});

	it('knows it when a few words came back reworded', () => {
		for (const [said, written] of [
			[
				'Eh sì, buongiorno. Quanto posso ritirare? Grazie.',
				'Buongiorno. Quanto posso ritirare? Grazie.',
			],
			[
				'Hallo, ich möchte am Geldausgabeautomaten Geld abheben.',
				'Hallo, ich möchte am Geldautomaten Geld abheben.',
			],
			[
				"Mon paiement par carte a été rejeté, qu'est-ce que je peux faire ?",
				'Mon paiement par carte a été refusé, que puis-je faire ?',
			],
		])
			assert.ok(sameWords(said, written), said);
	});

	it('takes names and numbers for no proof of a language', () => {
		for (const [said, translated] of [
			['Je laisse la parole à Giulia.', 'La parola a Giulia.'],
			[
				"Luca Ferrari s'occupe du dossier.",
				'Luca Ferrari si occupa del dossier.',
			],
			['Marc, 4 francs 50.', 'Marc, 4 Franken 50.'],
			['12, 14 ou 16 palettes ?', '12, 14 oder 16 Paletten?'],
		])
			assert.ok(!sameWords(said, translated), said);
	});
});

const all = async (pieces: AsyncIterable<Buffer>) => {
	const got: number[] = [];
	for await (const piece of pieces) got.push(...piece);
	return got;
};

describe('the voice, over its socket', () => {
	it('asks once and gives the sound as it comes', async () => {
		let asked: unknown;
		const voice = await voiceAt((socket, question) => {
			asked = question;
			socket.send(Buffer.from([1, 2]));
			setTimeout(() => {
				socket.send(Buffer.from([3, 4]));
				socket.close(1000);
			}, 20);
		});
		assert.deepEqual(
			await all(sayAloud(voice.url, 'Guten Tag', 'man', 'de')),
			[1, 2, 3, 4],
		);
		assert.deepEqual(asked, {
			text: 'Guten Tag',
			voice: 'man',
			language: 'de',
		});
		voice.close();
	});

	it('fails when the box is silent, refuses, says nothing, or is not there', async () => {
		const refuses = await voiceAt((socket) => socket.close(1011));
		await assert.rejects(all(sayAloud(refuses.url, 'a', 'man', 'de')), /1011/);
		const nothing = await voiceAt((socket) => socket.close(1000));
		await assert.rejects(
			all(sayAloud(nothing.url, 'a', 'man', 'de')),
			/nothing said/,
		);
		const silent = await voiceAt(() => undefined);
		await assert.rejects(
			all(sayAloud(silent.url, 'a', 'man', 'de', 50)),
			/silent/,
		);
		for (const voice of [refuses, nothing, silent]) voice.close();
		await assert.rejects(
			all(sayAloud('ws://127.0.0.1:9/say', 'a', 'man', 'de')),
			/voice: closed/,
		);
	});

	it('hangs up when the listener leaves in the middle', async () => {
		let left: () => void;
		const gone = new Promise<void>((resolve) => {
			left = resolve;
		});
		const voice = await voiceAt((socket) => {
			socket.on('close', () => left());
			socket.send(Buffer.from([1, 2]));
		});
		for await (const _ of sayAloud(voice.url, 'a', 'man', 'de')) break;
		await gone;
		voice.close();
	});

	it('is an address of ours, or there is no voice', () => {
		const env = {
			CAPTIONS_STT_URL: 'http://127.0.0.1:1',
			CAPTIONS_LLM_URL: 'http://127.0.0.1:2',
		};
		assert.equal(loadCaptionsConfig(env)?.speakUrl, null);
		assert.equal(
			loadCaptionsConfig({ ...env, CAPTIONS_SPEAK_URL: 'x' })?.speakUrl,
			null,
		);
		assert.equal(
			loadCaptionsConfig({
				...env,
				CAPTIONS_SPEAK_URL: ' ws://127.0.0.1:8794/say ',
			})?.speakUrl,
			'ws://127.0.0.1:8794/say',
		);
	});
});
