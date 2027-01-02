// //// Neoffice — added file (no upstream equivalent)
// Who reads, in which language, and whose voice may be read.

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { describe, it } from 'node:test';
import { FakeMedia, ROOM } from '../../seance/__tests__/fixtures';
import {
	AUDIO_LEVEL_EXTENSION_ID,
	rtpPacket,
} from '../../seance/__tests__/helpers';
import type { CaptionEngines, CaptionLanguage, Exchange } from '../boxClient';
import {
	type CaptionsContext,
	CaptionsManager,
	type CaptionsView,
	type ReadingLanguage,
} from '../CaptionsManager';
import { put } from './translation';

interface Sent {
	to: string;
	event: string;
	payload: Record<string, unknown>;
}

class FakeEngines implements CaptionEngines {
	heard = 0;
	translations: Array<[string, CaptionLanguage]> = [];
	/** What each of them was shown of the half before, null when nothing. */
	shown: Array<Exchange | null> = [];
	say = 'Bonjour à tous';
	sttDown = false;
	llmDown = false;
	/** Said in the reader's own language already: it comes back as it is. */
	repeats = false;
	/** The languages the phrase comes back from as it was said. */
	givesBack: CaptionLanguage[] = [];
	/** Told the language it was said in, the model translates it. */
	heeds = true;
	/** What each question said of the language the phrase was spoken in. */
	told: Array<CaptionLanguage | null> = [];
	/** The model fails on the question that comes after this many. */
	downAfter = -1;
	hold: Promise<void> | null = null;
	atOnce = 0;
	mostAtOnce = 0;

	async transcribe(): Promise<string> {
		this.heard++;
		this.atOnce++;
		this.mostAtOnce = Math.max(this.mostAtOnce, this.atOnce);
		try {
			if (this.hold) await this.hold;
			if (this.sttDown) throw new Error('speech to text: 502');
			return this.say;
		} finally {
			this.atOnce--;
		}
	}
	async translate(
		text: string,
		language: CaptionLanguage,
		before?: Exchange,
		spoken?: CaptionLanguage,
	): Promise<string> {
		this.translations.push([text, language]);
		this.shown.push(before ?? null);
		this.told.push(spoken ?? null);
		if (this.llmDown || this.downAfter === this.translations.length - 1)
			throw new Error('translation: 502');
		if (this.repeats) return text;
		if (this.givesBack.includes(language) && !(spoken && this.heeds))
			return text;
		return put(language, text);
	}
}

const settle = async () => {
	for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
};

class Call {
	now = 5_000_000;
	readonly media = new FakeMedia();
	readonly engines = new FakeEngines();
	readonly sent: Sent[] = [];
	readonly manager: CaptionsManager;
	private sequence = new Map<string, number>();

	constructor(engines: CaptionEngines | null | undefined = undefined) {
		this.manager = new CaptionsManager({
			engines: engines === undefined ? this.engines : engines,
			media: this.media,
			now: () => this.now,
		});
		this.manager.setNotifier({
			emitToRoom: (to, event, payload) =>
				this.sent.push({ to, event, payload: payload as Sent['payload'] }),
			emitToSocket: (to, event, payload) =>
				this.sent.push({ to, event, payload: payload as Sent['payload'] }),
		});
	}

	ctx(who: string, extra: Partial<CaptionsContext> = {}): CaptionsContext {
		return {
			socketId: `socket-${who}`,
			participantId: who,
			name: who.toUpperCase(),
			roomId: ROOM,
			e2eeRequired: false,
			...extra,
		};
	}

	read(who: string, language: ReadingLanguage | null): CaptionsView {
		return this.manager.toggle(this.ctx(who), true, language);
	}
	stopReading(who: string): CaptionsView {
		return this.manager.toggle(this.ctx(who), false, null);
	}
	voice(who: string, allowed: boolean): CaptionsView {
		return this.manager.setVoice(this.ctx(who), allowed);
	}

	/** The person speaks for a second into the microphone number `index`. */
	async speak(index: number, ms = 1000): Promise<void> {
		const consumer = this.media.consumers()[index];
		assert.ok(consumer, `microphone ${index} is not listened to`);
		this.sound(index, 240, 100);
		this.sound(index, ms, 25);
		this.sound(index, 900, 100);
		await settle();
	}

	sound(index: number, ms: number, level: number): void {
		const consumer = this.media.consumers()[index];
		const key = consumer.producerId;
		for (let done = 0; done < ms; done += 20) {
			this.now += 20;
			const sequence = (this.sequence.get(key) ?? 0) + 1;
			this.sequence.set(key, sequence);
			consumer.emit(
				'rtp',
				rtpPacket({
					sequence,
					timestamp: sequence * 960,
					payload: Buffer.concat([Buffer.from([0xf8]), Buffer.alloc(50, 7)]),
					level: { value: level, voice: true, id: AUDIO_LEVEL_EXTENSION_ID },
				}),
			);
		}
	}

	/** The finished captions one person received. */
	screen(who: string): string[] {
		return this.sent
			.filter((s) => s.to === `socket-${who}` && s.event === 'stt:segment')
			.map((s) => s.payload.segment as { text: string; isFinal: boolean })
			.filter((segment) => segment.isFinal && segment.text)
			.map((segment) => segment.text);
	}
	/** What one person has of `who` on the screen that is not finished. */
	underWay(who: string, speaker: string): string {
		let text = '';
		for (const { to, event, payload } of this.sent) {
			if (to !== `socket-${who}` || event !== 'stt:segment') continue;
			const segment = payload.segment as {
				participantId: string;
				text: string;
				isFinal: boolean;
			};
			if (segment.participantId === speaker)
				text = segment.isFinal ? '' : segment.text;
		}
		return text;
	}
	states(): Array<Record<string, unknown>> {
		return this.sent
			.filter((s) => s.event === 'stt:state')
			.map((s) => s.payload);
	}
}

const refusal = (code: string) => (error: unknown) =>
	(error as { code?: string }).code === code;

describe('live captions: who reads and who is read', () => {
	it('gives each person the phrase in their own language', async () => {
		const call = new Call();
		for (const who of ['ana', 'ben', 'cleo', 'dan'])
			call.media.addProducer(who);
		call.read('ben', 'de');
		call.read('cleo', 'it');
		call.read('dan', 'original');
		call.voice('ana', true);
		await settle();
		await call.speak(0);

		assert.deepEqual(call.screen('ben'), [put('de', 'Bonjour à tous')]);
		assert.deepEqual(call.screen('cleo'), [put('it', 'Bonjour à tous')]);
		assert.deepEqual(call.screen('dan'), ['Bonjour à tous']);
		assert.deepEqual(call.screen('ana'), [], 'ana did not ask for captions');
		call.manager.shutdown();
	});

	it('translates once per language, however many people read it', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		for (const who of ['r1', 'r2', 'r3', 'r4']) call.read(who, 'de');
		call.voice('ana', true);
		await settle();
		await call.speak(0);
		assert.equal(call.engines.translations.length, 1);
		assert.deepEqual(call.screen('r4'), [put('de', 'Bonjour à tous')]);
		call.manager.shutdown();
	});

	it('writes the first name of somebody present as they write it', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.manager.toggle(call.ctx('ana', { name: 'Ana Roy' }), true, 'fr');
		call.manager.toggle(
			call.ctx('ben', { name: 'Stefan Brunner' }),
			true,
			'de',
		);
		call.manager.toggle(call.ctx('dan', { name: 'Dan' }), true, 'original');
		call.voice('ana', true);
		await settle();
		call.engines.say = 'Bonjour Stéphane';
		await call.speak(0);
		assert.deepEqual(call.screen('ben'), [put('de', 'Bonjour Stefan')]);
		assert.deepEqual(call.screen('dan'), ['Bonjour Stefan']);
		call.manager.shutdown();
	});

	it('never listens to somebody who did not say yes', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.media.addProducer('ben');
		call.read('ben', 'de');
		await settle();
		assert.equal(call.media.consumers().length, 0, 'nobody answered yet');

		call.voice('ana', false);
		await settle();
		assert.equal(call.media.consumers().length, 0, 'ana said no');

		// turning captions on is not a yes for one's own voice either
		assert.equal(call.manager.getState(call.ctx('ben')).voice, 'unanswered');
		call.manager.shutdown();
	});

	it('leaves no « … » behind somebody who withdraws or leaves while they speak', async () => {
		for (const goes of [
			(call: Call) => void call.voice('ana', false),
			(call: Call) => call.media.removePeer('ana'),
			(call: Call) => call.manager.forgetSocket('socket-ana'),
		]) {
			const call = new Call();
			call.media.addProducer('ana');
			call.read('ben', 'de');
			call.voice('ana', true);
			await settle();
			call.sound(0, 240, 100);
			call.sound(0, 900, 25);
			assert.equal(call.underWay('ben', 'ana'), '...');
			goes(call);
			assert.equal(call.underWay('ben', 'ana'), '');
			call.manager.shutdown();
		}
	});

	it('leaves no « … » when the withdrawal comes while the phrase is translated', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();
		let release: () => void = () => undefined;
		call.engines.hold = new Promise((resolve) => {
			release = resolve;
		});
		await call.speak(0);
		assert.equal(call.underWay('ben', 'ana'), '...');
		call.voice('ana', false);
		release();
		await settle();
		assert.equal(call.underWay('ben', 'ana'), '');
		call.manager.shutdown();
	});

	it('asks again when captions come back later: a yes lasts as long as they do', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.media.addProducer('dan');
		const first = call.read('ben', 'de').session;
		call.voice('ana', true);
		call.voice('dan', false);
		await settle();
		call.stopReading('ben');
		call.now += 16_000;

		const again = call.read('ben', 'de');
		await settle();
		assert.notEqual(again.session, first);
		assert.deepEqual(again.voices, []);
		assert.equal(call.manager.getState(call.ctx('ana')).voice, 'unanswered');
		assert.equal(
			call.manager.getState(call.ctx('dan')).voice,
			'refused',
			'a no holds for the whole call',
		);
		const open = call.media.room().transports.filter((t) => !t.closed);
		assert.equal(open.length, 0, 'ana is listened to without being asked');

		// her page cannot give the old yes again either
		assert.throws(
			() => call.manager.setVoice(call.ctx('ana'), true, first),
			refusal('session_over'),
		);
		call.manager.setVoice(call.ctx('ana'), true, again.session);
		assert.equal(call.manager.getState(call.ctx('ana')).voice, 'allowed');
		call.manager.shutdown();
	});

	it('forgets the yes of a page that is gone, not the one its next connection gave', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		const { session } = call.read('ben', 'de');
		call.voice('ana', true);
		// the line drops: the page comes back before the old connection is closed
		const back = call.ctx('ana', { socketId: 'socket-ana-2' });
		call.manager.setVoice(back, true, session);
		call.manager.forgetSocket('socket-ana');
		assert.equal(call.manager.getState(back).voice, 'allowed');
		// the page is reloaded
		call.manager.forgetSocket('socket-ana-2');
		assert.equal(call.manager.getState(back).voice, 'unanswered');
		assert.deepEqual(call.states().at(-1)?.voices, []);
		call.manager.shutdown();
	});

	it('reads nothing of the sentence during which the person said yes', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();
		call.sound(0, 900, 25); // the end of what ana was saying
		call.sound(0, 700, 100);
		await settle();
		assert.equal(call.engines.heard, 0);
		await call.speak(0);
		assert.deepEqual(call.screen('ben'), [put('de', 'Bonjour à tous')]);
		call.manager.shutdown();
	});

	it('stops at once when the person takes the yes back, and shows nothing more', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();

		let release: () => void = () => undefined;
		call.engines.hold = new Promise((resolve) => {
			release = resolve;
		});
		await call.speak(0); // on its way to the engine
		assert.equal(call.engines.heard, 1);
		call.voice('ana', false);
		release();
		await settle();
		assert.deepEqual(call.screen('ben'), []);
		assert.equal(call.engines.translations.length, 0);
		assert.deepEqual(call.states().at(-1)?.voices, []);
		call.manager.shutdown();
	});

	it('listens to nobody once the last reader is gone, and starts again on demand', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();
		const transports = call.media.room().transports;
		call.manager.forgetSocket('socket-ben');
		assert.ok(transports.every((t) => t.closed));
		assert.equal(call.states().at(-1)?.active, false);

		call.read('ben', 'en');
		await settle();
		await call.speak(1);
		assert.deepEqual(call.screen('ben'), [put('en', 'Bonjour à tous')]);
		call.manager.shutdown();
	});

	it('does not translate for the speaker their own words', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ana', 'de');
		call.voice('ana', true);
		await settle();
		await call.speak(0);
		assert.deepEqual(call.screen('ana'), ['Bonjour à tous']);
		assert.equal(call.engines.translations.length, 0);
		call.manager.shutdown();
	});

	it('hears a microphone opened later, never a shared screen', async () => {
		const call = new Call();
		call.media.room();
		call.read('ben', 'de');
		call.voice('ana', true);
		call.media.addProducer('ana', { appData: { type: 'screen' } });
		await settle();
		assert.equal(call.media.consumers().length, 0);
		call.media.addProducer('ana');
		await settle();
		assert.equal(call.media.consumers().length, 1);
		call.manager.shutdown();
	});

	it('does not listen when the yes is taken back while mediasoup answers', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		const release = call.media.room().holdNextTransport();
		call.read('ben', 'de');
		call.voice('ana', true);
		call.voice('ana', false);
		release();
		await settle();
		assert.ok(call.media.room().transports.every((t) => t.closed));
		call.manager.shutdown();
	});

	it('shows « … » while somebody speaks and takes it away after a noise', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();
		call.engines.say = '';
		await call.speak(0);
		const segments = call.sent
			.filter((s) => s.to === 'socket-ben' && s.event === 'stt:segment')
			.map((s) => s.payload.segment as { text: string; isFinal: boolean });
		assert.deepEqual(
			segments.map((s) => [s.text, s.isFinal]),
			[
				['...', false],
				['', true],
			],
		);
		call.manager.shutdown();
	});

	it('forgets the person who left the room', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();
		call.media.removePeer('ana');
		assert.deepEqual(call.states().at(-1)?.voices, []);
		assert.equal(call.manager.getState(call.ctx('ana')).voice, 'unanswered');
		call.manager.shutdown();
	});

	it('keeps two rooms apart', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.media.addProducer('ana', { roomId: 'other:room' });
		call.manager.toggle(
			call.ctx('ben', { roomId: 'other:room' }),
			true,
			'original',
		);
		call.read('cleo', 'original');
		call.voice('ana', true); // in ROOM only
		await settle();
		assert.equal(call.media.consumers('other:room').length, 0);
		await call.speak(0);
		assert.deepEqual(call.screen('cleo'), ['Bonjour à tous']);
		assert.deepEqual(call.screen('ben'), []);
		call.manager.shutdown();
	});
});

describe('live captions: what is heard at the beginning of a silence', () => {
	async function anaSpeaksToBen(): Promise<Call> {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();
		call.sound(0, 240, 100);
		call.sound(0, 1000, 25);
		call.sound(0, 400, 100);
		await settle();
		return call;
	}

	it('is ready when the silence has lasted long enough, and is heard once', async () => {
		const call = await anaSpeaksToBen();
		assert.equal(call.engines.heard, 1);
		assert.deepEqual(call.screen('ben'), [], 'ana may go on');
		assert.equal(call.underWay('ben', 'ana'), '...');
		call.sound(0, 500, 100);
		await settle();
		assert.equal(call.engines.heard, 1);
		assert.deepEqual(call.screen('ben'), [put('de', 'Bonjour à tous')]);
		call.manager.shutdown();
	});

	it('is thrown away when the person goes on: the whole phrase is heard', async () => {
		const call = await anaSpeaksToBen();
		call.engines.say = 'Bonjour à tous ceux qui nous rejoignent';
		call.sound(0, 1000, 25);
		call.sound(0, 900, 100);
		await settle();
		assert.equal(call.engines.heard, 2);
		assert.deepEqual(call.screen('ben'), [
			put('de', 'Bonjour à tous ceux qui nous rejoignent'),
		]);
		call.manager.shutdown();
	});

	it('is shown to nobody when the yes is taken back meanwhile', async () => {
		const call = await anaSpeaksToBen();
		call.voice('ana', false);
		await settle();
		assert.deepEqual(call.screen('ben'), []);
		assert.equal(call.engines.translations.length, 0);
		call.manager.shutdown();
	});

	it('is not taken for the whole phrase when nobody could hear the rest ahead', async () => {
		const call = new Call();
		for (const who of ['p1', 'p2', 'p3']) call.media.addProducer(who);
		call.read('ben', 'original');
		for (const who of ['p1', 'p2', 'p3']) call.voice(who, true);
		await settle();
		for (const index of [0, 1, 2]) call.sound(index, 240, 100);
		for (const index of [0, 1, 2]) call.sound(index, 1000, 25);
		call.engines.say = 'Le rendez-vous';
		call.sound(2, 400, 100);
		await settle();
		assert.equal(call.engines.heard, 1);

		call.engines.say = 'Le rendez-vous est annulé';
		let release: () => void = () => undefined;
		call.engines.hold = new Promise((resolve) => {
			release = resolve;
		});
		call.sound(0, 20, 100); // p1 and p2 had finished: they take both places
		call.sound(1, 20, 100);
		await settle();
		assert.equal(call.engines.heard, 3);
		call.sound(2, 1000, 25); // p3 goes on
		call.sound(2, 900, 100);
		release();
		await settle();
		assert.equal(call.engines.heard, 4);
		assert.equal(call.screen('ben').length, 3);
		assert.ok(!call.screen('ben').includes('Le rendez-vous'));
		call.manager.shutdown();
	});

	it('never takes the place of a finished phrase', async () => {
		const call = new Call();
		for (const who of ['p1', 'p2', 'p3']) call.media.addProducer(who);
		call.read('ben', 'original');
		for (const who of ['p1', 'p2', 'p3']) call.voice(who, true);
		await settle();
		let release: () => void = () => undefined;
		call.engines.hold = new Promise((resolve) => {
			release = resolve;
		});
		await call.speak(0);
		await call.speak(1);
		call.sound(2, 1000, 25);
		call.sound(2, 400, 100); // p3 breathes while both places are taken
		release();
		await settle();
		assert.equal(call.engines.heard, 2, 'p3 may go on');
		call.sound(2, 500, 100);
		await settle();
		assert.equal(call.engines.heard, 3);
		assert.equal(call.screen('ben').length, 3);
		call.manager.shutdown();
	});
});

describe('live captions: a sentence cut in two because it is long', () => {
	const FIRST = 'Un SMS arrive.';
	const SECOND = 'Avec un code, je crois.';

	/** Long enough for a breath to end the phrase; then the person is silent for `ms`. */
	async function firstHalf(call: Call, ms: number, index = 0): Promise<void> {
		call.engines.say = FIRST;
		call.sound(index, 240, 100);
		call.sound(index, 9_500, 25);
		call.sound(index, ms, 100);
		await settle();
	}
	async function secondHalf(call: Call, index = 0): Promise<void> {
		call.engines.say = SECOND;
		call.sound(index, 1_000, 25);
		call.sound(index, 900, 100);
		await settle();
	}
	async function anaIsReadBy(...languages: CaptionLanguage[]): Promise<Call> {
		const call = new Call();
		call.media.addProducer('ana');
		for (const language of languages) call.read(`r-${language}`, language);
		call.voice('ana', true);
		await settle();
		return call;
	}

	it('translates the second half with the first one before its eyes, in each language', async () => {
		const call = await anaIsReadBy('de', 'it');
		await firstHalf(call, 400);
		assert.deepEqual(call.engines.shown, [null, null]);
		await secondHalf(call);
		assert.deepEqual(call.engines.translations.slice(2), [
			[SECOND, 'de'],
			[SECOND, 'it'],
		]);
		assert.deepEqual(call.engines.shown.slice(2), [
			[FIRST, put('de', FIRST)],
			[FIRST, put('it', FIRST)],
		]);
		assert.deepEqual(call.screen('r-de'), [
			put('de', FIRST),
			put('de', SECOND),
		]);
		call.manager.shutdown();
	});

	it('shows the piece just before, not the whole speech', async () => {
		const call = await anaIsReadBy('de');
		await firstHalf(call, 400);
		call.engines.say = 'La suite.';
		call.sound(0, 9_500, 25);
		call.sound(0, 400, 100);
		await settle();
		await secondHalf(call);
		assert.deepEqual(call.engines.shown, [
			null,
			[FIRST, put('de', FIRST)],
			['La suite.', put('de', 'La suite.')],
		]);
		call.manager.shutdown();
	});

	it('translates alone what follows a silence of the person', async () => {
		const call = await anaIsReadBy('de');
		await firstHalf(call, 800);
		await secondHalf(call);
		assert.deepEqual(call.engines.shown, [null, null]);
		call.manager.shutdown();
	});

	it('never shows what somebody else said', async () => {
		const call = await anaIsReadBy('de');
		call.media.addProducer('dan');
		call.voice('dan', true);
		await settle();
		await firstHalf(call, 400);
		call.sound(1, 240, 100);
		await secondHalf(call, 1);
		assert.deepEqual(call.engines.shown, [null, null]);
		call.manager.shutdown();
	});

	it('shows nothing when the first half was not translated', async () => {
		const call = await anaIsReadBy('de');
		call.engines.llmDown = true;
		await firstHalf(call, 400);
		call.engines.llmDown = false;
		await secondHalf(call);
		assert.deepEqual(call.engines.shown, [null, null]);
		call.manager.shutdown();
	});

	it('shows nothing when the first half came back in the words it was said in', async () => {
		const call = await anaIsReadBy('de');
		call.engines.repeats = true;
		await firstHalf(call, 400);
		call.engines.repeats = false;
		await secondHalf(call);
		assert.deepEqual(call.engines.shown, [null, null]);
		call.manager.shutdown();
	});

	it('forgets the first half when the yes is taken back', async () => {
		const call = await anaIsReadBy('de');
		await firstHalf(call, 300);
		call.voice('ana', false);
		call.voice('ana', true);
		await settle();
		// the sentence under way is let go first: 200 ms of silence end it
		call.sound(1, 220, 100);
		await secondHalf(call, 1);
		assert.equal(call.screen('r-de').length, 2);
		assert.deepEqual(call.engines.shown, [null, null]);
		call.manager.shutdown();
	});
});

describe('live captions: a phrase the model gave back untranslated', () => {
	const SAID = 'Vorrei sapere quanto posso ritirare con questa carta.';

	/** Ana reads `ana`, Ben reads `ben`; the phrase comes back as it was said from `givesBack`. */
	async function said(
		ana: ReadingLanguage | null,
		ben: CaptionLanguage,
		givesBack: CaptionLanguage[],
		prepare: (engines: FakeEngines) => void = () => undefined,
	): Promise<Call> {
		const call = new Call();
		call.media.addProducer('ana');
		if (ana) call.read('ana', ana);
		call.read('ben', ben);
		call.voice('ana', true);
		await settle();
		call.engines.say = SAID;
		call.engines.givesBack = givesBack;
		prepare(call.engines);
		await call.speak(0);
		call.manager.shutdown();
		return call;
	}

	it('is asked again, with the language it was said in', async () => {
		const call = await said('it', 'fr', ['it', 'fr']);
		assert.deepEqual(call.engines.translations, [
			[SAID, 'fr'],
			[SAID, 'it'], // unchanged there as well: it is Italian
			[SAID, 'fr'],
		]);
		assert.deepEqual(call.engines.told, [null, null, 'it']);
		assert.deepEqual(call.screen('ben'), [put('fr', SAID)]);
	});

	it('stays as it is when the person did speak the language of the reader', async () => {
		const call = await said('de', 'it', ['it']);
		assert.deepEqual(call.engines.translations, [
			[SAID, 'it'],
			[SAID, 'de'],
		]);
		assert.deepEqual(call.screen('ben'), [SAID]);
	});

	it('costs nothing when nobody can tell the language of the person', async () => {
		for (const ana of ['original', null, 'it'] as const) {
			const call = await said(ana, 'it', ['it']);
			assert.equal(call.engines.translations.length, 1, String(ana));
			assert.deepEqual(call.screen('ben'), [SAID]);
		}
	});

	it('asks nothing about a word or two, the same in many languages', async () => {
		const call = await said('it', 'fr', ['it', 'fr'], (engines) => {
			engines.say = 'Okay, ciao.';
		});
		assert.equal(call.engines.translations.length, 1);
		assert.deepEqual(call.screen('ben'), ['Okay, ciao.']);
	});

	it('is shown as it was said when asking again does not help', async () => {
		const deaf = await said('it', 'fr', ['it', 'fr'], (engines) => {
			engines.heeds = false;
		});
		assert.deepEqual(deaf.screen('ben'), [SAID]);
		for (const downAfter of [1, 2]) {
			const down = await said('it', 'fr', ['it', 'fr'], (engines) => {
				engines.downAfter = downAfter;
			});
			assert.deepEqual(down.screen('ben'), [SAID]);
		}
	});
});

describe('live captions: what is refused', () => {
	it('says it is unavailable without the engines', () => {
		const call = new Call(null);
		assert.equal(call.manager.available, false);
		assert.throws(
			() => call.read('ana', 'de'),
			refusal('captions_unavailable'),
		);
	});

	it('refuses an end-to-end encrypted room', () => {
		const call = new Call();
		const ctx = call.ctx('ana', { e2eeRequired: true });
		assert.throws(
			() => call.manager.toggle(ctx, true, 'de'),
			refusal('e2ee_room'),
		);
		assert.throws(() => call.manager.setVoice(ctx, true), refusal('e2ee_room'));
	});

	it('refuses a client that cannot ask for agreements', () => {
		const call = new Call();
		assert.throws(() => call.read('ana', null), refusal('language_required'));
		assert.equal(call.manager.getState(call.ctx('ana')).active, false);
	});
});

describe('live captions: when the engines are slow or gone', () => {
	it('tells the readers after three failures, and when it works again', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();
		call.engines.sttDown = true;
		await call.speak(0);
		await call.speak(0);
		assert.notEqual(call.states().at(-1)?.working, false);
		await call.speak(0);
		assert.equal(call.states().at(-1)?.working, false);
		call.engines.sttDown = false;
		await call.speak(0);
		assert.equal(call.states().at(-1)?.working, true);
		assert.deepEqual(call.screen('ben').at(-1), put('de', 'Bonjour à tous'));
		call.manager.shutdown();
	});

	it('notices a translator that is down although the ear works', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();
		call.engines.llmDown = true;
		for (let i = 0; i < 3; i++) await call.speak(0);
		assert.equal(call.states().at(-1)?.working, false);
		// the words as they were said, rather than a line that vanishes
		assert.deepEqual(call.screen('ben'), Array(3).fill('Bonjour à tous'));
		call.manager.shutdown();
	});

	it('drops a phrase too old to be read instead of running after it', async () => {
		const call = new Call();
		call.media.addProducer('ana');
		call.read('ben', 'de');
		call.voice('ana', true);
		await settle();
		let release: () => void = () => undefined;
		call.engines.hold = new Promise((resolve) => {
			release = resolve;
		});
		await call.speak(0);
		await call.speak(0);
		call.now += 30_000;
		call.engines.hold = null;
		release();
		await settle();
		assert.equal(call.engines.heard, 1, 'the second phrase was too old');
		assert.equal(call.engines.translations.length, 0);
		call.manager.shutdown();
	});

	it('never sends more than two phrases at once to the ear', async () => {
		const call = new Call();
		const people = ['p1', 'p2', 'p3', 'p4', 'p5'];
		for (const who of people) call.media.addProducer(who);
		call.read('ben', 'original');
		for (const who of people) call.voice(who, true);
		await settle();
		let release: () => void = () => undefined;
		call.engines.hold = new Promise((resolve) => {
			release = resolve;
		});
		for (let i = 0; i < people.length; i++) await call.speak(i, 400);
		assert.equal(call.engines.mostAtOnce, 2);
		release();
		await settle();
		assert.equal(call.engines.mostAtOnce, 2);
		assert.equal(call.screen('ben').length, 5);
		call.manager.shutdown();
	});
});
