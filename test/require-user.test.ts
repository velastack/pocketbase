import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { isHttpError } from '@sveltejs/kit';
import { handlePocketbase } from '../src/lib/middleware.js';
import { forgeToken, makeApp, makeBrowser, sessionCookie, signIn, type TestApp } from './app.js';
import { createUser, startPocketbase, SUPERUSER, type TestPocketbase } from './pocketbase.js';

// `getRequestEvent()` is SvelteKit's: here it answers with the request the
// test is in the middle of.
let current: RequestEvent | undefined;
vi.mock('$app/server', () => ({
	getRequestEvent: () => {
		if (!current) throw new Error('no request');
		return current;
	}
}));

const { requireUser } = await import('../src/lib/auth.js');

let pocketbase: TestPocketbase;
let app: TestApp;

beforeAll(async () => {
	pocketbase = await startPocketbase();
});

afterAll(async () => {
	await pocketbase.destroy();
});

beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	app = makeApp(
		handlePocketbase({
			pocketbaseUrl: pocketbase.url,
			superuserEmail: SUPERUSER.email,
			superuserPassword: SUPERUSER.password,
			auth: { protectedRoutes: ['/(app)'] }
		})
	);
});

afterEach(() => {
	vi.restoreAllMocks();
});

/**
 * A remote function that changes the caller's password through the superuser
 * client: the kind of thing that must know who is asking. `route.id` is null,
 * as it is for a `query`, or for a `command` whose caller left the header off:
 * `protectedRoutes` lets it through.
 */
const changePassword = (password: string) => ({
	routeId: null,
	method: 'POST',
	route: async (event: RequestEvent) => {
		current = event;
		try {
			const user = requireUser();
			await event.locals.admin
				.collection('users')
				.update(user.id, { password, passwordConfirm: password });
			return Response.json({ changed: user.id });
		} catch (e) {
			if (isHttpError(e)) return Response.json(e.body, { status: e.status });
			throw e;
		} finally {
			current = undefined;
		}
	}
});

describe('a remote function that calls requireUser()', () => {
	it('runs as the signed-in user', async () => {
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });

		const { res } = await browser.request('/_app/remote/h/changePassword', {
			...changePassword('a new password 1')
		});

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ changed: user.id });
	});

	it('answers 401 with no session, however the request describes itself', async () => {
		const { res } = await app.request('/_app/remote/h/changePassword', {
			...changePassword('a new password 1'),
			// what a caller sends to pass for a call made from a public page
			headers: { 'x-sveltekit-pathname': '/login' }
		});

		expect(res.status).toBe(401);
	});

	it("answers 401 to a cookie that names someone else's account", async () => {
		const victim = await createUser(pocketbase);
		const forged = forgeToken({ id: victim.id, exp: Math.floor(Date.now() / 1000) + 3600 });

		const { res } = await app.request('/_app/remote/h/changePassword', {
			...changePassword('taken over 1'),
			headers: { cookie: `pb_auth=${sessionCookie(forged, victim.record)}` }
		});

		expect(res.status).toBe(401);
		// and the victim's password is what it was
		const login = await app.request('/login', {
			method: 'POST',
			route: signIn(victim.email, victim.password)
		});
		expect(login.res.status).toBe(303);
	});

	it('answers 401 to an expired session', async () => {
		const user = await createUser(pocketbase);
		const expired = forgeToken({ id: user.id, exp: 1 });

		const { res } = await app.request('/_app/remote/h/changePassword', {
			...changePassword('a new password 1'),
			headers: { cookie: `pb_auth=${sessionCookie(expired, user.record)}` }
		});

		expect(res.status).toBe(401);
	});

	it('answers 401 while PocketBase cannot vouch for the session, and works again after', async () => {
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });

		await pocketbase.stop();
		const during = await browser.request('/_app/remote/h/changePassword', {
			...changePassword('a new password 1')
		});
		await pocketbase.start();
		const after = await browser.request('/_app/remote/h/changePassword', {
			...changePassword('a new password 1')
		});

		expect(during.res.status).toBe(401);
		expect(after.res.status).toBe(200);
	});
});
