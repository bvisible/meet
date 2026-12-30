// //// Neoffice — added file (no upstream equivalent)
// One secret per tenant (neoffice-maintenance#1101): a secret held by one instance signs for its own tenant only.
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import * as jwt from 'jsonwebtoken';
import { AuthManager } from '../../server/AuthManager';
import {
	acceptsSharedSecret,
	tenantSecret,
	verifyTenantToken,
} from '../../utils/tenantSecret';
import { START_TOKEN_TYPE, verifyStartToken } from '../tokens';

const MASTER = 'the-secret-of-the-sfu';
const RENEWED = 'the-renewed-secret-of-the-sfu';
const A = 'client-a.example';
const B = 'client-b.example';

function connection(tenant: string | undefined, secret: string, extra = {}) {
	const claims: Record<string, unknown> = {
		meeting_id: 'abc-defg-hij',
		user_id: 'someone@client.example',
		user_name: 'Someone',
		scope: 'full',
		...extra,
	};
	if (tenant !== undefined) claims.tenant = tenant;
	const lifetime = 'exp' in extra ? {} : { expiresIn: 300 };
	return jwt.sign(claims, secret, { algorithm: 'HS256', ...lifetime });
}

function socketWith(token: string) {
	return {
		handshake: {
			auth: { token },
			query: {},
			address: '127.0.0.1',
			headers: {},
		},
	} as never;
}

afterEach(() => {
	delete process.env.SFU_ACCEPT_SHARED_SECRET;
	delete process.env.JWT_SECRET_PREVIOUS;
});

describe('the secret of a tenant', () => {
	it('is the one the hub derives (same vector as neoffice_devops/cloud/meet_sfu.py)', () => {
		assert.equal(
			tenantSecret('vector-master', 'client.example'),
			'a43603907cf0a64a784fc49c324ec674989fcb9391e3d5b24431b392a911f258',
		);
	});

	it('differs from one tenant to another and from the shared secret', () => {
		assert.notEqual(tenantSecret(MASTER, A), tenantSecret(MASTER, B));
		assert.notEqual(tenantSecret(MASTER, A), MASTER);
	});
});

describe('a connection token', () => {
	it('signed with the secret of its tenant is accepted', () => {
		const decoded = verifyTenantToken<jwt.JwtPayload>(
			connection(A, tenantSecret(MASTER, A)),
			MASTER,
		);
		assert.equal(decoded.tenant, A);
	});

	it('claiming another tenant with the secret of one is refused, even during the transition', () => {
		const forged = connection(B, tenantSecret(MASTER, A));
		assert.throws(() => verifyTenantToken(forged, MASTER), /invalid signature/);
	});

	it('signed with the shared secret is accepted during the transition only', () => {
		assert.equal(acceptsSharedSecret(), true);
		assert.equal(
			verifyTenantToken<jwt.JwtPayload>(connection(A, MASTER), MASTER).tenant,
			A,
		);
		process.env.SFU_ACCEPT_SHARED_SECRET = '0';
		assert.throws(
			() => verifyTenantToken(connection(A, MASTER), MASTER),
			/invalid signature/,
		);
	});

	it('without a tenant is refused once the transition is over', () => {
		assert.ok(verifyTenantToken(connection(undefined, MASTER), MASTER));
		process.env.SFU_ACCEPT_SHARED_SECRET = 'false';
		assert.throws(
			() => verifyTenantToken(connection(undefined, MASTER), MASTER),
			/without a tenant/,
		);
	});

	it('that has expired is not rescued by the shared secret', () => {
		const expired = connection(A, tenantSecret(MASTER, A), {
			exp: Math.floor(Date.now() / 1000) - 60,
		});
		assert.throws(
			() => verifyTenantToken(expired, MASTER),
			jwt.TokenExpiredError,
		);
	});

	it('with another algorithm is refused', () => {
		const unsigned = jwt.sign(
			{ tenant: A, meeting_id: 'x', user_id: 'y' },
			'',
			{ algorithm: 'none' },
		);
		assert.throws(() => verifyTenantToken(unsigned, MASTER));
	});

	it('opens a socket in the rooms of its tenant only', () => {
		const auth = new AuthManager(MASTER);
		const socket = socketWith(
			connection(A, tenantSecret(MASTER, A)),
		) as unknown as {
			meetingId?: string;
		};
		assert.equal(auth.authenticateSocket(socket as never), true);
		assert.equal(socket.meetingId, `${A}:abc-defg-hij`);
		assert.equal(
			auth.authenticateSocket(
				socketWith(connection(B, tenantSecret(MASTER, A))),
			),
			false,
		);
	});
});

// The secret of the SFU is renewed: JWT_SECRET is the new one, JWT_SECRET_PREVIOUS the one the instances still derive from.
describe('while the secret of the SFU is being renewed', () => {
	const verify = (token: string) =>
		verifyTenantToken<jwt.JwtPayload>(token, RENEWED);

	it('a tenant that has its new secret and one that has not yet are both accepted', () => {
		process.env.JWT_SECRET_PREVIOUS = MASTER;
		assert.equal(verify(connection(A, tenantSecret(RENEWED, A))).tenant, A);
		assert.equal(verify(connection(B, tenantSecret(MASTER, B))).tenant, B);
	});

	it('without the previous one named, only the new secret counts', () => {
		assert.throws(
			() => verify(connection(B, tenantSecret(MASTER, B))),
			/invalid signature/,
		);
	});

	it('neither secret of one tenant signs for another', () => {
		process.env.JWT_SECRET_PREVIOUS = MASTER;
		for (const master of [RENEWED, MASTER]) {
			assert.throws(
				() => verify(connection(B, tenantSecret(master, A))),
				/invalid signature/,
			);
		}
	});

	it('the secret the instances once shared is the previous one, never the new one', () => {
		process.env.JWT_SECRET_PREVIOUS = MASTER;
		assert.equal(verify(connection(A, MASTER)).tenant, A);
		assert.throws(() => verify(connection(A, RENEWED)), /invalid signature/);
		assert.throws(
			() => verify(connection(undefined, RENEWED)),
			/invalid signature/,
		);
	});

	it('the two ends are closed apart: the shared secret first, the previous one last', () => {
		process.env.JWT_SECRET_PREVIOUS = MASTER;
		process.env.SFU_ACCEPT_SHARED_SECRET = '0';
		assert.throws(() => verify(connection(A, MASTER)), /invalid signature/);
		assert.equal(verify(connection(A, tenantSecret(MASTER, A))).tenant, A);
		delete process.env.JWT_SECRET_PREVIOUS;
		assert.throws(
			() => verify(connection(A, tenantSecret(MASTER, A))),
			/invalid signature/,
		);
		assert.equal(verify(connection(A, tenantSecret(RENEWED, A))).tenant, A);
	});

	it('an empty previous secret, or the same one twice, opens nothing', () => {
		for (const nothing of ['', '   ']) {
			process.env.JWT_SECRET_PREVIOUS = nothing;
			assert.throws(
				() => verify(connection(A, tenantSecret(nothing, A))),
				/invalid signature/,
			);
			assert.throws(
				() => verify(connection(A, tenantSecret('', A))),
				/invalid signature/,
			);
		}
		process.env.JWT_SECRET_PREVIOUS = RENEWED;
		assert.throws(
			() => verify(connection(A, tenantSecret(MASTER, A))),
			/invalid signature/,
		);
	});

	it('a token that has expired is not rescued by either', () => {
		process.env.JWT_SECRET_PREVIOUS = MASTER;
		const exp = Math.floor(Date.now() / 1000) - 60;
		for (const secret of [
			tenantSecret(RENEWED, A),
			tenantSecret(MASTER, A),
			MASTER,
		]) {
			assert.throws(
				() => verify(connection(A, secret, { exp })),
				jwt.TokenExpiredError,
			);
		}
	});

	it('someone in a call keeps it when their instance changes its secret', () => {
		process.env.JWT_SECRET_PREVIOUS = MASTER;
		const auth = new AuthManager(RENEWED);
		const socket = socketWith(connection(A, tenantSecret(MASTER, A)));
		assert.equal(auth.authenticateSocket(socket), true);
		auth.ensurePresenceAccess(socket);
		auth.updateSocketToken(socket, connection(A, tenantSecret(RENEWED, A)));
		auth.ensurePresenceAccess(socket);
		auth.cleanupSocket(socket);
	});
});

describe('a séance token', () => {
	const start = (secret: string) => {
		const now = Math.floor(Date.now() / 1000);
		return jwt.sign(
			{
				aud: 'neoffice-seance',
				scope: 'seance',
				tenant: A,
				meeting_id: 'abc-defg-hij',
				seance_id: 'S-1',
				host_user_id: 'host@client.example',
				pull_key_hash: 'a'.repeat(64),
				jti: 'j-1',
				iat: now,
				exp: now + 120,
			},
			secret,
			{ algorithm: 'HS256', header: { alg: 'HS256', typ: START_TOKEN_TYPE } },
		);
	};

	it('is verified with the secret of its tenant too', () => {
		process.env.SFU_ACCEPT_SHARED_SECRET = '0';
		const claims = verifyStartToken(start(tenantSecret(MASTER, A)), MASTER);
		assert.equal(claims.tenant, A);
	});

	it('follows the renewal of the secret of the SFU as a call does', () => {
		process.env.SFU_ACCEPT_SHARED_SECRET = '0';
		const before = start(tenantSecret(MASTER, A));
		assert.throws(() => verifyStartToken(before, RENEWED));
		process.env.JWT_SECRET_PREVIOUS = MASTER;
		assert.equal(verifyStartToken(before, RENEWED).tenant, A);
	});
});
