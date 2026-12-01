import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { handlePocketbase } from '../src/lib/middleware.js';
import {
	forgeToken,
	makeApp,
	makeBrowser,
	sessionCookie,
	signIn,
	signOut,
	type TestApp
} from './app.js';
import {
	createNotesCollection,
	createUser,
	startPocketbase,
	SUPERUSER,
	type TestPocketbase
} from './pocketbase.js';

let pocketbase: TestPocketbase;
let app: TestApp;

const PROTECTED = '/(app)/dashboard';

/** Who the request is, as a page would find out. */
const whoami = async (event: RequestEvent) => event.locals.pb.authStore.record?.id ?? null;

beforeAll(async () => {
	pocketbase = await startPocketbase();
	await createNotesCollection(pocketbase);
});

afterAll(async () => {
	await pocketbase.destroy();
});

beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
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

describe('a visitor signs in and uses the app', () => {
	it('is signed in on the requests that follow, as themselves', async () => {
		const user = await createUser(pocketbase, { name: 'Ann' });
		await pocketbase.admin.collection('notes').create({ owner: user.id, text: 'mine' });
		const other = await createUser(pocketbase);
		await pocketbase.admin.collection('notes').create({ owner: other.id, text: 'not mine' });
		const browser = makeBrowser(app);

		const login = await browser.request('/login', {
			method: 'POST',
			route: signIn(user.email, user.password)
		});
		expect(login.res.status).toBe(303);
		expect(browser.sessionToken()).not.toBe('');

		// A protected page, reading through `locals.pb` with the visitor's own rights.
		let notes: string[] = [];
		const dashboard = await browser.request('/dashboard', {
			routeId: PROTECTED,
			route: async (event) => {
				notes = (await event.locals.pb.collection('notes').getFullList()).map((n) => n.text);
			}
		});

		expect(dashboard.res.status).toBe(200);
		expect(dashboard.event.locals.pb.authStore.record?.id).toBe(user.id);
		expect(dashboard.event.locals.pb.authStore.record?.name).toBe('Ann');
		expect(notes).toEqual(['mine']);
	});

	it('sends a visitor without a session to the login page, and brings them back', async () => {
		const browser = makeBrowser(app);

		const { res } = await browser.request('/dashboard?tab=2', { routeId: PROTECTED });

		expect(res.status).toBe(302);
		expect(res.headers.get('location')).toBe('/login?redirect=%2Fdashboard%3Ftab%3D2');
	});

	it('keeps the session going for as long as it is used', async () => {
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });
		const first = browser.sessionToken();

		// PocketBase stamps tokens to the second
		await new Promise((resolve) => setTimeout(resolve, 1100));
		const { res } = await browser.request('/dashboard', { routeId: PROTECTED });

		expect(res.status).toBe(200);
		const second = browser.sessionToken();
		expect(second).not.toBe(first);
		const exp = (token: string) => JSON.parse(atob(token.split('.')[1]!)).exp as number;
		expect(exp(second)).toBeGreaterThan(exp(first));
		// and the old cookie still works: a request already on its way is not signed out
		const late = await app.request('/dashboard', {
			routeId: PROTECTED,
			headers: { cookie: `pb_auth=${sessionCookie(first)}` }
		});
		expect(late.res.status).toBe(200);
	});

	it('signs out, and stays signed out', async () => {
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });

		await browser.request('/logout', { method: 'POST', route: signOut });

		expect(browser.cookie('pb_auth')).toBeUndefined();
		const { res } = await browser.request('/dashboard', { routeId: PROTECTED });
		expect(res.status).toBe(302);
	});

	it('handles a burst of requests on one session', async () => {
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });

		const results = await Promise.all(
			Array.from({ length: 12 }, () =>
				browser.request('/dashboard', { routeId: PROTECTED, route: whoami })
			)
		);

		for (const { res, event } of results) {
			expect(res.status).toBe(200);
			expect(event.locals.pb.authStore.record?.id).toBe(user.id);
		}
		expect(browser.sessionToken()).not.toBe('');
	});
});

describe('a session cookie that is no longer good', () => {
	it('lets the visitor sign in again over an expired cookie', async () => {
		// The lockout: PocketBase turns away every request that carries a token it
		// cannot accept, sign-in included, and the expired token used to ride along.
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		browser.setCookie(
			'pb_auth',
			sessionCookie(forgeToken({ id: user.id, exp: Math.floor(Date.now() / 1000) - 60 }))
		);

		const login = await browser.request('/login', {
			method: 'POST',
			route: signIn(user.email, user.password)
		});

		expect(login.res.status).toBe(303);
		const { res, event } = await browser.request('/dashboard', { routeId: PROTECTED });
		expect(res.status).toBe(200);
		expect(event.locals.pb.authStore.record?.id).toBe(user.id);
	});

	it('lets the visitor ask for a password reset over an expired cookie', async () => {
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		browser.setCookie('pb_auth', sessionCookie(forgeToken({ id: user.id, exp: 1 })));

		let sent: unknown;
		await browser.request('/reset', {
			method: 'POST',
			route: async ({ locals }) => {
				sent = await locals.pb.collection('users').requestPasswordReset(user.email);
			}
		});

		expect(sent).toBe(true);
		expect(browser.cookie('pb_auth')).toBeUndefined();
	});

	it('ends the session when the password was changed elsewhere', async () => {
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });

		await pocketbase.admin
			.collection('users')
			.update(user.id, { password: 'a new password 1', passwordConfirm: 'a new password 1' });
		const { res, event } = await browser.request('/', { route: whoami });

		expect(res.status).toBe(200);
		expect(event.locals.pb.authStore.token).toBe('');
		expect(browser.cookie('pb_auth')).toBeUndefined();
		// and the new password works straight away
		const login = await browser.request('/login', {
			method: 'POST',
			route: signIn(user.email, 'a new password 1')
		});
		expect(login.res.status).toBe(303);
	});

	it('ends the session of a deleted account', async () => {
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });

		await pocketbase.admin.collection('users').delete(user.id);
		const { res } = await browser.request('/dashboard', { routeId: PROTECTED });

		expect(res.status).toBe(302);
		expect(browser.cookie('pb_auth')).toBeUndefined();
	});

	it('does not take the cookie at its word for who the visitor is', async () => {
		// The record in the cookie is not signed: only the token is.
		const user = await createUser(pocketbase);
		const victim = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });

		browser.setCookie(
			'pb_auth',
			sessionCookie(browser.sessionToken(), { ...victim.record, collectionName: 'users' })
		);
		const { event } = await browser.request('/dashboard', { routeId: PROTECTED });

		expect(event.locals.pb.authStore.record?.id).toBe(user.id);
	});

	it('does not take a forged token for a session', async () => {
		const victim = await createUser(pocketbase);
		const forged = forgeToken({ id: victim.id, exp: Math.floor(Date.now() / 1000) + 3600 });

		const { res, event } = await app.request('/dashboard', {
			routeId: PROTECTED,
			headers: { cookie: `pb_auth=${sessionCookie(forged, victim.record)}` }
		});

		expect(res.status).toBe(302);
		expect(event.locals.pb).toBeUndefined();
	});

	it('does not take a superuser token for a user session', async () => {
		const { res } = await app.request('/dashboard', {
			routeId: PROTECTED,
			headers: { cookie: `pb_auth=${sessionCookie(pocketbase.admin.authStore.token)}` }
		});

		expect(res.status).toBe(302);
	});

	it.each([
		['not JSON', 'pb_auth=%7Bnope'],
		['a JSON string', `pb_auth=${encodeURIComponent('"token"')}`],
		['JSON null', 'pb_auth=null'],
		['a JSON array', 'pb_auth=%5B%5D'],
		['a record that is not an object', `pb_auth=${encodeURIComponent('{"token":"","record":7}')}`],
		['a token that is a number', `pb_auth=${encodeURIComponent('{"token":42}')}`],
		['a broken escape', 'pb_auth=%E0%A4%A'],
		['empty', 'pb_auth=']
	])('serves the page signed out when the cookie is %s', async (_name, cookie) => {
		const { res, event } = await app.request('/', { headers: { cookie }, route: whoami });

		expect(res.status).toBe(200);
		expect(event.locals.pb.authStore.token).toBe('');
	});
});

describe('PocketBase is not answering', () => {
	afterEach(async () => {
		await pocketbase.start().catch(() => {});
	});

	it('does not sign anyone out', async () => {
		// A deploy restarts PocketBase. Whoever makes a request in that moment
		// used to lose their session: any failed refresh cleared the cookie.
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });
		const token = browser.sessionToken();

		await pocketbase.stop();
		const during = await browser.request('/dashboard', { routeId: PROTECTED });
		const publicPage = await browser.request('/', { route: whoami });

		// Not the login page, which would say "you are signed out": try again.
		expect(during.res.status).toBe(503);
		expect(during.res.headers.get('retry-after')).toBeTruthy();
		// A public page still renders, for nobody in particular.
		expect(publicPage.res.status).toBe(200);
		expect(publicPage.event.locals.pb.authStore.token).toBe('');
		expect(browser.sessionToken()).toBe(token);

		await pocketbase.start();
		const after = await browser.request('/dashboard', { routeId: PROTECTED });
		expect(after.res.status).toBe(200);
		expect(after.event.locals.pb.authStore.record?.id).toBe(user.id);
	});

	it('does not sign anyone out when PocketBase is rate limiting', async () => {
		const user = await createUser(pocketbase);
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });
		const token = browser.sessionToken();
		await pocketbase.admin.settings.update({
			rateLimits: {
				enabled: true,
				rules: [{ label: '/api/collections/users/auth-refresh', maxRequests: 1, duration: 60 }]
			}
		});

		try {
			const results = [];
			for (let i = 0; i < 3; i++) {
				results.push(await browser.request('/', { route: whoami }));
			}

			expect(results.map(({ res }) => res.status)).toEqual([200, 200, 200]);
			// at least one of them was limited, and none of them cost the session
			expect(results.some(({ event }) => event.locals.pb.authStore.token === '')).toBe(true);
			expect(browser.sessionToken()).not.toBe('');
		} finally {
			await pocketbase.admin.settings.update({ rateLimits: { enabled: false, rules: [] } });
		}
		expect(token).not.toBe('');
		const after = await browser.request('/dashboard', { routeId: PROTECTED });
		expect(after.res.status).toBe(200);
	});
});

describe('the superuser session', () => {
	it('serves pages when the superuser credentials are wrong', async () => {
		const wrong = makeApp(
			handlePocketbase({
				pocketbaseUrl: pocketbase.url,
				superuserEmail: SUPERUSER.email,
				superuserPassword: 'not the password'
			})
		);
		const user = await createUser(pocketbase);
		const browser = makeBrowser(wrong);

		const login = await browser.request('/login', {
			method: 'POST',
			route: signIn(user.email, user.password)
		});
		const page = await browser.request('/', { route: whoami });

		expect(login.res.status).toBe(303);
		expect(page.event.locals.pb.authStore.record?.id).toBe(user.id);
		expect(page.event.locals.admin.authStore.token).toBe('');
	});

	it('signs in again when PocketBase stops accepting its token', async () => {
		// Changing the superuser's password, or restoring a backup, makes every
		// token issued before it worthless while the cached one still looks fine.
		const listUsers = async (event: RequestEvent) =>
			(await event.locals.admin.collection('users').getList(1, 1)).totalItems;
		const first = await app.request('/', { route: listUsers });
		expect(first.event.locals.admin.authStore.isValid).toBe(true);

		// the same password again still rotates the token key
		await pocketbase.admin.collection('_superusers').update(pocketbase.admin.authStore.record!.id, {
			password: SUPERUSER.password,
			passwordConfirm: SUPERUSER.password
		});
		// (the test's own client has the dead token too, and must not send it)
		pocketbase.admin.authStore.clear();
		await pocketbase.admin
			.collection('_superusers')
			.authWithPassword(SUPERUSER.email, SUPERUSER.password);

		// The request that finds out fails; the one after it has a session again.
		await app.request('/', { route: (event) => listUsers(event).catch(() => null) });
		let total: number | undefined;
		const { event } = await app.request('/', {
			route: async (event) => {
				total = await listUsers(event);
			}
		});

		expect(event.locals.admin.authStore.isValid).toBe(true);
		expect(total).toBeGreaterThan(0);
	});
});
