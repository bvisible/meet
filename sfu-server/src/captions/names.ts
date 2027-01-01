// //// Neoffice — added file (no upstream equivalent)
// The first names of the people present, written in the captions as they write them.

import type { CaptionLanguage } from './boxClient';

/** Somebody of the call, and the language they read when they read a translation. */
export interface Present {
	name: string;
	reads: CaptionLanguage | null;
}

const plain = (name: string) =>
	name.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();

/** How French writes a foreign name, back to its sound: « Karine », « Catherine », « Stéphane », « Lucas », « Jérémie », « Enja ». */
const notFrench = (name: string) =>
	name
		.replace(/en(?=[^aeiouyn])/g, 'an')
		.replace(/(?<!n)ne$/, 'n')
		.replace(/(?<=[^aeiouy])e(?=r[aeiouy])/, '')
		.replace(/ie$/, 'i')
		.replace(/as$/, 'a');

/** How a first name sounds, roughly, whatever the language it is written in. */
const sound = (name: string) =>
	name
		.replace(/ph/g, 'f')
		.replace(/th/g, 't')
		.replace(/ck|qu?/g, 'k')
		.replace(/c(?=[eiy])/g, 's')
		.replace(/c(?!h)/g, 'k')
		.replace(/gi(?=[aou])|g(?=[eiy])/g, 'j')
		.replace(/y/g, 'i')
		.replace(/(?<![cs])h/g, '')
		.replace(/(.)\1+/g, '$1');

const SHORTEST_SOUND = 4;

/**
 * The recogniser writes a first name as its own language does: « Bonjour
 * Stéphane » to Stefan, « Julia » for Giulia. One that sounds exactly like the
 * name of somebody present is theirs, and is written as they write it. Anything
 * less than the same sound is left alone: a wrong name is worse than a misspelt one.
 */
export function namesAsWritten(
	text: string,
	people: Iterable<Present>,
	spoken: CaptionLanguage | null,
): string {
	const present = new Map<string, CaptionLanguage | null>();
	for (const { name, reads } of people) {
		const first = name.trim().split(/\s+/)[0] ?? '';
		if (/^\p{Lu}[\p{L}-]{1,30}$/u.test(first)) {
			present.set(first, reads ?? present.get(first) ?? null);
		}
	}
	if (present.size === 0) return text;
	return text.replace(/(?<![\p{L}-])\p{Lu}[\p{L}-]+/gu, (word) => {
		if (present.has(word)) return word;
		const heard = plain(word);
		const same = [...present].filter(([name, reads]) => {
			const theirs = plain(name);
			if (theirs === heard) return true;
			if (Math.min(name.length, word.length) < SHORTEST_SOUND) return false;
			// « Martine » is not Martin from Lyon; said in French, she is Martin from Bern
			const foreign = spoken === 'fr' && reads !== null && reads !== 'fr';
			return (
				sound(theirs) === sound(heard) ||
				(foreign && sound(notFrench(theirs)) === sound(notFrench(heard)))
			);
		});
		return same.length === 1 ? same[0][0] : word;
	});
}
