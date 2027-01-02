// //// Neoffice — added file (no upstream equivalent)
// Live captions, translated: who reads, in which language, and whose voice may
// be read.
//
// Anybody in the call can turn captions on for themselves. Nobody's microphone
// is listened to before that person said yes, and only while somebody reads.
// A phrase goes to the speech-to-text engine once, then to the translator once
// per language being read (not once per reader). Nothing is written to disk and
// nothing said is ever logged: only counts and delays are.
//
// A reader may also hear the translation, said by one of our two voices: one
// phrase after the other in each language, so that two people never talk at once in
// somebody's ear. The text never waits for the voice.
//
// This class knows nothing about sockets: socketHandlers.ts drives it.

import { Buffer } from 'node:buffer';
import { randomUUID } from 'node:crypto';
import type {
	ConsumerLike,
	DirectTransportLike,
	MediaFacade,
	ProducerLike,
} from '../seance/SeanceManager';
import { loggers } from '../utils/logger';
import type { CaptionEngines, CaptionLanguage, Exchange } from './boxClient';
import { Lane } from './lane';
import { namesAsWritten } from './names';
import { SPEECH_RATE, type SpokenBy, sameWords, wordsOf } from './speech';
import { PAUSE_MS, type Phrase, SpeechSegmenter } from './speechSegmenter';

const log = loggers.captions;

const AUDIO_LEVEL_URI = 'urn:ietf:params:rtp-hdrext:ssrc-audio-level';
const TICK_INTERVAL_MS = 100;
/** Calls at once for the whole SFU: the engines also serve the assistant. */
const STT_LANES = 2;
const LLM_LANES = 4;
/** The voice also speaks for the assistant and for the translated phone calls. */
const SPEECH_LANES = 2;
/** The next phrase is asked for this long before the one being heard ends: the voice needs it to begin. */
const SPEECH_LEAD_MS = 300;
/** A caption that would come out later than this is not worth reading. */
const STALE_MS = 10_000;
/** Time between two drafts of a phrase shown in the language it is spoken in. */
const DRAFT_INTERVAL_MS = 1_200;
/** This many failures in a row and the readers are told. */
const FAILURES_BEFORE_NOTICE = 3;
/**
 * Captions off for less than this are the same captions: the only reader lost
 * their connection, or changed their mind. After it everybody is asked again.
 */
const SAME_SESSION_MS = 15_000;
const MAX_VOICES_PER_ROOM = 40;
const MAX_DELAYS_KEPT = 5_000;

/** Reading in the language each person speaks: no translation. */
export const ORIGINAL = 'original';
export type ReadingLanguage = CaptionLanguage | typeof ORIGINAL;

type CaptionsErrorCode =
	| 'captions_unavailable'
	| 'e2ee_room'
	| 'language_required'
	| 'not_allowed'
	| 'not_in_room'
	| 'rate_limited'
	| 'session_over'
	| 'too_many_voices';

export class CaptionsError extends Error {
	readonly code: CaptionsErrorCode;
	constructor(code: CaptionsErrorCode) {
		super(code);
		this.code = code;
	}
}

export interface CaptionsContext {
	socketId: string;
	participantId: string;
	name: string;
	roomId: string;
	e2eeRequired: boolean;
}

export interface CaptionsNotifier {
	emitToRoom(roomId: string, event: string, payload: unknown): void;
	emitToSocket(socketId: string, event: string, payload: unknown): void;
}

/** What everybody in the room may know. */
interface CaptionsState {
	active: boolean;
	/** Who turned captions on first, while they are on. */
	startedBy: string | null;
	/** That person asked to hear the translation, not only to read: the others are told which. */
	startedToHear: boolean;
	/** The participants whose voice is read. */
	voices: string[];
	/** False while the engines do not answer. */
	working: boolean;
	/** Changes each time captions start: a yes is given for one of them. */
	session: string | null;
	/** Can a translation be heard? `silent`: the voice does not answer, the text goes on. */
	speech: 'none' | 'on' | 'silent';
}

/** The same, plus what concerns the person who asks. */
export interface CaptionsView extends CaptionsState {
	available: true;
	language: ReadingLanguage | null;
	hears: boolean;
	voice: 'allowed' | 'refused' | 'unanswered';
	spokenBy: SpokenBy;
}

interface CaptionSegment {
	participantId: string;
	participantName: string;
	text: string;
	isFinal: boolean;
	/** Said in another language than this one: the reader who hears lowers the person's own voice. */
	translated: boolean;
	timestamp: string;
	segmentStart: number;
	segmentEnd: number;
}

interface Reader {
	participantId: string;
	name: string;
	language: ReadingLanguage;
	hears: boolean;
}

interface Tap {
	transport: DirectTransportLike;
	consumer: ConsumerLike;
}

interface Voice {
	participantId: string;
	name: string;
	allowed: boolean;
	/** The page that answered: its yes goes with it. */
	socketId: string;
	/** Which of our two voices says what this person said: their own choice, never a guess. */
	spokenBy: SpokenBy;
	segmenter: SpeechSegmenter;
	tap: Tap | null;
	attaching: boolean;
	/** Phrases of one person come out in the order they were said. */
	chain: Promise<void>;
	pending: number;
	draftAtMs: number;
	drafting: boolean;
	/** What was heard at the beginning of a silence, in case nothing more is said. */
	ahead: { phrase: Phrase; text: Promise<string> } | null;
	/** Their last phrase and its translations: maybe the first half of a sentence. */
	last: { endedMs: number; captions: Map<CaptionLanguage, Exchange> } | null;
	/** Changes when the person withdraws: what was under way is dropped. */
	epoch: number;
	rtpFailed: boolean;
}

type Engine = 'stt' | 'llm' | 'speech';

interface Room {
	id: string;
	startedBy: string | null;
	startedToHear: boolean;
	session: string | null;
	endedMs: number;
	readers: Map<string, Reader>;
	voices: Map<string, Voice>;
	/** Failures in a row, per engine: one that works does not hide the other. */
	failures: Record<Engine, number>;
	phrases: number;
	dropped: number;
	/** Shown in the words they were said in, the translation having failed. */
	untranslated: number;
	delays: number[];
	/** What is being said, per language: the next phrase waits for it. */
	saying: Map<CaptionLanguage, Promise<void>>;
	/** End of speech to first sound of the translation. */
	spokenDelays: number[];
	unspoken: number;
}

interface CaptionsManagerOptions {
	/** Null when the engines are not configured: captions are unavailable. */
	engines: CaptionEngines | null;
	media: MediaFacade;
	now?: () => number;
}

export class CaptionsManager {
	private readonly engines: CaptionEngines | null;
	private readonly media: MediaFacade;
	private readonly now: () => number;
	private readonly rooms = new Map<string, Room>();
	private readonly stt = new Lane(STT_LANES);
	private readonly llm = new Lane(LLM_LANES);
	private readonly speech = new Lane(SPEECH_LANES);
	private spokenPhrases = 0;
	private notifier: CaptionsNotifier | null = null;
	private timer: NodeJS.Timeout | null = null;

	constructor(options: CaptionsManagerOptions) {
		this.engines = options.engines;
		this.media = options.media;
		this.now = options.now ?? Date.now;
		this.media.onProducerCreated((roomId, peerId, producer) => {
			const room = this.rooms.get(roomId);
			const voice = room?.voices.get(peerId);
			if (room && voice) void this.attach(room, voice, producer);
		});
		this.media.onPeerRemoved((roomId, peerId) => this.dropPeer(roomId, peerId));
		this.media.onRoomClosed((roomId) => this.dropRoom(roomId));
	}

	get available(): boolean {
		return this.engines !== null;
	}

	setNotifier(notifier: CaptionsNotifier): void {
		this.notifier = notifier;
	}

	shutdown(): void {
		for (const roomId of [...this.rooms.keys()]) this.dropRoom(roomId);
	}

	// ---- what people ask for -------------------------------------------------

	/** Turns captions on or off for the socket that asks, and only for it. */
	toggle(
		ctx: CaptionsContext,
		enabled: boolean,
		language: ReadingLanguage | null,
		hears = false,
	): CaptionsView {
		this.assertUsable(ctx);
		if (!enabled) {
			this.stopReading(ctx.socketId);
			return this.viewFor(ctx);
		}
		// a client from before the translated captions sends no language, and has no
		// way to ask the others for their agreement: tell it no, not a silent yes
		if (language === null) throw new CaptionsError('language_required');

		const room = this.roomFor(ctx.roomId);
		const first = room.readers.size === 0;
		room.readers.set(ctx.socketId, {
			participantId: ctx.participantId,
			name: ctx.name,
			language,
			// as it is spoken, there is nothing to say again
			hears: hears && language !== ORIGINAL && !!this.engines?.speak,
		});
		if (first) {
			this.openSession(room);
			room.startedBy = ctx.name;
			room.startedToHear = room.readers.get(ctx.socketId)?.hears ?? false;
			room.failures = { stt: 0, llm: 0, speech: 0 };
			this.listenToRoom(room);
			this.broadcast(room);
		}
		return this.viewFor(ctx);
	}

	/**
	 * The person says whether their own voice may be read. `given` is the session
	 * a yes was given for, when a page gives it again after a lost connection: it
	 * is worth nothing for another one.
	 */
	setVoice(
		ctx: CaptionsContext,
		allowed: boolean,
		given: string | null = null,
		spokenBy: SpokenBy | null = null,
	): CaptionsView {
		this.assertUsable(ctx);
		const room = this.roomFor(ctx.roomId);
		if (allowed && given !== null && given !== room.session) {
			throw new CaptionsError('session_over');
		}
		let voice = room.voices.get(ctx.participantId);
		if (!voice) {
			if (room.voices.size >= MAX_VOICES_PER_ROOM) {
				throw new CaptionsError('too_many_voices');
			}
			voice = this.newVoice(room, ctx);
			room.voices.set(ctx.participantId, voice);
		}
		const changed = voice.allowed !== allowed;
		voice.allowed = allowed;
		voice.name = ctx.name;
		voice.socketId = ctx.socketId;
		if (spokenBy) voice.spokenBy = spokenBy;
		if (allowed) {
			this.listenTo(room, voice);
		} else {
			this.silence(room, voice);
		}
		if (changed) this.broadcast(room);
		return this.viewFor(ctx);
	}

	getState(ctx: CaptionsContext): CaptionsView {
		this.assertUsable(ctx);
		return this.viewFor(ctx);
	}

	/** The socket is gone, or left the call: it neither reads nor is read. */
	forgetSocket(socketId: string): void {
		for (const room of this.rooms.values()) {
			for (const voice of [...room.voices.values()]) {
				if (voice.socketId !== socketId || !voice.allowed) continue;
				this.forgetVoice(room, voice);
				this.broadcast(room);
			}
		}
		this.stopReading(socketId);
	}

	private stopReading(socketId: string): void {
		for (const room of this.rooms.values()) {
			if (!room.readers.delete(socketId)) continue;
			if (room.readers.size === 0) this.stopListening(room);
		}
	}

	// ---- rooms -----------------------------------------------------------------

	private assertUsable(ctx: CaptionsContext): void {
		if (!this.engines) throw new CaptionsError('captions_unavailable');
		if (ctx.e2eeRequired) throw new CaptionsError('e2ee_room');
	}

	private roomFor(roomId: string): Room {
		let room = this.rooms.get(roomId);
		if (!room) {
			room = {
				id: roomId,
				startedBy: null,
				startedToHear: false,
				session: null,
				endedMs: 0,
				readers: new Map(),
				voices: new Map(),
				failures: { stt: 0, llm: 0, speech: 0 },
				phrases: 0,
				dropped: 0,
				untranslated: 0,
				delays: [],
				saying: new Map(),
				spokenDelays: [],
				unspoken: 0,
			};
			this.rooms.set(roomId, room);
		}
		return room;
	}

	private stateOf(room: Room | undefined): CaptionsState {
		return {
			active: !!room && room.readers.size > 0,
			startedBy: room && room.readers.size > 0 ? room.startedBy : null,
			startedToHear: !!room && room.readers.size > 0 && room.startedToHear,
			voices: room
				? [...room.voices.values()]
						.filter((voice) => voice.allowed)
						.map((voice) => voice.participantId)
				: [],
			working: !room || this.working(room),
			session: room?.session ?? null,
			speech: !this.engines?.speak
				? 'none'
				: room && room.failures.speech >= FAILURES_BEFORE_NOTICE
					? 'silent'
					: 'on',
		};
	}

	private viewFor(ctx: CaptionsContext): CaptionsView {
		const room = this.rooms.get(ctx.roomId);
		const voice = room?.voices.get(ctx.participantId);
		return {
			...this.stateOf(room),
			available: true,
			language: room?.readers.get(ctx.socketId)?.language ?? null,
			hears: room?.readers.get(ctx.socketId)?.hears ?? false,
			spokenBy: voice?.spokenBy ?? 'woman',
			voice: !voice ? 'unanswered' : voice.allowed ? 'allowed' : 'refused',
		};
	}

	private broadcast(room: Room): void {
		this.notifier?.emitToRoom(room.id, 'stt:state', this.stateOf(room));
	}

	/** Captions start: a yes given for earlier ones, now over, is forgotten. */
	private openSession(room: Room): void {
		if (room.session && this.now() - room.endedMs < SAME_SESSION_MS) return;
		room.session = randomUUID();
		for (const voice of [...room.voices.values()]) {
			if (voice.allowed) this.forgetVoice(room, voice);
		}
	}

	private listenToRoom(room: Room): void {
		for (const voice of room.voices.values()) this.listenTo(room, voice);
		if (!this.timer) {
			this.timer = setInterval(() => this.tick(), TICK_INTERVAL_MS);
			this.timer.unref?.();
		}
	}

	private stopListening(room: Room): void {
		for (const voice of room.voices.values()) this.silence(room, voice);
		this.report(room);
		room.endedMs = this.now();
		room.startedBy = null;
		room.startedToHear = false;
		room.failures = { stt: 0, llm: 0, speech: 0 };
		this.broadcast(room);
		this.stopTimerWhenIdle();
	}

	private dropPeer(roomId: string, peerId: string): void {
		const room = this.rooms.get(roomId);
		const voice = room?.voices.get(peerId);
		if (!room || !voice) return;
		this.forgetVoice(room, voice);
		if (voice.allowed) this.broadcast(room);
	}

	private forgetVoice(room: Room, voice: Voice): void {
		this.silence(room, voice);
		room.voices.delete(voice.participantId);
	}

	private dropRoom(roomId: string): void {
		const room = this.rooms.get(roomId);
		if (!room) return;
		this.rooms.delete(roomId);
		for (const voice of room.voices.values()) this.silence(room, voice);
		if (room.readers.size > 0) this.report(room);
		room.readers.clear();
		this.stopTimerWhenIdle();
	}

	private stopTimerWhenIdle(): void {
		if (!this.timer) return;
		for (const room of this.rooms.values()) if (room.readers.size > 0) return;
		clearInterval(this.timer);
		this.timer = null;
	}

	/** Counts and delays only: never a word of what was said, nor by whom. */
	private report(room: Room): void {
		if (room.phrases + room.dropped === 0) return;
		const at = (delays: number[], share: number) => {
			const sorted = [...delays].sort((a, b) => a - b);
			const index = Math.floor(sorted.length * share);
			return sorted[Math.min(sorted.length - 1, index)] ?? 0;
		};
		if (room.spokenDelays.length + room.unspoken > 0) {
			log.info(
				'captions said aloud: %d phrases, %d not said, end of speech to voice %d ms median, %d ms at 90%%',
				room.spokenDelays.length,
				room.unspoken,
				at(room.spokenDelays, 0.5),
				at(room.spokenDelays, 0.9),
			);
		}
		log.info(
			'captions off: %d phrases, %d dropped, %d not translated, end of speech to screen %d ms median, %d ms at 90%%',
			room.phrases,
			room.dropped,
			room.untranslated,
			at(room.delays, 0.5),
			at(room.delays, 0.9),
		);
		room.phrases = 0;
		room.dropped = 0;
		room.untranslated = 0;
		room.delays = [];
		room.spokenDelays = [];
		room.unspoken = 0;
	}

	// ---- microphones -----------------------------------------------------------

	private newVoice(room: Room, ctx: CaptionsContext): Voice {
		const voice: Voice = {
			participantId: ctx.participantId,
			name: ctx.name,
			allowed: false,
			socketId: ctx.socketId,
			spokenBy: 'woman',
			segmenter: new SpeechSegmenter({
				onStart: () => this.showSpeaking(room, voice),
				onBreath: (phrase) => this.listenAhead(voice, phrase),
				onPhrase: (phrase) => this.enqueue(room, voice, phrase),
			}),
			tap: null,
			attaching: false,
			chain: Promise.resolve(),
			pending: 0,
			draftAtMs: 0,
			drafting: false,
			ahead: null,
			last: null,
			epoch: 0,
			rtpFailed: false,
		};
		return voice;
	}

	private wanted(room: Room, voice: Voice): boolean {
		return (
			voice.allowed &&
			room.readers.size > 0 &&
			this.rooms.get(room.id) === room &&
			room.voices.get(voice.participantId) === voice
		);
	}

	private listenTo(room: Room, voice: Voice): void {
		if (!this.wanted(room, voice)) return;
		// this microphone was open before: somebody may be in mid-sentence
		if (!voice.tap && !voice.attaching) voice.segmenter.awaitPause(this.now());
		for (const producer of this.media.getPeerAudioProducers(
			room.id,
			voice.participantId,
		)) {
			void this.attach(room, voice, producer);
		}
	}

	private async attach(
		room: Room,
		voice: Voice,
		producer: ProducerLike,
	): Promise<void> {
		if (voice.tap || voice.attaching || !this.wanted(room, voice)) return;
		// a shared screen can carry anybody's voice: only a microphone is read
		if (
			producer.kind !== 'audio' ||
			producer.closed ||
			producer.appData?.type === 'screen'
		) {
			return;
		}
		const router = this.media.getRouter(room.id);
		if (!router) return;

		voice.attaching = true;
		let transport: DirectTransportLike | null = null;
		try {
			transport = await router.createDirectTransport();
			const consumer = await transport.consume({
				producerId: producer.id,
				rtpCapabilities: router.rtpCapabilities,
				paused: false,
			});
			// the person may have said no, or the last reader left, while we waited
			if (!this.wanted(room, voice)) {
				transport.close();
				return;
			}
			const levelId = consumer.rtpParameters.headerExtensions?.find(
				(item) => item.uri === AUDIO_LEVEL_URI,
			)?.id;
			const tap: Tap = { transport, consumer };
			voice.tap = tap;
			consumer.on('rtp', (packet: Buffer) => {
				if (voice.tap === tap) this.handleRtp(voice, packet, levelId);
			});
			consumer.on('producerpause', () => voice.segmenter.flush(this.now()));
			consumer.on('producerclose', () => this.detach(voice, tap));
			consumer.on('transportclose', () => this.detach(voice, tap));
		} catch (error) {
			transport?.close();
			log.warn('could not hear a microphone: %s', (error as Error).message);
		} finally {
			voice.attaching = false;
		}
	}

	private handleRtp(voice: Voice, packet: Buffer, levelId?: number): void {
		try {
			voice.segmenter.pushRtp(packet, this.now(), levelId);
		} catch (error) {
			// never let a caption break a call; one line is enough
			if (!voice.rtpFailed) {
				voice.rtpFailed = true;
				log.warn('RTP handling failed: %s', (error as Error).message);
			}
		}
	}

	/** The microphone is closed: the last phrase is still read. */
	private detach(voice: Voice, tap: Tap): void {
		if (voice.tap !== tap) return;
		voice.tap = null;
		voice.segmenter.flush(this.now());
		this.closeTap(tap);
	}

	/** The voice is no longer read: what was under way is forgotten. */
	private silence(room: Room, voice: Voice): void {
		// nothing more will come: take away the « … » of what was under way
		if (voice.tap || voice.pending > 0) {
			this.sendTo(room, voice, () => true, '', true, null);
		}
		voice.epoch++;
		voice.ahead = null;
		voice.last = null;
		voice.segmenter.discard();
		const tap = voice.tap;
		voice.tap = null;
		if (tap) this.closeTap(tap);
	}

	private closeTap(tap: Tap): void {
		try {
			tap.transport.close();
		} catch {
			// already closed with the router
		}
	}

	private tick(): void {
		const now = this.now();
		for (const room of this.rooms.values()) {
			if (room.readers.size === 0) continue;
			for (const voice of room.voices.values()) {
				if (!voice.tap) continue;
				voice.segmenter.tick(now);
				this.draft(room, voice, now);
			}
		}
	}

	// ---- phrases ---------------------------------------------------------------

	/**
	 * The phrase may be over: it is recognised during the silence that will tell,
	 * which then costs the readers nothing. Like a draft, it never waits and never
	 * makes a finished phrase wait. If the person goes on, nobody asks for it.
	 */
	private listenAhead(voice: Voice, phrase: Phrase): void {
		const engines = this.engines;
		if (!engines || voice.pending > 0 || !this.stt.free) return;
		const text = this.stt.run(() => engines.transcribe(phrase.audio));
		text.catch(() => undefined); // told by caption(), if the phrase was over
		voice.ahead = { phrase, text };
	}

	private enqueue(room: Room, voice: Voice, phrase: Phrase): void {
		const epoch = voice.epoch;
		const ahead = voice.ahead?.phrase === phrase ? voice.ahead.text : null;
		voice.ahead = null;
		voice.pending++;
		voice.chain = voice.chain
			.then(() => this.caption(room, voice, phrase, epoch, ahead))
			.catch((error) => log.warn('caption failed: %s', (error as Error).name))
			.finally(() => {
				voice.pending--;
			});
	}

	private async caption(
		room: Room,
		voice: Voice,
		phrase: Phrase,
		epoch: number,
		ahead: Promise<string> | null,
	): Promise<void> {
		const engines = this.engines;
		if (!engines) return;
		const stillWanted = () => voice.epoch === epoch && this.wanted(room, voice);
		const stale = () => this.now() - phrase.endedMs > STALE_MS;

		let text = '';
		try {
			text = await (ahead ??
				this.stt.run(async () =>
					stillWanted() && !stale() ? engines.transcribe(phrase.audio) : '',
				));
			if (text) this.succeeded(room, 'stt');
		} catch (error) {
			this.failed(room, 'stt', error as Error);
		}
		if (!stillWanted()) return;
		if (!text) {
			// a late phrase or a noise: take the « … » away
			if (stale()) room.dropped++;
			this.sendTo(room, voice, () => true, '', true, phrase);
			return;
		}

		text = this.withNames(room, voice, text);
		room.phrases++;
		// They went on sooner than the silence that ends a phrase: it is our rule of
		// the long phrases that cut them, and this is the second half of a sentence.
		const firstHalf =
			voice.last && phrase.startedMs - voice.last.endedMs < PAUSE_MS
				? voice.last.captions
				: null;
		const captions = new Map<CaptionLanguage, Exchange>();
		voice.last = { endedMs: phrase.endedMs, captions };
		const own = (reader: Reader) =>
			reader.language === ORIGINAL ||
			reader.participantId === voice.participantId;
		this.sendTo(room, voice, own, text, true, phrase);
		if ([...room.readers.values()].some(own)) this.measure(room, phrase);

		const languages = new Set<CaptionLanguage>();
		for (const reader of room.readers.values()) {
			if (!own(reader)) languages.add(reader.language as CaptionLanguage);
		}
		await Promise.all(
			[...languages].map(async (language) => {
				const reads = (reader: Reader) =>
					!own(reader) && reader.language === language;
				const translate = (to: CaptionLanguage, spoken?: CaptionLanguage) =>
					this.llm.run(async () =>
						stillWanted() && !stale()
							? engines.translate(
									text,
									to,
									spoken ? undefined : firstHalf?.get(to),
									spoken,
								)
							: '',
					);
				let translated = '';
				try {
					translated = await translate(language);
					if (translated && sameWords(text, translated))
						translated =
							(await this.askedAgain(room, voice, text, language, translate)) ||
							translated;
					if (translated) this.succeeded(room, 'llm');
					else if (stillWanted()) room.dropped++;
				} catch (error) {
					room.untranslated++;
					this.failed(room, 'llm', error as Error);
					// the words as they were said are worth more than an empty line
					if (stillWanted())
						this.sendTo(room, voice, reads, text, true, phrase);
					return;
				}
				if (!stillWanted()) return;
				const foreign = !!translated && !sameWords(text, translated);
				if (foreign) captions.set(language, [text, translated]);
				this.sendTo(room, voice, reads, translated, true, phrase, foreign);
				if (translated) this.measure(room, phrase);
				if (foreign) this.speak(room, voice, language, translated, phrase);
			}),
		);
	}

	/**
	 * The phrase came back in the words it was said in. Either the person spoke the
	 * language of the reader, or the model gave it back untranslated (9 phrases out
	 * of 1229, Italian to French and German to Italian). It is not both French and
	 * Italian: when it also comes back unchanged from the language this person reads,
	 * that is the one they spoke, and the model is asked again, told so. A word or
	 * two (« Okay, ciao ») may well be the same in both.
	 */
	private async askedAgain(
		room: Room,
		voice: Voice,
		text: string,
		language: CaptionLanguage,
		translate: (
			to: CaptionLanguage,
			spoken?: CaptionLanguage,
		) => Promise<string>,
	): Promise<string> {
		const reads = this.languageOf(room, voice.participantId);
		if (!reads || reads === language || wordsOf(text).size < 3) return '';
		const there = await translate(reads);
		if (!there || !sameWords(text, there)) return '';
		return translate(language, reads);
	}

	/** The language this person reads, when they read a translation. */
	private languageOf(
		room: Room,
		participantId: string,
	): CaptionLanguage | null {
		for (const reader of room.readers.values()) {
			if (reader.participantId !== participantId) continue;
			return reader.language === ORIGINAL ? null : reader.language;
		}
		return null;
	}

	private withNames(room: Room, voice: Voice, text: string): string {
		const people = [...room.voices.values(), ...room.readers.values()].map(
			({ name, participantId }) => ({
				name,
				reads: this.languageOf(room, participantId),
			}),
		);
		return namesAsWritten(
			text,
			people,
			this.languageOf(room, voice.participantId),
		);
	}

	/** The translation is said to those who hear this language, after the one being said. */
	private speak(
		room: Room,
		voice: Voice,
		language: CaptionLanguage,
		text: string,
		phrase: Phrase,
	): void {
		const engines = this.engines;
		if (!engines?.speak) return;
		const epoch = voice.epoch;
		const hearing = () =>
			voice.epoch === epoch && this.wanted(room, voice)
				? [...room.readers]
						.filter(
							([, reader]) =>
								reader.hears &&
								reader.language === language &&
								reader.participantId !== voice.participantId,
						)
						.map(([socketId]) => socketId)
				: [];
		if (hearing().length === 0) return;

		const work = async () => {
			// from the first sound to the last: nobody is given the end of a phrase
			const listeners = hearing();
			if (listeners.length === 0) return;
			if (this.now() - phrase.endedMs > STALE_MS) {
				room.unspoken++;
				return;
			}
			const id = ++this.spokenPhrases;
			const send = (audio: Buffer, last: boolean, to: string[]) => {
				for (const socketId of to) {
					this.notifier?.emitToSocket(socketId, 'stt:speech', {
						roomId: room.id,
						participantId: voice.participantId,
						phrase: id,
						audio,
						last,
					});
				}
			};
			let began = 0;
			let samples = 0;
			try {
				for await (const piece of engines.speak?.(
					text,
					voice.spokenBy,
					language,
				) ?? []) {
					const now = new Set(hearing());
					const still = listeners.filter((socketId) => now.has(socketId));
					if (still.length === 0) break;
					if (!began) {
						began = Date.now();
						if (room.spokenDelays.length < MAX_DELAYS_KEPT) {
							room.spokenDelays.push(this.now() - phrase.endedMs);
						}
					}
					samples += piece.length / 2;
					send(piece, false, still);
				}
				this.succeeded(room, 'speech');
			} catch (error) {
				if (!began) room.unspoken++;
				this.failed(room, 'speech', error as Error);
			} finally {
				if (began) send(Buffer.alloc(0), true, listeners);
			}
			// It is made faster than it is heard: without this, phrases would pile up
			// in the listeners' ears, where nobody sees that they are late.
			endsAt = began + (samples / SPEECH_RATE) * 1000;
		};
		let endsAt = 0;
		const before = room.saying.get(language) ?? Promise.resolve();
		room.saying.set(
			language,
			before
				.then(() => this.speech.run(work))
				.then(() => {
					const left = endsAt - SPEECH_LEAD_MS - Date.now();
					if (left <= 0 || !this.rooms.has(room.id)) return;
					return new Promise<void>((resolve) => {
						setTimeout(resolve, left).unref();
					});
				})
				.catch((error) => log.warn('not said: %s', (error as Error).name)),
		);
	}

	/** Somebody started to talk: the readers see « … » under their name. */
	private showSpeaking(room: Room, voice: Voice): void {
		voice.draftAtMs = this.now();
		this.sendTo(room, voice, () => true, '...', false, null);
	}

	/**
	 * Those who read the spoken language see the phrase while it is being said.
	 * A draft never waits and never makes a finished phrase wait.
	 */
	private draft(room: Room, voice: Voice, now: number): void {
		const engines = this.engines;
		const index = voice.segmenter.current;
		if (!engines || index === null || voice.drafting || voice.pending > 0)
			return;
		if (now - voice.draftAtMs < DRAFT_INTERVAL_MS || !this.stt.free) return;
		const reads = (reader: Reader) => reader.language === ORIGINAL;
		if (![...room.readers.values()].some(reads)) return;
		const audio = voice.segmenter.snapshot();
		if (!audio) return;

		const epoch = voice.epoch;
		voice.drafting = true;
		voice.draftAtMs = now;
		void this.stt
			.run(() => engines.transcribe(audio))
			.then((text) => {
				// the phrase may be over by now: its final text wins
				if (!text || voice.epoch !== epoch || !this.wanted(room, voice)) return;
				if (voice.segmenter.current !== index) return;
				this.sendTo(room, voice, reads, text, false, null);
			})
			.catch(() => undefined) // the final text will tell whether it works
			.finally(() => {
				voice.drafting = false;
			});
	}

	private sendTo(
		room: Room,
		voice: Voice,
		reads: (reader: Reader) => boolean,
		text: string,
		isFinal: boolean,
		phrase: Phrase | null,
		translated = false,
	): void {
		const now = this.now();
		const segment: CaptionSegment = {
			participantId: voice.participantId,
			participantName: voice.name,
			text,
			isFinal,
			translated,
			timestamp: new Date(phrase?.startedMs ?? now).toISOString(),
			segmentStart: phrase?.startedMs ?? now,
			segmentEnd: phrase?.endedMs ?? now,
		};
		for (const [socketId, reader] of room.readers) {
			if (reads(reader)) {
				this.notifier?.emitToSocket(socketId, 'stt:segment', {
					roomId: room.id,
					segment,
				});
			}
		}
	}

	private measure(room: Room, phrase: Phrase): void {
		if (room.delays.length < MAX_DELAYS_KEPT) {
			room.delays.push(this.now() - phrase.endedMs);
		}
	}

	private working(room: Room): boolean {
		return (
			room.failures.stt < FAILURES_BEFORE_NOTICE &&
			room.failures.llm < FAILURES_BEFORE_NOTICE
		);
	}

	private succeeded(room: Room, engine: Engine): void {
		const before = room.failures[engine];
		room.failures[engine] = 0;
		if (before >= FAILURES_BEFORE_NOTICE) this.broadcast(room);
	}

	private failed(room: Room, engine: Engine, error: Error): void {
		room.failures[engine]++;
		if (room.failures[engine] === FAILURES_BEFORE_NOTICE) {
			log.warn('an engine does not answer (%s): %s', engine, error.message);
			this.broadcast(room);
		}
	}
}
