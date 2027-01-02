// //// Neoffice — added file (no upstream equivalent)
// What is really sent to the two engines, against a small HTTP server.

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import { BoxClient, isCaptionLanguage } from '../boxClient';
import { loadCaptionsConfig } from '../config';

interface Seen {
	path: string;
	authorization: string | undefined;
	type: string;
	body: Buffer;
}

let server: Server;
let base = '';
let seen: Seen[] = [];
let answer: { status: number; body: unknown } = { status: 200, body: {} };

before(async () => {
	server = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => {
			seen.push({
				path: request.url ?? '',
				authorization: request.headers.authorization,
				type: request.headers['content-type'] ?? '',
				body: Buffer.concat(chunks),
			});
			response.writeHead(answer.status, {
				'Content-Type': 'application/json',
			});
			response.end(JSON.stringify(answer.body));
		});
	});
	await new Promise<void>((resolve) =>
		server.listen(0, '127.0.0.1', () => resolve()),
	);
	base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const client = () =>
	new BoxClient({
		sttUrl: base,
		sttKey: 'ear-key',
		llmUrl: base,
		llmKey: 'model-key',
		llmModel: 'nora',
		speakUrl: null,
	});

describe('the calls to the engines', () => {
	it('sends the Ogg phrase as it is and lets the engine find the language', async () => {
		seen = [];
		answer = { status: 200, body: { text: '  Guten Tag  ' } };
		const audio = Buffer.from('OggS-not-really\0\xff', 'latin1');
		assert.equal(await client().transcribe(audio), 'Guten Tag');
		assert.equal(seen[0].path, '/v1/audio/transcriptions');
		assert.equal(seen[0].authorization, 'Bearer ear-key');
		assert.match(seen[0].type, /^multipart\/form-data/);
		assert.ok(seen[0].body.includes(audio), 'the audio was changed on the way');
		assert.match(
			seen[0].body.toString('latin1'),
			/name="language"\r\n\r\nauto/,
		);
	});

	it('asks for a translation without reasoning, behind the assistant', async () => {
		seen = [];
		answer = {
			status: 200,
			body: { choices: [{ message: { content: ' Guten Tag ' } }] },
		};
		assert.equal(await client().translate('Bonjour', 'de'), 'Guten Tag');
		const body = JSON.parse(seen[0].body.toString('utf8'));
		assert.equal(seen[0].authorization, 'Bearer model-key');
		assert.equal(body.model, 'nora');
		assert.equal(body.priority, 1);
		assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false });
		// what was said stays apart from what we ask
		assert.deepEqual(body.messages.at(-1), {
			role: 'user',
			content: 'Bonjour',
		});
		assert.ok(!body.messages[0].content.includes('Bonjour'));
		// after two examples of what is wanted, answered in German
		assert.deepEqual(
			body.messages.map((message: { role: string }) => message.role),
			['system', 'user', 'assistant', 'user', 'assistant', 'user'],
		);
		assert.match(body.messages[2].content, /Guten Tag/);
	});

	it('shows the half before and its translation when a sentence was cut in two', async () => {
		seen = [];
		answer = {
			status: 200,
			body: { choices: [{ message: { content: 'und dann den Code.' } }] },
		};
		await client().translate('Et ensuite le code.', 'de', [
			'On doit recevoir un SMS.',
			'Man muss eine SMS bekommen…',
		]);
		const { messages } = JSON.parse(seen[0].body.toString('utf8'));
		// last of the exchanges, and without the full stop that the ear puts
		// everywhere: the sentence goes on
		assert.deepEqual(messages.slice(-3), [
			{ role: 'user', content: 'On doit recevoir un SMS' },
			{ role: 'assistant', content: 'Man muss eine SMS bekommen' },
			{ role: 'user', content: 'Et ensuite le code.' },
		]);
		assert.equal(messages.length, 8);
	});

	it('names both languages when the phrase came back untranslated', async () => {
		seen = [];
		answer = {
			status: 200,
			body: { choices: [{ message: { content: 'Je voudrais retirer.' } }] },
		};
		assert.equal(
			await client().translate('Vorrei prelevare.', 'fr', undefined, 'it'),
			'Je voudrais retirer.',
		);
		const { messages } = JSON.parse(seen[0].body.toString('utf8'));
		// not « repeat it unchanged » any more: that is what it did
		assert.match(
			messages[0].content,
			/It was said in Italian: write it in French/,
		);
		assert.ok(!messages[0].content.includes('unchanged'));
		assert.deepEqual(messages.at(-1), {
			role: 'user',
			content: 'Italian: Vorrei prelevare.\nFrench:',
		});
		// and both examples are said in Italian: with a German one, it came back
		// once more now and then
		assert.deepEqual(
			messages
				.slice(1, 3)
				.map((message: { content: string }) => message.content),
			[
				'Italian: Buongiorno a tutti, cominciamo?\nFrench:',
				'Bonjour à tous, on commence ?',
			],
		);
		assert.equal(messages.length, 6);
		assert.ok(!JSON.stringify(messages).includes('Guten Tag'));
	});

	it('gives a phrase once when the model says it twice', async () => {
		const once = 'La mando lunedì, pagabile entro 30 giorni.';
		for (const content of [
			`${once}[/THINK]${once}`,
			`[THINK]hmm[/THINK] ${once}`,
			`${once}</think>`,
			`${once}${once}`,
			`${once} ${once}`,
		]) {
			answer = {
				status: 200,
				body: { choices: [{ message: { content } }] },
			};
			assert.equal(await client().translate('x', 'it'), once, content);
		}
		// what the person repeated stays repeated
		answer = {
			status: 200,
			body: { choices: [{ message: { content: 'No no' } }] },
		};
		assert.equal(await client().translate('Non non', 'it'), 'No no');
		answer = {
			status: 200,
			body: { choices: [{ message: { content: '[/THINK]' } }] },
		};
		await assert.rejects(client().translate('x', 'it'), /empty/);
	});

	it('never takes a translation that did not end by itself', async () => {
		seen = [];
		const said = 'Je n’ai toujours pas de code.';
		answer = {
			status: 200,
			body: {
				choices: [
					{
						finish_reason: 'length',
						message: { content: 'Ma, no, no, no, no, no, no' },
					},
				],
			},
		};
		await assert.rejects(client().translate(said, 'it'), /did not end/);
		// room for a longer language, and no more: a loop is cut short
		const body = JSON.parse(seen[0].body.toString('utf8'));
		assert.ok(body.max_tokens >= said.length / 2);
		assert.ok(body.max_tokens <= said.length + 32);
	});

	it('fails out loud on a refusal and on an empty translation', async () => {
		answer = { status: 502, body: {} };
		await assert.rejects(client().transcribe(Buffer.from('x')), /502/);
		await assert.rejects(client().translate('x', 'fr'), /502/);
		answer = { status: 200, body: { choices: [{ message: {} }] } };
		await assert.rejects(client().translate('x', 'fr'), /empty/);
	});
});

describe('the addresses of the engines', () => {
	it('are both needed', () => {
		assert.equal(loadCaptionsConfig({}), null);
		assert.equal(loadCaptionsConfig({ CAPTIONS_STT_URL: 'http://a' }), null);
		assert.equal(
			loadCaptionsConfig({
				CAPTIONS_STT_URL: 'http://a',
				CAPTIONS_LLM_URL: 'nope',
			}),
			null,
		);
		assert.deepEqual(
			loadCaptionsConfig({
				CAPTIONS_STT_URL: 'http://a/',
				CAPTIONS_LLM_URL: 'https://b',
			}),
			{
				sttUrl: 'http://a',
				sttKey: '',
				llmUrl: 'https://b',
				llmKey: '',
				llmModel: 'nora',
				speakUrl: null,
			},
		);
	});

	it('knows only its six languages', () => {
		assert.ok(isCaptionLanguage('de'));
		for (const value of ['xx', 'toString', '', null, 3, 'original']) {
			assert.ok(!isCaptionLanguage(value), String(value));
		}
	});
});
