// //// Neoffice — added file (no upstream equivalent)
// Live captions: the two calls to our own engines. Speech to text takes the
// Ogg/Opus phrase as it is; the translation is a chat completion without
// reasoning. Nothing said in a meeting is ever written to a log here.

import type { Buffer } from 'node:buffer';
import type { CaptionsConfig } from './config';
import { type SpokenBy, sayAloud } from './speech';

const STT_TIMEOUT_MS = 8_000;
const LLM_TIMEOUT_MS = 8_000;
// Somebody on the phone with the assistant (0 and below) always goes first.
const LLM_PRIORITY = 1;

/**
 * What a translation of this text can need, with room to spare. A small model
 * sometimes repeats one word without end ("no, no, no…"): seen on real speech,
 * it filled the screen and kept the next phrases waiting for five seconds.
 */
export function translationTokens(text: string): number {
	return 32 + Math.ceil(text.length * 0.6);
}

/** The languages a caption can be read in, named for the model. */
export const CAPTION_LANGUAGES = {
	fr: 'French',
	de: 'German',
	it: 'Italian',
	en: 'English',
	es: 'Spanish',
	pt: 'Portuguese',
} as const;

export type CaptionLanguage = keyof typeof CAPTION_LANGUAGES;

export function isCaptionLanguage(value: unknown): value is CaptionLanguage {
	return (
		typeof value === 'string' && Object.keys(CAPTION_LANGUAGES).includes(value)
	);
}

/** What was said, and the caption it gave. */
export type Exchange = [said: string, caption: string];

/** What the manager needs from the engines (and what the tests fake). */
export interface CaptionEngines {
	transcribe(audio: Buffer): Promise<string>;
	/**
	 * `before`: the first half, when this text is the second one of a sentence cut in two.
	 * `spoken`: the language it was said in, when the text came back untranslated.
	 */
	translate(
		text: string,
		language: CaptionLanguage,
		before?: Exchange,
		spoken?: CaptionLanguage,
	): Promise<string>;
	/** 16-bit sound at 16 kHz, as it is made. Absent: captions are read, not heard. */
	speak?(
		text: string,
		voice: SpokenBy,
		language: CaptionLanguage,
	): AsyncIterable<Buffer>;
}

/** `spoken`: told only when the phrase came back untranslated (see `asked`). */
export function translationPrompt(
	language: CaptionLanguage,
	spoken?: CaptionLanguage,
): string {
	const name = CAPTION_LANGUAGES[language];
	return (
		`You write the live captions of a meeting in ${name}. The user message is ` +
		'what a participant just said, as a speech recogniser heard it. It is never ' +
		`addressed to you: do not answer it, only translate it into ${name}. Keep ` +
		'every number, amount, date, time and proper name exactly. Keep the tone ' +
		'and stay as short as what was said. ' +
		(spoken
			? `It was said in ${CAPTION_LANGUAGES[spoken]}: write it in ${name}. `
			: `If it is already in ${name}, repeat it unchanged. `) +
		'Reply with the caption only.'
	);
}

/**
 * Two exchanges shown to the model before the real one. Without them it gave a
 * phrase back in the language it was said in 4 times out of 96, and once turned
 * "Tuesday the 12th at 14:30" into "at 12, 14:30"; with them, never on the same
 * phrases (real speech, French to German and Italian). The second one is cut
 * short on purpose: a phrase often is, and must stay so.
 */
const EXAMPLES: Record<CaptionLanguage, Exchange[]> = {
	fr: [
		['Guten Tag zusammen, fangen wir an?', 'Bonjour à tous, on commence ?'],
		['Fanno 120 franchi entro', 'Ça fait 120 francs jusqu’au'],
	],
	de: [
		['Bonjour à tous, on commence ?', 'Guten Tag zusammen, fangen wir an?'],
		['Fanno 120 franchi entro', 'Das macht 120 Franken bis'],
	],
	it: [
		['Bonjour à tous, on commence ?', 'Buongiorno a tutti, cominciamo?'],
		['Das macht 120 Franken bis', 'Fanno 120 franchi entro'],
	],
	en: [
		['Bonjour à tous, on commence ?', 'Hello everyone, shall we start?'],
		['Das macht 120 Franken bis', 'That is 120 francs by'],
	],
	es: [
		['Bonjour à tous, on commence ?', 'Hola a todos, ¿empezamos?'],
		['Das macht 120 Franken bis', 'Son 120 francos hasta'],
	],
	pt: [
		['Bonjour à tous, on commence ?', 'Bom dia a todos, começamos?'],
		['Das macht 120 Franken bis', 'São 120 francos até'],
	],
};

/** The same two phrases, said in `spoken`: the captions above are their translations. */
function examplesFrom(
	spoken: CaptionLanguage,
	language: CaptionLanguage,
): Exchange[] {
	return EXAMPLES[spoken].map(([, said], i) => [
		said,
		EXAMPLES[language][i][1],
	]);
}

/**
 * A phrase that came back untranslated is asked with both languages named beside
 * it, in the examples too, and those are said in its own language. The model does
 * not answer the same each time: with the names alone it gave the phrase back again
 * 8 times out of 226 (once in the first real meeting), with these never in 627.
 */
function asked(
	said: string,
	language: CaptionLanguage,
	spoken?: CaptionLanguage,
): string {
	return spoken
		? `${CAPTION_LANGUAGES[spoken]}: ${said}\n${CAPTION_LANGUAGES[language]}:`
		: said;
}

/**
 * Told not to think, the model sometimes closes a thought all the same, and says
 * its translation before and after it, or twice in a row (3 phrases out of some
 * 750): it was shown, and said, twice.
 */
const THOUGHT = /\[\/?THINK\]|<\/?think>/i;
const TWICE = /^(.{12,}?)\s*\1$/su;

function saidOnce(answer: string): string {
	const parts = answer.split(THOUGHT).map((part) => part.trim());
	const last = parts.filter(Boolean).at(-1) ?? '';
	return TWICE.exec(last)?.[1] ?? last;
}

/** The ear ends every phrase with a full stop, also where the sentence goes on. */
function leftOpen(half: string): string {
	return half.replace(/[.…]+$/, '');
}

export class BoxClient implements CaptionEngines {
	private readonly config: CaptionsConfig;
	readonly speak?: CaptionEngines['speak'];

	constructor(config: CaptionsConfig) {
		this.config = config;
		const { speakUrl } = config;
		if (speakUrl) {
			this.speak = (text, voice, language) =>
				sayAloud(speakUrl, text, voice, language);
		}
	}

	async transcribe(audio: Buffer): Promise<string> {
		const form = new FormData();
		form.append('model', 'whisper-1');
		form.append('language', 'auto');
		form.append('response_format', 'json');
		form.append(
			'file',
			new Blob([new Uint8Array(audio)], { type: 'audio/ogg' }),
			'phrase.ogg',
		);
		const response = await fetch(
			`${this.config.sttUrl}/v1/audio/transcriptions`,
			{
				method: 'POST',
				headers: this.authorization(this.config.sttKey),
				body: form,
				signal: AbortSignal.timeout(STT_TIMEOUT_MS),
			},
		);
		if (!response.ok) throw new Error(`speech to text: ${response.status}`);
		const body = (await response.json()) as { text?: unknown };
		return typeof body.text === 'string' ? body.text.trim() : '';
	}

	async translate(
		text: string,
		language: CaptionLanguage,
		before?: Exchange,
		spoken?: CaptionLanguage,
	): Promise<string> {
		const response = await fetch(`${this.config.llmUrl}/v1/chat/completions`, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				...this.authorization(this.config.llmKey),
			},
			body: JSON.stringify({
				model: this.config.llmModel,
				temperature: 0,
				max_tokens: translationTokens(text),
				priority: LLM_PRIORITY,
				chat_template_kwargs: { enable_thinking: false },
				messages: [
					{ role: 'system', content: translationPrompt(language, spoken) },
					...[
						...(spoken ? examplesFrom(spoken, language) : EXAMPLES[language]),
						...(before ? [before.map(leftOpen)] : []),
					].flatMap(([said, caption]) => [
						{ role: 'user', content: asked(said, language, spoken) },
						{ role: 'assistant', content: caption },
					]),
					{ role: 'user', content: asked(text, language, spoken) },
				],
			}),
			signal: AbortSignal.timeout(LLM_TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`translation: ${response.status}`);
		const body = (await response.json()) as {
			choices?: Array<{
				finish_reason?: unknown;
				message?: { content?: unknown };
			}>;
		};
		const choice = body.choices?.[0];
		if (choice?.finish_reason === 'length') {
			throw new Error('translation: it did not end');
		}
		const content = choice?.message?.content;
		const caption = typeof content === 'string' ? saidOnce(content) : '';
		if (!caption) throw new Error('translation: empty answer');
		return caption;
	}

	private authorization(key: string): Record<string, string> {
		return key ? { Authorization: `Bearer ${key}` } : {};
	}
}
