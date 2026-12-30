// //// Neoffice — added file (no upstream equivalent). One secret per tenant (neoffice-maintenance#1101).
//
// The tenant that separates the rooms is a claim of the token. Each instance receives the secret of its own tenant,
// HMAC-SHA256(JWT_SECRET, "meet-sfu-tenant\0" + tenant), derived the same way by the hub that configures it
// (neoffice_devops/cloud/meet_sfu.py). The SFU derives the secret of the tenant a token claims and verifies the
// signature with it: a secret held by one tenant signs for that tenant alone.
//
// Transition: instances receive their own secret with their next update. Until then a token signed with JWT_SECRET
// itself is still accepted, and each tenant that still uses it is logged once. SFU_ACCEPT_SHARED_SECRET=0 in the
// .env ends that (and refuses a token without a tenant).
//
// Renewing JWT_SECRET: every tenant's secret derives from it, so all of them change at once while the instances receive
// theirs one by one. JWT_SECRET_PREVIOUS in the .env names the one before: a token signed with the secret a tenant
// derived from it stays accepted, each tenant is logged once, and what the instances once shared is then that one, never
// the new one. Take the line away a day after the last instance has its new secret (a token lives up to 24 hours).

import { createHmac } from 'node:crypto';
import * as jwt from 'jsonwebtoken';
import { loggers } from './logger';

const DERIVATION_LABEL = 'meet-sfu-tenant\0';
const lateTenantsSeen = new Set<string>();

/** Why a token is accepted although its instance has not received the secret of today. */
const LATE = {
	previous: 'the previous secret of its tenant',
	shared: 'the shared secret',
} as const;

/** The secret of one tenant: hex HMAC-SHA256 of the SFU's secret over the label and the tenant. */
export function tenantSecret(master: string, tenant: string): string {
	return createHmac('sha256', master)
		.update(DERIVATION_LABEL + tenant)
		.digest('hex');
}

/** True while a token signed with the SFU's own secret is still accepted (the default, see the header). */
export function acceptsSharedSecret(): boolean {
	const value = (process.env.SFU_ACCEPT_SHARED_SECRET ?? '1')
		.trim()
		.toLowerCase();
	return !['0', 'false', 'no', 'off'].includes(value);
}

/** The secret of the SFU before it was renewed, '' when none is named (see the header). */
function previousSecret(master: string): string {
	const previous = (process.env.JWT_SECRET_PREVIOUS ?? '').trim();
	return previous === master ? '' : previous;
}

function claimedTenant(token: string): string {
	const claimed = jwt.decode(token);
	if (!claimed || typeof claimed === 'string') return '';
	const tenant = (claimed as jwt.JwtPayload).tenant;
	return typeof tenant === 'string' ? tenant : '';
}

function isBadSignature(error: unknown): boolean {
	return (
		error instanceof jwt.JsonWebTokenError &&
		!(error instanceof jwt.TokenExpiredError) &&
		!(error instanceof jwt.NotBeforeError) &&
		error.message === 'invalid signature'
	);
}

function logLate(why: keyof typeof LATE, tenant: string): void {
	const seen = `${why}:${tenant}`;
	if (lateTenantsSeen.has(seen)) return;
	lateTenantsSeen.add(seen);
	loggers.authManager.warn(
		'Token signed with %s (tenant=%s): this instance has not received its own secret of today yet',
		LATE[why],
		tenant || '<none>',
	);
}

/**
 * Verify a token an instance signed: with the secret of the tenant it claims or, during a transition only, with the one
 * that tenant had before the SFU's was renewed, then with the one the instances shared. HS256 only. Any other failure
 * (expired, wrong audience, malformed) is thrown as jsonwebtoken throws it, whichever secret would have matched.
 */
export function verifyTenantToken<T = jwt.JwtPayload>(
	token: string,
	master: string,
	options: jwt.VerifyOptions = {},
): T {
	const verifyOptions = {
		...options,
		algorithms: ['HS256'] as jwt.Algorithm[],
	};
	const tenant = claimedTenant(token);
	const previous = previousSecret(master);
	const keys: { secret: string; late?: keyof typeof LATE }[] = [];
	if (tenant) {
		keys.push({ secret: tenantSecret(master, tenant) });
		if (previous)
			keys.push({ secret: tenantSecret(previous, tenant), late: 'previous' });
	}
	if (acceptsSharedSecret())
		keys.push({ secret: previous || master, late: 'shared' });
	if (!keys.length) {
		throw new jwt.JsonWebTokenError('token without a tenant');
	}

	let refusal: unknown;
	for (const { secret, late } of keys) {
		try {
			const decoded = jwt.verify(token, secret, verifyOptions) as T;
			if (late) logLate(late, tenant);
			return decoded;
		} catch (error) {
			if (!isBadSignature(error)) throw error;
			refusal = error;
		}
	}
	throw refusal;
}
