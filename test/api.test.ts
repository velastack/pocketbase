import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { hashApiKey, generateApiKeySecret } from '../src/lib/api-key.js';
import { handlePocketbase } from '../src/lib/middleware.js';
import { makeApp, makeBrowser, signIn, type TestApp } from './app.js';
import {
	createApiKeysCollection,
	createNotesCollection,
	createTeamsCollections,
	createUser,
	startPocketbase,
	SUPERUSER,
	type TestPocketbase
} from './pocketbase.js';

let pocketbase: TestPocketbase;

beforeAll(async () => {
	pocketbase = await startPocketbase();
	await createNotesCollection(pocketbase);
	await createApiKeysCollection(pocketbase);
	await createTeamsCollections(pocketbase);
});

afterAll(async () => {
	await pocketbase.destroy();
});

beforeEach(() => {
	vi.spyOn(console, 'warn').mockImplementation(() => {});
	vi.spyOn(console, 'error').mockImplementation(() => {});
	vi.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
	vi.restoreAllMocks();
});

const makeConfig = (extra: Partial<Parameters<typeof handlePocketbase>[0]> = {}) => ({
	pocketbaseUrl: pocketbase.url,
	superuserEmail: SUPERUSER.email,
	superuserPassword: SUPERUSER.password,
	auth: { protectedRoutes: ['/(app)'] },
	...extra
});

describe('API keys', () => {
	let app: TestApp;
	const rejections: unknown[] = [];
	const onRejection = (reason: unknown) => rejections.push(reason);

	beforeEach(() => {
		app = makeApp(
			handlePocketbase(makeConfig({ api: { enabled: true, apiKeys: { enabled: true } } }))
		);
		rejections.length = 0;
		process.on('unhandledRejection', onRejection);
	});

	afterEach(() => {
		process.off('unhandledRejection', onRejection);
	});

	/** A user with one note, and an API key of theirs. */
	const setup = async () => {
		const user = await createUser(pocketbase);
		await pocketbase.admin.collection('notes').create({ owner: user.id, text: 'mine' });
		const secret = generateApiKeySecret();
		const key = await pocketbase.admin
			.collection('api_keys')
			.create({ user: user.id, key_hash: hashApiKey(secret), label: 'ci' });
		return { user, secret, keyId: key.id as string };
	};

	const listNotes = (authorization?: string) =>
		app.request('/api/collections/notes/records', {
			routeId: null,
			headers: authorization ? { authorization } : {}
		});

	const texts = async (res: Response) =>
		((await res.json()).items as { text: string }[]).map((note) => note.text);

	it("reads as the key's user", async () => {
		const { keyId, secret } = await setup();

		const { res } = await listNotes(`Bearer ${keyId}.${secret}`);

		expect(res.status).toBe(200);
		expect(await texts(res)).toEqual(['mine']);
	});

	it('gives nothing to a request without a key', async () => {
		await setup();

		const { res } = await listNotes();

		expect(res.status).toBe(200);
		expect(await texts(res)).toEqual([]);
	});

	it('turns away a wrong secret', async () => {
		const { keyId } = await setup();

		const { res } = await listNotes(`Bearer ${keyId}.${generateApiKeySecret()}`);

		expect(res.status).toBe(401);
	});

	it('turns away a wrong secret for a key that has just been used', async () => {
		// The key's id is not the secret half: it is a record id, shown in the
		// app and written to logs. Once the key had been used, the id alone
		// opened the account, with anything after the dot.
		const { keyId, secret } = await setup();
		expect((await listNotes(`Bearer ${keyId}.${secret}`)).res.status).toBe(200);

		for (const guess of ['x', generateApiKeySecret(), secret.slice(0, -1), `${secret}0`]) {
			const { res } = await listNotes(`Bearer ${keyId}.${guess}`);
			expect(res.status, guess).toBe(401);
		}
	});

	it('stops working when the key is deleted, without taking the server down', async () => {
		const { keyId, secret } = await setup();
		expect((await listNotes(`Bearer ${keyId}.${secret}`)).res.status).toBe(200);

		await pocketbase.admin.collection('api_keys').delete(keyId);
		const { res } = await listNotes(`Bearer ${keyId}.${secret}`);

		expect(res.status).toBe(401);
		// `last_used` is written without being awaited: its failure must go nowhere
		await new Promise((resolve) => setTimeout(resolve, 200));
		expect(rejections).toEqual([]);
	});

	it('follows the key to a new secret', async () => {
		const { keyId, secret } = await setup();
		expect((await listNotes(`Bearer ${keyId}.${secret}`)).res.status).toBe(200);

		const rotated = generateApiKeySecret();
		await pocketbase.admin.collection('api_keys').update(keyId, { key_hash: hashApiKey(rotated) });

		expect((await listNotes(`Bearer ${keyId}.${secret}`)).res.status).toBe(401);
		expect((await listNotes(`Bearer ${keyId}.${rotated}`)).res.status).toBe(200);
	});

	it('keeps working past the hour its first session lasts', async () => {
		const { keyId, secret } = await setup();
		const upstream = vi.spyOn(globalThis, 'fetch');
		const sentTokens = () =>
			upstream.mock.calls
				.filter(([url]) => String(url).endsWith('/api/collections/notes/records'))
				.map(([, init]) => new Headers(init?.headers).get('authorization'));

		expect((await listNotes(`Bearer ${keyId}.${secret}`)).res.status).toBe(200);
		expect((await listNotes(`Bearer ${keyId}.${secret}`)).res.status).toBe(200);
		// one session for both
		expect(new Set(sentTokens()).size).toBe(1);

		// 58 minutes on: the session has minutes left, and PocketBase stamps tokens
		// to the second, so a new one is only different a second later.
		await new Promise((resolve) => setTimeout(resolve, 1100));
		const now = Date.now();
		vi.spyOn(Date, 'now').mockImplementation(() => now + 58 * 60 * 1000);
		const { res } = await listNotes(`Bearer ${keyId}.${secret}`);

		expect(res.status).toBe(200);
		expect(await texts(res)).toEqual(['mine']);
		expect(new Set(sentTokens()).size).toBe(2);
	});

	it('records when the key was last used', async () => {
		const { keyId, secret } = await setup();

		await listNotes(`Bearer ${keyId}.${secret}`);

		await vi.waitFor(async () => {
			const key = await pocketbase.admin.collection('api_keys').getOne(keyId);
			expect(key.last_used).not.toBe('');
		});
	});

	it("lets a PocketBase client's own token through", async () => {
		const { user } = await setup();
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });

		// the SDK sends the bare token; `Bearer` in front is accepted too
		for (const authorization of [browser.sessionToken(), `Bearer ${browser.sessionToken()}`]) {
			const { res } = await listNotes(authorization);
			expect(res.status).toBe(200);
			expect(await texts(res)).toEqual(['mine']);
		}
	});

	it.each(['Bearer', 'Bearer ', 'Bearer nodot', 'Bearer .', 'Bearer a.', 'Bearer .b', 'Basic a.b'])(
		'answers a malformed key (%s) like PocketBase would, not with a 500',
		async (authorization) => {
			const { res } = await listNotes(authorization);

			expect(res.status).toBeLessThan(500);
			if (res.status === 200) expect(await texts(res)).toEqual([]);
		}
	);
});

describe('which requests go to PocketBase', () => {
	const run = async (config: ReturnType<typeof makeConfig>, path: string, init = {}) => {
		const app = makeApp(handlePocketbase(config));
		const reached = vi.fn();
		const { res } = await app.request(path, { routeId: null, route: reached, ...init });
		return { res, reachedApp: reached.mock.calls.length > 0 };
	};

	it('proxies the admin path, and only the admin path', async () => {
		const health = await run(makeConfig(), '/admin/api/health');
		expect(health.reachedApp).toBe(false);
		expect((await health.res.json()).message).toBe('API is healthy.');

		// routes of the app's own that merely start with the same letters
		for (const path of ['/administrators', '/admin-tools', '/admin.json', '/admins/1']) {
			const { reachedApp } = await run(makeConfig(), path);
			expect(reachedApp, path).toBe(true);
		}
	});

	it('leads to the dashboard from the admin path', async () => {
		for (const path of ['/admin', '/admin/', '/admin/_/']) {
			const { res } = await run(makeConfig(), path);
			expect(res.status, path).toBe(302);
			expect(res.headers.get('location'), path).toBe('/admin/_');
		}
		const dashboard = await run(makeConfig(), '/admin/_');
		expect(dashboard.res.status).toBe(200);
		expect(dashboard.res.headers.get('content-type')).toContain('text/html');
	});

	it('signs a superuser in to the dashboard through the proxy', async () => {
		const { res } = await run(
			makeConfig(),
			'/admin/api/collections/_superusers/auth-with-password',
			{
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ identity: SUPERUSER.email, password: SUPERUSER.password })
			}
		);

		expect(res.status).toBe(200);
		expect((await res.json()).record.email).toBe(SUPERUSER.email);
	});

	it('keeps the PocketBase API to itself unless the app turns it on', async () => {
		const off = await run(makeConfig(), '/api/collections/notes/records');
		expect(off.reachedApp).toBe(true);

		const on = await run(makeConfig({ api: { enabled: true } }), '/api/collections/notes/records');
		expect(on.reachedApp).toBe(false);
		expect(on.res.status).toBe(200);
	});

	it("leaves the app's own /api routes alone when the API is on", async () => {
		const config = makeConfig({ api: { enabled: true } });

		expect((await run(config, '/api/health')).reachedApp).toBe(false);
		for (const path of ['/api/healthcheck', '/api/settings-page', '/api/logs.csv', '/api/me']) {
			expect((await run(config, path)).reachedApp, path).toBe(true);
		}
		for (const path of ['/api/realtimes', '/api/oauth2-redirects']) {
			expect((await run(makeConfig(), path)).reachedApp, path).toBe(true);
		}
	});

	it('uploads a file through the proxy and serves it back', async () => {
		const user = await createUser(pocketbase);
		const app = makeApp(handlePocketbase(makeConfig()));
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });
		// not Latin-1, and long enough to be sent in more than one chunk
		const bytes = new Uint8Array(200_000).map((_, i) => (i * 31) % 251);
		// PocketBase checks what the file is by its first bytes
		bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

		let filename = '';
		await browser.request('/settings', {
			method: 'POST',
			routeId: '/(app)/settings',
			route: async ({ locals }) => {
				const form = new FormData();
				form.append('name', 'Łukasz 🦊');
				form.append('avatar', new File([bytes], 'me.png', { type: 'image/png' }));
				const updated = await locals.pb.collection('users').update(user.id, form);
				filename = updated.avatar;
			}
		});

		expect(filename).toMatch(/\.png$/);
		const file = await app.request(`/api/files/_pb_users_auth_/${user.id}/${filename}`, {
			routeId: null
		});
		expect(file.res.status).toBe(200);
		expect(new Uint8Array(await file.res.arrayBuffer())).toEqual(bytes);

		// and the name came through as typed
		const { event } = await browser.request('/', {});
		expect(event.locals.pb.authStore.record?.name).toBe('Łukasz 🦊');
	});
});

describe('the team cookie', () => {
	let app: TestApp;

	beforeEach(() => {
		app = makeApp(handlePocketbase(makeConfig()));
	});

	const setup = async () => {
		const user = await createUser(pocketbase);
		const other = await createUser(pocketbase);
		const mine = await pocketbase.admin.collection('teams').create({ name: 'mine' });
		const theirs = await pocketbase.admin.collection('teams').create({ name: 'theirs' });
		await pocketbase.admin
			.collection('team_memberships')
			.create({ team: mine.id, user: user.id, role: 'owner' });
		await pocketbase.admin
			.collection('team_memberships')
			.create({ team: theirs.id, user: other.id, role: 'owner' });
		const browser = makeBrowser(app);
		await browser.request('/login', { method: 'POST', route: signIn(user.email, user.password) });
		return { browser, mine: mine.id as string, theirs: theirs.id as string };
	};

	it("sets the team and the visitor's role in it", async () => {
		const { browser, mine } = await setup();
		browser.setCookie('team', mine);

		const { event } = await browser.request('/dashboard', { routeId: '/(app)/dashboard' });

		expect(event.locals.team).toBe(mine);
		expect(event.locals.role).toBe('owner');
	});

	it('sets neither for a team the visitor is not in', async () => {
		const { browser, theirs } = await setup();
		browser.setCookie('team', theirs);

		const { event } = await browser.request('/dashboard', { routeId: '/(app)/dashboard' });

		expect(event.locals.team).toBeUndefined();
		expect(event.locals.role).toBeUndefined();
	});

	it.each([
		['a filter that matches any membership of theirs', 'x" || id ~ "'],
		['a filter that drops the user check', 'x" || role ~ "" //'],
		['a quote', '"'],
		['a backslash', 'x\\']
	])('does not read the cookie as a filter: %s', async (_name, value) => {
		// The lookup runs as the superuser. A cookie that became part of its
		// filter put whatever it said in `locals.team`, with a role to go with it.
		const { browser } = await setup();
		browser.setCookie('team', value);

		const { res, event } = await browser.request('/dashboard', { routeId: '/(app)/dashboard' });

		expect(res.status).toBe(200);
		expect(event.locals.team).toBeUndefined();
		expect(event.locals.role).toBeUndefined();
	});

	it('is nothing without a session', async () => {
		const { mine } = await setup();

		const { event } = await app.request('/', { headers: { cookie: `team=${mine}` } });

		expect(event.locals.team).toBeUndefined();
	});
});
