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
 * it, sometimes with another comma: they heard the person, a voice on top would
 * say it twice.
 */
export function sameWords(said: string, translated: string): boolean {
	const words = (text: string) =>
		new Set(
			text
				.normalize('NFD')
				.replace(/\p{M}/gu, '')
				.toLowerCase()
				.split(/[^\p{L}\p{N}]+/u)
				.filter(Boolean),
		);
	const one = words(said);
	const other = words(translated);
	const all = new Set([...one, ...other]);
	const shared = [...one].filter((word) => other.has(word)).length;
	return all.size === 0 || shared / all.size >= 0.8;
}
