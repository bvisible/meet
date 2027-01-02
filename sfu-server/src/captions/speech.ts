// //// Neoffice — added file (no upstream equivalent)
// Live captions, said aloud: a translated phrase goes to our own voice and comes
// back as it is made, 16-bit sound at 16 kHz. The other end is the interpreter of
// the phone calls, on the same machine: the voices, the way a long sentence is
// cut and the numbers in words are written there, once.

import { Buffer } from 'node:buffer';
import type { CaptionLanguage } from './boxClient';

/** Nothing heard for this long: the voice is silent. It says an amount to itself first, for up to 3 s. */
const SILENCE_MS = 6_000;

export const SPEECH_RATE = 16_000;

/** The two voices there are. Each person says which one speaks for them. */
export type SpokenBy = 'woman' | 'man';

export function isSpokenBy(value: unknown): value is SpokenBy {
	return value === 'woman' || value === 'man';
}

export async function* sayAloud(
	url: string,
	text: string,
	voice: SpokenBy,
	language: CaptionLanguage,
	silenceMs = SILENCE_MS,
): AsyncGenerator<Buffer> {
	const socket = new WebSocket(url);
	socket.binaryType = 'arraybuffer';
	const pieces: Buffer[] = [];
	let over = false;
	let failure: string | null = null;
	let wake: () => void = () => undefined;
	let timer: NodeJS.Timeout | undefined;
	const end = (reason: string | null) => {
		if (over) return;
		over = true;
		failure = reason;
		wake();
	};
	const wait = () => {
		clearTimeout(timer);
		timer = setTimeout(() => end('silent'), silenceMs);
	};

	wait();
	socket.onopen = () => socket.send(JSON.stringify({ text, voice, language }));
	socket.onmessage = (event: MessageEvent) => {
		if (!(event.data instanceof ArrayBuffer)) return;
		wait();
		pieces.push(Buffer.from(event.data));
		wake();
	};
	socket.onclose = (event: { code: number }) =>
		end(event.code === 1000 ? null : `closed ${event.code}`);

	let heard = false;
	try {
		for (;;) {
			const piece = pieces.shift();
			if (piece) {
				if (piece.length === 0) continue;
				heard = true;
				yield piece;
			} else if (over) {
				break;
			} else {
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		}
	} finally {
		// also when the listener left in the middle: the voice stops there
		clearTimeout(timer);
		socket.close();
	}
	if (failure) throw new Error(`voice: ${failure}`);
	if (!heard) throw new Error('voice: nothing said');
}

/**
 * Was this said in the reader's own language already? The translator then repeats
 * it, give or take a few words: they heard the person, a voice on top would say it
 * twice. On real voices (French, German, Italian), what it gives back in the same
 * language keeps more than half of the words 403 times out of 405, a translation
 * never does in 2315 (at most 43 %). Numbers are the same in every language: they
 * tell nothing.
 */
export function sameWords(said: string, translated: string): boolean {
	const one = wordsOf(said);
	const other = wordsOf(translated);
	const all = new Set([...one, ...other]);
	const shared = [...one].filter((word) => other.has(word)).length;
	return all.size === 0 || shared / all.size > 0.5;
}

/** The different words of a text, without accents nor capitals, numbers apart. */
export function wordsOf(text: string): Set<string> {
	return new Set(
		text
			.normalize('NFD')
			.replace(/\p{M}/gu, '')
			.toLowerCase()
			.split(/[^\p{L}\p{N}]+/u)
			.filter((word) => word && !/\p{N}/u.test(word)),
	);
}
