// //// Neoffice — added file (no upstream equivalent)
// A stand-in for the voice (../speech.ts), on a real socket.

import type { Buffer } from 'node:buffer';
import type { AddressInfo } from 'node:net';

// `ws` comes with socket.io
const { WebSocketServer } = require('ws') as {
	WebSocketServer: new (options: {
		port: number;
		host: string;
	}) => {
		on(event: 'connection', then: (socket: FakeSocket) => void): void;
		on(event: 'listening', then: () => void): void;
		address(): AddressInfo;
		close(): void;
	};
};
interface FakeSocket {
	on(event: 'message', then: (data: Buffer) => void): void;
	on(event: 'close', then: () => void): void;
	send(data: Buffer): void;
	close(code?: number): void;
}

export async function voiceAt(
	behaves: (socket: FakeSocket, asked: unknown) => void,
): Promise<{ url: string; close: () => void }> {
	const server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
	server.on('connection', (socket) =>
		socket.on('message', (data) => behaves(socket, JSON.parse(String(data)))),
	);
	await new Promise<void>((resolve) => server.on('listening', resolve));
	return {
		url: `ws://127.0.0.1:${server.address().port}/say`,
		close: () => server.close(),
	};
}
