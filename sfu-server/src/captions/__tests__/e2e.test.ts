// //// Neoffice — added file (no upstream equivalent)
// The whole path, for real: socket.io clients, the SFU's own handlers, a real
// mediasoup worker, RTP over UDP, real Opus. Only the engines are a stand-in:
// a small HTTP server that listens to the pitch it is given, so that a caption
// tells whose voice arrived there.

import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import dgram from 'node:dgram';
import { createServer, type Server as HttpServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import * as jwt from 'jsonwebtoken';
import { Server } from 'socket.io';
import { io as connect, type Socket } from 'socket.io-client';
import { SECRET } from '../../seance/__tests__/fixtures';
import {
	decodePcm,
	ffmpegAvailable,
	realOpusPackets,
	rtpPacket,
	toneFrequency,
} from '../../seance/__tests__/helpers';
import { put } from './translation';
import { voiceAt } from './voice';

const TENANT = 'captions.example';
const MEETING = 'captions-room-1';
const ANA_PITCH = 330;
const BEN_PITCH = 880;

const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** As long as it takes on a busy machine, and no longer. */
const until = async (true_: () => boolean, most = 8000) => {
	for (let waited = 0; !true_() && waited < most; waited += 50) await tick(50);
};

interface Segment {
	participantId: string;
	participantName: string;
	text: string;
	isFinal: boolean;
	timestamp: string;
}
interface Person {
	socket: Socket;
	finals: Segment[];
	speech: Array<{ participantId: string; audio: Buffer; last: boolean }>;
	states: Array<Record<string, unknown>>;
	speak(packets: Buffer[]): Promise<void>;
}

const clients: Socket[] = [];
const udp: dgram.Socket[] = [];
const heardPitches: number[] = [];
const askedVoice: unknown[] = [];
let voice: { url: string; close: () => void };
let engines: HttpServer;
let http: HttpServer;
let port = 0;
let stop: () => Promise<void>;

function ack(
	socket: Socket,
	event: string,
	data: unknown,
): Promise<Record<string, unknown>> {
	return new Promise((resolve, reject) => {
		const timer = setTimeout(
			() => reject(new Error(`no answer to ${event}`)),
			8000,
		);
		socket.emit(event, data, (response: Record<string, unknown>) => {
			clearTimeout(timer);
			resolve(response);
		});
	});
}

/** The Ogg file inside a multipart body. */
function oggOf(body: Buffer): Buffer {
	const start = body.indexOf('OggS');
	return body.subarray(start, body.lastIndexOf('\r\n--'));
}

async function startEngines(): Promise<string> {
	engines = createServer((request, response) => {
		const chunks: Buffer[] = [];
		request.on('data', (chunk: Buffer) => chunks.push(chunk));
		request.on('end', () => {
			const body = Buffer.concat(chunks);
			let answer: unknown;
			if (request.url === '/v1/audio/transcriptions') {
				const pcm = decodePcm(oggOf(body));
				// the middle of the phrase, away from the silence around it
				const pitch = toneFrequency(
					pcm,
					Math.floor(pcm.length * 0.45),
					Math.floor(pcm.length * 0.6),
				);
				heardPitches.push(pitch);
				answer = { text: pitch < 600 ? 'la voix de Ana' : 'la voix de Ben' };
			} else {
				const { messages } = JSON.parse(body.toString('utf8'));
				const german = messages[0].content.includes('a meeting in German');
				answer = {
					choices: [
						{
							message: {
								content: put(german ? 'de' : 'en', messages.at(-1).content),
							},
						},
					],
				};
			}
			response.writeHead(200, { 'Content-Type': 'application/json' });
			response.end(JSON.stringify(answer));
		});
	});
	await new Promise<void>((resolve) =>
		engines.listen(0, '127.0.0.1', () => resolve()),
	);
	return `http://127.0.0.1:${(engines.address() as AddressInfo).port}`;
}

async function join(
	userId: string,
	name: string,
	claims: Record<string, unknown> = {},
): Promise<Person> {
	const now = Math.floor(Date.now() / 1000);
	const token = jwt.sign(
		{
			user_id: userId,
			user_name: name,
			meeting_id: MEETING,
			tenant: TENANT,
			scope: 'full',
			is_host: false,
			iat: now,
			exp: now + 3600,
			...claims,
		},
		SECRET,
		{ algorithm: 'HS256' },
	);
	const socket = connect(`http://127.0.0.1:${port}`, {
		auth: { token },
		transports: ['websocket'],
		reconnection: false,
	});
	clients.push(socket);
	await new Promise<void>((resolve, reject) => {
		socket.once('connect', () => resolve());
		socket.once('connect_error', reject);
	});
	const finals: Segment[] = [];
	const states: Array<Record<string, unknown>> = [];
	socket.on('stt:segment', ({ segment }: { segment: Segment }) => {
		if (segment.isFinal && segment.text) finals.push(segment);
	});
	socket.on('stt:state', (state) => states.push(state));
	const speech: Person['speech'] = [];
	socket.on('stt:speech', (piece) => speech.push(piece));
	const joined = await ack(socket, 'join_room', {
		roomId: claims.meeting_id ?? MEETING,
		userData: { name, userId, is_guest: false },
		mediaState: { audio_enabled: true, video_enabled: false },
	});
	assert.equal(joined.success, true, String(joined.error));

	const transport = await ack(socket, 'create_plain_transport', {});
	const ssrc = 1000 + Math.floor(Math.random() * 1_000_000);
	const producer = await ack(socket, 'create_producer', {
		transportId: transport.id,
		kind: 'audio',
		rtpParameters: {
			codecs: [
				{
					mimeType: 'audio/opus',
					payloadType: 111,
					clockRate: 48000,
					channels: 2,
					parameters: { useinbandfec: 1 },
				},
			],
			encodings: [{ ssrc }],
			headerExtensions: [
				{ uri: 'urn:ietf:params:rtp-hdrext:ssrc-audio-level', id: 1 },
			],
		},
		appData: {},
	});
	assert.equal(producer.success, true, String(producer.error));

	const sender = dgram.createSocket('udp4');
	udp.push(sender);
	let sequence = 1;
	return {
		socket,
		finals,
		speech,
		states,
		async speak(packets) {
			const started = Date.now();
			for (let i = 0; i < packets.length; i++) {
				const wait = started + i * 20 - Date.now();
				if (wait > 0) await tick(wait);
				const packet = rtpPacket({
					sequence,
					timestamp: sequence * 960,
					payload: packets[i],
					ssrc,
					level: { value: 25, voice: true, id: 1 },
				});
				sequence++;
				await new Promise<void>((resolve) =>
					sender.send(packet, transport.port as number, '127.0.0.1', () =>
						resolve(),
					),
				);
			}
			// then nothing at all, as a muted microphone: the clock ends the phrase
		},
	};
}

describe('live captions, end to end', {
	skip: !ffmpegAvailable() && 'ffmpeg is not installed',
}, () => {
	let ana: Person;
	let ben: Person;
	let cleo: Person;

	before(async () => {
		process.env.NODE_ENV = 'development'; // PlainTransport, no rate limits
		process.env.JWT_SECRET = SECRET;
		process.env.WEBRTC_LISTEN_IP = '127.0.0.1';
		process.env.WEBRTC_ANNOUNCED_IP = '127.0.0.1';
		process.env.MEDIASOUP_NUM_WORKERS = '1';
		process.env.RTC_MIN_PORT = '42000';
		process.env.RTC_MAX_PORT = '42999';
		process.env.SFU_LOG_LEVEL = 'error';
		const url = await startEngines();
		voice = await voiceAt((socket, asked) => {
			askedVoice.push(asked);
			socket.send(Buffer.from([1, 2, 3, 4]));
			socket.close(1000);
		});

		// loaded only now: the mediasoup configuration reads the environment at import
		const { MediasoupManager } = await import(
			'../../mediasoup/MediasoupManager'
		);
		const { AuthManager } = await import('../../server/AuthManager');
		const { RouteManager } = await import('../../server/RouteManager');
		const { SocketHandlerManager } = await import(
			'../../server/SocketHandlerManager'
		);
		const { mediaFacadeOf } = await import('../../seance/mediaAdapter');
		const { CaptionsManager } = await import('../CaptionsManager');
		const { BoxClient } = await import('../boxClient');
		const { loadCaptionsConfig } = await import('../config');

		const app = express();
		http = createServer(app);
		const io = new Server(http, { transports: ['websocket'] });
		const mediasoup = new MediasoupManager();
		await mediasoup.init();
		const config = loadCaptionsConfig({
			CAPTIONS_STT_URL: url,
			CAPTIONS_LLM_URL: url,
			CAPTIONS_SPEAK_URL: voice.url,
		});
		assert.ok(config);
		const captions = new CaptionsManager({
			engines: new BoxClient(config),
			media: mediaFacadeOf(mediasoup),
		});
		new RouteManager(app, mediasoup, null, captions).setupRoutes();
		new SocketHandlerManager(
			io,
			mediasoup,
			new AuthManager(SECRET),
			null,
			captions,
		).setupSocketHandlers();
		await new Promise<void>((resolve) =>
			http.listen(0, '127.0.0.1', () => resolve()),
		);
		port = (http.address() as AddressInfo).port;
		stop = async () => {
			captions.shutdown();
			await mediasoup.cleanup();
			await io.close();
		};

		ana = await join('ana@captions.example', 'Ana Rossi');
		ben = await join('ben@captions.example', 'Ben Weber');
		cleo = await join('cleo@captions.example', 'Cléo Favre');
	});

	after(async () => {
		for (const client of clients) client.disconnect();
		for (const socket of udp) socket.close();
		await stop?.();
		engines?.close();
		voice?.close();
	});

	it('announces what it can do', async () => {
		const health = (await (
			await fetch(`http://127.0.0.1:${port}/health`)
		).json()) as { features: Record<string, boolean> };
		assert.deepEqual(health.features, { seance: false, captions: true });
	});

	it('answers an older client with a refusal, not with silence', async () => {
		const answer = await ack(cleo.socket, 'stt:toggle', { enabled: true });
		assert.deepEqual(answer, { success: false, error: 'language_required' });
	});

	it('refuses an end-to-end encrypted room', async () => {
		const secret = await join('dan@captions.example', 'Dan', {
			meeting_id: 'captions-room-e2ee',
			e2ee_required: true,
		});
		const answer = await ack(secret.socket, 'stt:toggle', {
			enabled: true,
			language: 'de',
		});
		assert.deepEqual(answer, { success: false, error: 'e2ee_room' });
	});

	it('reads the voice of who agreed, translated for each reader, and no other', async () => {
		const on = await ack(cleo.socket, 'stt:toggle', {
			enabled: true,
			language: 'de',
			hears: true,
		});
		assert.equal(on.success, true, String(on.error));
		assert.equal(on.voice, 'unanswered');
		assert.equal(on.hears, true);
		await ack(ben.socket, 'stt:toggle', { enabled: true, language: 'en' });
		const yes = await ack(ana.socket, 'stt:voice', {
			allowed: true,
			spokenBy: 'man',
		});
		assert.deepEqual(yes.voices, ['ana@captions.example']);
		// Made before anybody speaks: ffmpeg holds this whole process while it runs.
		const [anaSays, benSays] = [ANA_PITCH, BEN_PITCH].map((pitch) =>
			realOpusPackets(1.4, pitch),
		);
		// The sentence during which Ana says yes is not read: it takes a silence of
		// 200 ms to know that it is over (OPENING_PAUSE_MS).
		await tick(700);
		assert.equal(ben.states.at(-1)?.startedBy, 'Cléo Favre');

		// both speak; only Ana agreed
		await Promise.all([ana.speak(anaSays), ben.speak(benSays)]);
		await until(() => cleo.speech.length > 1 && ben.finals.length > 0);
		await tick(300); // for what should not come

		assert.deepEqual(
			cleo.finals.map((s) => [s.participantName, s.text]),
			[['Ana Rossi', put('de', 'la voix de Ana')]],
		);
		assert.deepEqual(
			ben.finals.map((s) => s.text),
			[put('en', 'la voix de Ana')],
		);
		assert.deepEqual(ana.finals, [], 'Ana did not ask to read');
		assert.deepEqual(askedVoice, [
			{ text: put('de', 'la voix de Ana'), voice: 'man', language: 'de' },
		]);
		assert.deepEqual(
			cleo.speech.map((s) => [s.participantId, [...s.audio], s.last]),
			[
				['ana@captions.example', [1, 2, 3, 4], false],
				['ana@captions.example', [], true],
			],
		);
		assert.deepEqual(ben.speech, [], 'Ben asked to read only');
		assert.equal(heardPitches.length, 1, 'a second voice reached the engine');
		assert.ok(Math.abs(heardPitches[0] - ANA_PITCH) < 25, `${heardPitches[0]}`);
	});

	it('stops when the person takes the yes back', async () => {
		const before = heardPitches.length;
		const no = await ack(ana.socket, 'stt:voice', { allowed: false });
		assert.equal(no.voice, 'refused');
		await ana.speak(realOpusPackets(1, ANA_PITCH));
		await tick(1200);
		assert.equal(heardPitches.length, before);
	});

	it('stops when the last reader leaves the call', async () => {
		await ack(ana.socket, 'stt:voice', { allowed: true });
		await ack(ben.socket, 'stt:toggle', { enabled: false });
		cleo.socket.disconnect();
		await tick(200);
		assert.equal(ana.states.at(-1)?.active, false);
		const before = heardPitches.length;
		await ana.speak(realOpusPackets(1, ANA_PITCH));
		await tick(1200);
		assert.equal(heardPitches.length, before);
	});
});
