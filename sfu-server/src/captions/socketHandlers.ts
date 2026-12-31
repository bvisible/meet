// //// Neoffice — added file (no upstream equivalent)
// Live captions: the socket events. The names `stt:toggle` and `stt:segment`
// are upstream's (its client already speaks them); the others are ours. Each
// one is answered with `{ success: true, ...view }` or
// `{ success: false, error: <code> }`; the codes are in CaptionsError.
//
//   stt:get_state  {}                    where things stand (late joiner, reload)
//   stt:toggle     {enabled, language, hears?}
//                                        I read captions, in this language, or not;
//                                        with `hears`, I also hear them said
//   stt:voice      {allowed, session?, spokenBy?}
//                                        my own voice may be read, or not; with
//                                        `session`, an earlier yes given again;
//                                        `spokenBy`, the voice that speaks for me
//
// Pushed: `stt:state` to the room, `stt:segment` to each reader, `stt:speech` to
// each one who hears.

import type { Socket } from 'socket.io';
import { loggers } from '../utils/logger';
import { isCaptionLanguage } from './boxClient';
import {
	type CaptionsContext,
	CaptionsError,
	type CaptionsManager,
	ORIGINAL,
	type ReadingLanguage,
} from './CaptionsManager';
import { isSpokenBy } from './speech';

const log = loggers.captions;

const EVENTS_PER_MINUTE = 30;

type Callback = (response: Record<string, unknown>) => void;

function contextOf(socket: Socket): CaptionsContext {
	if (socket.scope !== 'full') throw new CaptionsError('not_allowed');
	if (!socket.roomId || socket.roomId !== socket.meetingId) {
		throw new CaptionsError('not_in_room');
	}
	return {
		socketId: socket.id,
		participantId: socket.userId,
		name: socket.userName,
		roomId: socket.meetingId,
		e2eeRequired: socket.e2eeRequired === true,
	};
}

function languageOf(value: unknown): ReadingLanguage | null {
	if (value === ORIGINAL || isCaptionLanguage(value)) return value;
	return null;
}

export function registerCaptionsSocketHandlers(
	socket: Socket,
	manager: CaptionsManager,
): void {
	let windowStart = Date.now();
	let count = 0;

	const handle = (
		event: string,
		work: (ctx: CaptionsContext, data: Record<string, unknown>) => object,
	): void => {
		socket.on(event, (data: unknown, callback?: Callback) => {
			const reply: Callback =
				typeof callback === 'function' ? callback : () => undefined;
			try {
				const now = Date.now();
				if (now - windowStart > 60_000) {
					windowStart = now;
					count = 0;
				}
				if (++count > EVENTS_PER_MINUTE) {
					throw new CaptionsError('rate_limited');
				}
				const payload =
					data && typeof data === 'object'
						? (data as Record<string, unknown>)
						: {};
				reply({ success: true, ...work(contextOf(socket), payload) });
			} catch (error) {
				if (error instanceof CaptionsError) {
					log.debug('%s refused: %s', event, error.code);
					reply({ success: false, error: error.code });
				} else {
					log.error('%s failed: %s', event, (error as Error).message);
					reply({ success: false, error: 'internal_error' });
				}
			}
		});
	};

	handle('stt:get_state', (ctx) => manager.getState(ctx));
	handle('stt:toggle', (ctx, data) =>
		manager.toggle(
			ctx,
			data.enabled === true,
			languageOf(data.language),
			data.hears === true,
		),
	);
	handle('stt:voice', (ctx, data) =>
		manager.setVoice(
			ctx,
			data.allowed === true,
			typeof data.session === 'string' ? data.session : null,
			isSpokenBy(data.spokenBy) ? data.spokenBy : null,
		),
	);

	// these two events have their own handlers elsewhere: only the captions here
	socket.on('leave_room', () => manager.forgetSocket(socket.id));
	socket.on('disconnect', () => manager.forgetSocket(socket.id));
}
