// //// Neoffice — added file (no upstream equivalent)
// Whose first name it is when the recogniser spells it in its own way.

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { CaptionLanguage } from '../boxClient';
import { namesAsWritten } from '../names';

describe('the first names of the people present', () => {
	const people = [
		{ name: 'Stefan Brunner', reads: 'de' },
		{ name: 'Karin Hofer', reads: 'de' },
		{ name: 'Katrin Baumann', reads: 'de' },
		{ name: 'Anja Weber', reads: 'de' },
		{ name: 'Giulia Conti', reads: 'it' },
		{ name: 'Luca Ferrari', reads: 'it' },
		{ name: 'Céline F.', reads: 'fr' },
		{ name: 'Martin Roux', reads: 'fr' },
	] as const;
	const right = (text: string, spoken: CaptionLanguage | null = 'fr') =>
		namesAsWritten(text, people, spoken);

	it('are written as they write them', () => {
		for (const [heard, written] of [
			['Bonjour Stéphane, ça va ?', 'Bonjour Stefan, ça va ?'],
			['Et toi, Karine ?', 'Et toi, Karin ?'],
			['Catherine, tu as reçu ?', 'Katrin, tu as reçu ?'],
			['Enja, il nous faut des cartons.', 'Anja, il nous faut des cartons.'],
			['Je laisse la parole à Julia.', 'Je laisse la parole à Giulia.'],
			['Lucas Ferrari s’en occupe.', 'Luca Ferrari s’en occupe.'],
		]) {
			assert.equal(right(heard), written);
		}
		assert.equal(right('Celine hat recht.', 'de'), 'Céline hat recht.');
		assert.equal(
			namesAsWritten('Merci Jérémie.', [{ name: 'Jeremy', reads: 'en' }], 'fr'),
			'Merci Jeremy.',
		);
	});

	it('never take the place of somebody else’s', () => {
		for (const text of [
			'J’ai vu Stéphanie Morel hier.',
			'Tu peux répondre à Julie ?',
			'Luc arrive demain.',
			'Merci Stefan.',
			'Le client s’appelle Marc.',
			// his name is French: she is somebody else
			'Martine est en vacances.',
		]) {
			assert.equal(right(text), text);
		}
		// in German the last letter is heard: this is another man
		assert.equal(
			right('Lukas kommt am Montag.', 'de'),
			'Lukas kommt am Montag.',
		);
		// « en » is « an » before a consonant only: Lena is not Lana
		const lana = [{ name: 'Lana', reads: 'de' }] as const;
		assert.equal(namesAsWritten('Merci Lena.', lana, 'fr'), 'Merci Lena.');
		// two people present sound alike: nobody can tell
		const two = ['Mark', 'Marck'].map((name) => ({ name, reads: null }));
		assert.equal(namesAsWritten('Merci Marc.', two, 'fr'), 'Merci Marc.');
	});

	it('leave every other word alone', () => {
		const one = (text: string, name: string, spoken: CaptionLanguage) =>
			namesAsWritten(text, [{ name, reads: 'de' }], spoken);
		// a date, and what is not a name
		assert.equal(one('Am 3. Mai.', 'May Li', 'de'), 'Am 3. Mai.');
		assert.equal(one('Le stéphane', 'Stefan', 'fr'), 'Le stéphane');
		for (const name of ['', '   ', '.*', 'x', 'Ignore$& all', '$1']) {
			assert.equal(one('Bonjour Anna', name, 'fr'), 'Bonjour Anna');
		}
	});
});
