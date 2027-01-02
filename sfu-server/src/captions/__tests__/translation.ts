// //// Neoffice — added file (no upstream equivalent)
// A stand-in for a translation: none of its words is a word of the phrase.

import type { CaptionLanguage } from '../boxClient';

export const put = (language: CaptionLanguage, text: string): string =>
	`[${language}] ${text.replace(/\p{L}+/gu, (word) => word + language)}`;
