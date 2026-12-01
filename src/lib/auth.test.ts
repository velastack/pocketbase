import { describe, it, expect, vi } from 'vitest';
import { isHttpError } from '@sveltejs/kit';
import { SvelteKitAuthStore } from 'pocketbase-sveltekit';

// `$app/server` exists only under SvelteKit's Vite plugin: see
// entry-points.test.ts. This is its `getRequestEvent`, for the one request a
// test sets up.
let current: { locals: Record<string, unknown> };
vi.mock('$app/server', () => ({ getRequestEvent: () => current }));

const { requireUser } = await import('./auth.js');

const makeToken = (expiresInSeconds: number) => {
	const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
	return `${encode({ alg: 'HS256' })}.${encode({ id: 'u1', type: 'auth', exp })}.signature`;
};

const record = { id: 'u1', collectionId: '_pb_users_auth_', collectionName: 'users' };

/** A request whose `locals.pb` holds `token` and `user`, as the hook leaves it. */
const request = (token: string, user: typeof record | null) => {
	const authStore = new SvelteKitAuthStore();
	authStore.save(token, user);
	current = { locals: { pb: { authStore } } };
};

/** The status `requireUser()` throws, or null when it returns. */
const refusal = () => {
	try {
		requireUser();
		return null;
	} catch (e) {
		if (!isHttpError(e)) throw e;
		return e.status;
	}
};

describe('requireUser', () => {
	it('returns the user of a signed-in request', () => {
		request(makeToken(60 * 60), record);

		expect(requireUser()).toEqual(record);
	});

	it.each([
		['there is no session', '', null],
		['the token has expired', makeToken(-60), record],
		['the token is not a token', 'garbage', record],
		// what the hook leaves when PocketBase turned the session down, or could
		// not be asked
		['the store was cleared', '', null],
		['there is a token and no record', makeToken(60 * 60), null]
	])('throws a 401 when %s', (_name, token, user) => {
		request(token, user);

		expect(refusal()).toBe(401);
	});

	it('throws a 401, not a TypeError, when the hook is not installed', () => {
		current = { locals: {} };

		expect(refusal()).toBe(401);
	});
});
