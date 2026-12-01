import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { RequestEvent } from '@sveltejs/kit';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cookieSerialize, type SerializeOptions } from 'pocketbase-sveltekit';
import { handlePocketbase } from './middleware.js';

const POCKETBASE_URL = 'http://pocketbase.test';

/**
 * Stand-in for SvelteKit's cookies. As there, what a request sets is kept by
 * name and path, so a later `set` or `delete` of the same cookie replaces the
 * earlier one, and all of it reaches the response when `resolve` returns.
 */
const makeCookies = () => {
	const jar = new Map<string, string>();
	const set = (name: string, value: string, options: SerializeOptions = {}) => {
		jar.set(`${options.path ?? '/'}?${name}`, cookieSerialize(name, value, options));
	};
	return {
		set,
		delete: (name: string, options: SerializeOptions = {}) =>
			set(name, '', { ...options, maxAge: 0 }),
		jar
	};
};

/**
 * Minimal stand-in for a SvelteKit request event. `route.id` is what the
 * protected-route redirect keys off, so tests set it to whatever route SvelteKit
 * would have matched for the path.
 */
const makeEvent = (
	path: string,
	routeId: string | null,
	headers: HeadersInit = {},
	getClientAddress: () => string = () => '127.0.0.1'
) => {
	const url = new URL(path, 'http://app.test');
	const request = new Request(url, { headers });

	// The PocketBase clients inside the hook call `event.fetch` against the
	// admin path. Nothing here needs those calls to succeed, so a 404 keeps the
	// superuser login and the tables cache in their "unavailable" branches.
	const eventFetch = vi.fn(async () => new Response('{}', { status: 404 }));

	return {
		url,
		request,
		route: { id: routeId },
		fetch: eventFetch as unknown as typeof fetch,
		locals: {},
		cookies: makeCookies() as unknown as RequestEvent['cookies'],
		params: {},
		platform: undefined,
		getClientAddress,
		isDataRequest: false,
		isSubRequest: false,
		setHeaders: () => {}
	} as unknown as RequestEvent;
};

/** `route` is the app's own code for the request: a load function, an action. */
const runHandle = async (
	handle: ReturnType<typeof handlePocketbase>,
	event: RequestEvent,
	route: (event: RequestEvent) => unknown = () => {}
) => {
	const resolve = vi.fn(async () => {
		await route(event);
		const res = new Response('resolved page', { status: 200 });
		const { jar } = event.cookies as unknown as ReturnType<typeof makeCookies>;
		for (const cookie of jar.values()) res.headers.append('set-cookie', cookie);
		return res;
	});
	const res = await handle({ event, resolve });
	return { res, resolve };
};

/** The response's `Set-Cookie` headers for `pb_auth`. */
const sessionCookies = (res: Response) =>
	res.headers.getSetCookie().filter((cookie) => cookie.startsWith('pb_auth='));

describe('handlePocketbase API routes with API keys enabled', () => {
	// `proxy()` forwards to PocketBase with the global fetch.
	let upstream: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		upstream = vi.fn(async (input: URL | RequestInfo) => {
			const url = input instanceof URL ? input : new URL(String(input));
			return new Response(JSON.stringify({ proxied: url.pathname }), {
				status: 200,
				headers: { 'content-type': 'application/json' }
			});
		});
		vi.stubGlobal('fetch', upstream);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const config = {
		pocketbaseUrl: POCKETBASE_URL,
		auth: { protectedRoutes: ['/(app)'] },
		api: { enabled: true, apiKeys: { enabled: true } }
	};

	it('proxies a PocketBase API path even when it collides with a protected page route', async () => {
		// Velastack has `(app)/[team_slug]/[project_slug]`, so SvelteKit matches
		// `/api/health` to that protected route. The request carries no session
		// cookie and no API key, which must fall back to PocketBase's own auth,
		// not the login redirect.
		const handle = handlePocketbase(config);
		const event = makeEvent('/api/health', '/(app)/[team_slug]/[project_slug]');

		const { res, resolve } = await runHandle(handle, event);

		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ proxied: '/api/health' });
		expect(upstream).toHaveBeenCalledTimes(1);
		const [firstCall] = upstream.mock.calls;
		expect(String(firstCall?.[0])).toBe(`${POCKETBASE_URL}/api/health`);
		expect(resolve).not.toHaveBeenCalled();
	});

	it('matches the response from the same path with API keys disabled', async () => {
		const withKeys = handlePocketbase(config);
		const withoutKeys = handlePocketbase({
			...config,
			api: { enabled: true, apiKeys: { enabled: false } }
		});
		const routeId = '/(app)/[team_slug]/[project_slug]';

		const a = await runHandle(withKeys, makeEvent('/api/health', routeId));
		const b = await runHandle(withoutKeys, makeEvent('/api/health', routeId));

		expect([a.res.status, await a.res.json()]).toEqual([b.res.status, await b.res.json()]);
	});

	it('still redirects unauthenticated requests for real protected pages', async () => {
		const handle = handlePocketbase(config);
		const event = makeEvent('/dashboard', '/(app)/dashboard');

		const { res, resolve } = await runHandle(handle, event);

		expect(res.status).toBe(302);
		expect(res.headers.get('location')).toBe('/login?redirect=%2Fdashboard');
		expect(upstream).not.toHaveBeenCalled();
		expect(resolve).not.toHaveBeenCalled();
	});
});

describe('handlePocketbase plugin webhooks', () => {
	let upstream: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		upstream = vi.fn(async () => new Response(null, { status: 204 }));
		vi.stubGlobal('fetch', upstream);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const signedPost = (path: string) => {
		const event = makeEvent(path, null);
		const request = new Request(event.url, {
			method: 'POST',
			headers: { 'content-type': 'application/json', 'x-velastack-signature': 't=1,v1=abc' },
			body: '{"id":"evt_1"}'
		});
		return { ...event, request } as RequestEvent;
	};

	it('proxies the WhatsApp webhook with its body and signature, with the API proxy off', async () => {
		// the default config: no `api`, as the auth pattern sets it up
		const handle = handlePocketbase({ pocketbaseUrl: POCKETBASE_URL });

		const { res, resolve } = await runHandle(handle, signedPost('/api/whatsapp/webhook'));

		expect(res.status).toBe(204);
		expect(resolve).not.toHaveBeenCalled();
		const [url, init] = upstream.mock.calls[0] as [URL, RequestInit & { headers: Headers }];
		expect(String(url)).toBe(`${POCKETBASE_URL}/api/whatsapp/webhook`);
		expect(init.method).toBe('POST');
		expect(init.headers.get('x-velastack-signature')).toBe('t=1,v1=abc');
		expect(await new Response(init.body).text()).toBe('{"id":"evt_1"}');
	});

	it("leaves the app's own routes next to it alone", async () => {
		const handle = handlePocketbase({ pocketbaseUrl: POCKETBASE_URL });

		for (const path of ['/api/whatsapp/v1/webhook', '/api/whatsapp/webhook/x']) {
			const { resolve } = await runHandle(handle, signedPost(path));
			expect(resolve).toHaveBeenCalled();
		}
		expect(upstream).not.toHaveBeenCalled();
	});
});

describe('handlePocketbase forwards the visitor address to PocketBase', () => {
	beforeEach(() => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/** Run the hook for a page, then have the page call PocketBase as `locals.pb`. */
	const healthCheckHeaders = async (event: RequestEvent) => {
		const handle = handlePocketbase({ pocketbaseUrl: POCKETBASE_URL });
		await runHandle(handle, event);
		await event.locals.pb.health.check().catch(() => {});

		const call = vi
			.mocked(event.fetch)
			.mock.calls.find(([url]) => String(url).endsWith('/api/health'));
		expect(call).toBeDefined();
		return new Headers(call?.[1]?.headers);
	};

	it("sets X-Forwarded-For on the request's client from getClientAddress()", async () => {
		const event = makeEvent('/', '/', {}, () => '203.0.113.7');

		const headers = await healthCheckHeaders(event);

		expect(headers.get('x-forwarded-for')).toBe('203.0.113.7');
	});

	it('leaves the header off when there is no client address', async () => {
		// adapter-node throws when ADDRESS_HEADER is set and the request lacks it.
		const event = makeEvent('/', '/', {}, () => {
			throw new Error('Address header was specified but is absent from request');
		});

		const headers = await healthCheckHeaders(event);

		expect(headers.has('x-forwarded-for')).toBe(false);
	});
});

describe('handlePocketbase invalidates the generated types in dev', () => {
	let root: string;
	const paths = () => [
		join(root, '.svelte-kit', 'pocketbase', '$types.d.ts'),
		join(root, '.svelte-kit', 'types', 'pocketbase', '$types.d.ts')
	];

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), 'velastack-pocketbase-'));
		for (const path of paths()) {
			mkdirSync(dirname(path), { recursive: true });
			writeFileSync(path, 'export {};');
		}
		vi.stubEnv('NODE_ENV', 'development');
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => new Response('{}', { status: 200 }))
		);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		rmSync(root, { recursive: true, force: true });
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const changeCollection = async () => {
		const handle = handlePocketbase({ pocketbaseUrl: POCKETBASE_URL });
		handle.config.root = root;
		const event = makeEvent('/admin/api/collections', null);
		const request = new Request(event.url, { method: 'POST', body: '{}' });
		const { res } = await runHandle(handle, { ...event, request } as RequestEvent);
		expect(res.status).toBe(200);
	};

	/** `vela dev` leaves this file while its watcher runs. */
	const startWatcher = () => {
		const dir = join(root, 'node_modules', '.vite');
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, '_pocketbase_metadata.json'), '{}');
	};

	it('deletes the file at the new path and at the old one', async () => {
		startWatcher();

		await changeCollection();

		expect(paths().map((path) => existsSync(path))).toEqual([false, false]);
	});

	it('does not mind either file being gone already', async () => {
		startWatcher();
		rmSync(paths()[1]!);

		await changeCollection();

		expect(paths().map((path) => existsSync(path))).toEqual([false, false]);
	});

	it('leaves both alone when no `vela dev` is there to regenerate them', async () => {
		await changeCollection();

		expect(paths().map((path) => existsSync(path))).toEqual([true, true]);
	});
});

describe('handlePocketbase clients do not auto-cancel', () => {
	beforeEach(() => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	/**
	 * A fetch that answers on a later tick and rejects if its signal aborts in
	 * the meantime, as the real one does. The SDK's auto-cancellation aborts a
	 * pending request when another with the same method and path starts.
	 */
	const abortableFetch = vi.fn(
		(input: URL | RequestInfo, init?: RequestInit) =>
			new Promise<Response>((resolve, reject) => {
				const created = String(input).endsWith('/api/collections/songs/records');
				const abort = () => reject(new DOMException('The request was aborted', 'AbortError'));
				if (init?.signal?.aborted) return abort();
				init?.signal?.addEventListener('abort', abort);
				setTimeout(
					() =>
						resolve(
							created
								? new Response(JSON.stringify({ id: 'r1' }), {
										status: 200,
										headers: { 'content-type': 'application/json' }
									})
								: new Response('{}', { status: 404 })
						),
					5
				);
			})
	);

	for (const name of ['pb', 'admin'] as const) {
		it(`lets overlapping requests to one collection all finish on locals.${name}`, async () => {
			const event = {
				...makeEvent('/', '/'),
				fetch: abortableFetch as unknown as typeof fetch
			} as RequestEvent;
			await runHandle(handlePocketbase({ pocketbaseUrl: POCKETBASE_URL }), event);

			const client = event.locals[name];
			const created = await Promise.all(
				['a', 'b', 'c'].map((title) => client.collection('songs' as never).create({ title }))
			);

			expect(created).toHaveLength(3);
		});
	}
});

describe('handlePocketbase signs the superuser in directly', () => {
	const SUPERUSERS = 'pbc_3142635823';

	/** An unsigned JWT with the claims the SDK's auth store reads. */
	const makeToken = (expiresInSeconds: number) => {
		const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
		const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
		return `${encode({ alg: 'HS256' })}.${encode({ id: 'su1', collectionId: SUPERUSERS, type: 'auth', exp })}.sig`;
	};

	const record = {
		id: 'su1',
		collectionId: SUPERUSERS,
		collectionName: '_superusers',
		email: 'admin@example.com'
	};

	/**
	 * PocketBase itself, reached by the global fetch. Each sign-in or refresh
	 * hands out the next token from `tokens`.
	 */
	let upstream: ReturnType<typeof vi.fn>;
	let tokens: string[];

	const upstreamCalls = (suffix: string) =>
		upstream.mock.calls.filter(([url]) => String(url).endsWith(suffix));

	beforeEach(() => {
		tokens = [];
		upstream = vi.fn(async (input: URL | RequestInfo) => {
			const url = String(input);
			if (url.includes('/api/collections/_superusers/auth-')) {
				const token = tokens.shift() ?? makeToken(24 * 60 * 60);
				return new Response(JSON.stringify({ token, record }), {
					status: 200,
					headers: { 'content-type': 'application/json' }
				});
			}
			return new Response('{}', { status: 404 });
		});
		vi.stubGlobal('fetch', upstream);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const config = {
		pocketbaseUrl: POCKETBASE_URL,
		superuserEmail: 'admin@example.com',
		superuserPassword: 'secret'
	};

	it('signs in against pocketbaseUrl with the global fetch, carrying no visitor address', async () => {
		const handle = handlePocketbase(config);
		const event = makeEvent('/', '/', {}, () => '203.0.113.7');

		await runHandle(handle, event);

		// Through `event.fetch` the login would leave by the admin proxy, which
		// stamps the visitor's address on it: PocketBase would then record the
		// superuser as signing in from wherever that visitor was and send a
		// "login from a new location" alert.
		const [login] = upstreamCalls('/api/collections/_superusers/auth-with-password');
		expect(String(login?.[0])).toBe(
			`${POCKETBASE_URL}/api/collections/_superusers/auth-with-password`
		);
		expect(new Headers(login?.[1]?.headers).has('x-forwarded-for')).toBe(false);
		const viaApp = vi
			.mocked(event.fetch)
			.mock.calls.filter(([url]) => String(url).includes('/_superusers/auth-'));
		expect(viaApp).toHaveLength(0);

		// The request's admin client gets the session, and its own calls still
		// say who is asking.
		expect(event.locals.admin.authStore.isValid).toBe(true);
		await event.locals.admin.health.check().catch(() => {});
		const health = vi
			.mocked(event.fetch)
			.mock.calls.find(([url]) => String(url).endsWith('/api/health'));
		expect(new Headers(health?.[1]?.headers).get('x-forwarded-for')).toBe('203.0.113.7');
	});

	it('reuses the cached session for later requests', async () => {
		const handle = handlePocketbase(config);

		await runHandle(
			handle,
			makeEvent('/', '/', {}, () => '203.0.113.7')
		);
		await runHandle(
			handle,
			makeEvent('/', '/', {}, () => '198.51.100.9')
		);

		expect(upstreamCalls('/auth-with-password')).toHaveLength(1);
		expect(upstreamCalls('/auth-refresh')).toHaveLength(0);
	});

	it('refreshes the session before it expires rather than signing in again', async () => {
		const soon = makeToken(30 * 60);
		const renewed = makeToken(24 * 60 * 60);
		tokens = [soon, renewed];
		const handle = handlePocketbase(config);

		await runHandle(handle, makeEvent('/', '/'));
		const event = makeEvent('/', '/');
		await runHandle(handle, event);

		expect(upstreamCalls('/auth-with-password')).toHaveLength(1);
		const [refresh] = upstreamCalls('/auth-refresh');
		expect(new Headers(refresh?.[1]?.headers).get('authorization')).toBe(soon);
		expect(new Headers(refresh?.[1]?.headers).has('x-forwarded-for')).toBe(false);
		expect(event.locals.admin.authStore.token).toBe(renewed);
	});

	it('signs in with the password again once the cached session has expired', async () => {
		tokens = [makeToken(-60)];
		const handle = handlePocketbase(config);

		await runHandle(handle, makeEvent('/', '/'));
		const event = makeEvent('/', '/');
		await runHandle(handle, event);

		expect(upstreamCalls('/auth-refresh')).toHaveLength(0);
		expect(upstreamCalls('/auth-with-password')).toHaveLength(2);
		expect(event.locals.admin.authStore.isValid).toBe(true);
		// PocketBase turns a sign-in down when a token it cannot accept comes with it
		for (const [, init] of upstreamCalls('/auth-with-password')) {
			expect(new Headers(init?.headers).has('authorization')).toBe(false);
		}
	});

	it('signs in with the password when the refresh is refused, without the refused token', async () => {
		tokens = [makeToken(30 * 60)];
		const handle = handlePocketbase(config);
		await runHandle(handle, makeEvent('/', '/'));
		upstream.mockImplementation(async (input: URL | RequestInfo) =>
			String(input).endsWith('/auth-refresh')
				? Response.json(
						{ status: 401, message: 'Missing or invalid authentication.' },
						{ status: 401 }
					)
				: Response.json({ token: makeToken(24 * 60 * 60), record })
		);

		const event = makeEvent('/', '/');
		await runHandle(handle, event);

		expect(upstreamCalls('/auth-refresh')).toHaveLength(1);
		const [, signIn] = upstreamCalls('/auth-with-password');
		expect(new Headers(signIn?.[1]?.headers).has('authorization')).toBe(false);
		expect(event.locals.admin.authStore.isValid).toBe(true);
	});

	it('does not sign in on every request once PocketBase has rejected the credentials', async () => {
		upstream.mockImplementation(async () =>
			Response.json({ status: 400, message: 'Failed to authenticate.', data: {} }, { status: 400 })
		);
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const handle = handlePocketbase(config);
		const now = Date.now();
		const clock = vi.spyOn(Date, 'now').mockReturnValue(now);

		for (let i = 0; i < 5; i++) {
			const event = makeEvent('/', '/');
			const { res } = await runHandle(handle, event);
			expect(res.status).toBe(200);
			expect(event.locals.admin.authStore.token).toBe('');
		}
		expect(upstreamCalls('/auth-with-password')).toHaveLength(1);

		// and tries again a little later, in case they have been put right
		clock.mockReturnValue(now + 11_000);
		await runHandle(handle, makeEvent('/', '/'));
		expect(upstreamCalls('/auth-with-password')).toHaveLength(2);
	});

	it('tries again on the next request when PocketBase was not there to ask', async () => {
		upstream.mockImplementation(async () => {
			throw new TypeError('fetch failed');
		});
		vi.spyOn(console, 'log').mockImplementation(() => {});
		const handle = handlePocketbase(config);

		await runHandle(handle, makeEvent('/', '/'));
		upstream.mockImplementation(async () =>
			Response.json({ token: makeToken(24 * 60 * 60), record })
		);
		const event = makeEvent('/', '/');
		await runHandle(handle, event);

		expect(event.locals.admin.authStore.isValid).toBe(true);
	});

	it('shares one sign-in across a burst of requests', async () => {
		const handle = handlePocketbase(config);
		const events = [makeEvent('/', '/'), makeEvent('/', '/'), makeEvent('/', '/')];

		await Promise.all(events.map((event) => runHandle(handle, event)));

		expect(upstreamCalls('/auth-with-password')).toHaveLength(1);
		for (const event of events) expect(event.locals.admin.authStore.isValid).toBe(true);
	});
});

describe('handlePocketbase OAuth', () => {
	let upstream: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		upstream = vi.fn(async (input: URL | RequestInfo) => {
			const url = input instanceof URL ? input : new URL(String(input));
			if (url.pathname === '/.well-known/oauth-authorization-server') {
				// as PocketBase writes it, for its own Application URL
				return Response.json({
					issuer: 'https://pocketbase.internal',
					authorization_endpoint: 'https://pocketbase.internal/oauth/authorize',
					token_endpoint: 'https://pocketbase.internal/api/oauth/token',
					registration_endpoint: 'https://pocketbase.internal/api/oauth/register',
					code_challenge_methods_supported: ['S256'],
					client_id_metadata_document_supported: true
				});
			}
			return Response.json({ proxied: url.pathname });
		});
		vi.stubGlobal('fetch', upstream);
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const config = {
		pocketbaseUrl: POCKETBASE_URL,
		auth: { protectedRoutes: ['/(app)'] },
		oauth: { enabled: true, authorizePath: '/connect', scopes: ['content:read'] }
	};

	it('serves the metadata for the origin the request came in on', async () => {
		const handle = handlePocketbase(config);
		const event = makeEvent('/.well-known/oauth-authorization-server', null);

		const { res, resolve } = await runHandle(handle, event);

		expect(resolve).not.toHaveBeenCalled();
		expect(res.headers.get('access-control-allow-origin')).toBe('*');
		expect(await res.json()).toEqual({
			issuer: 'http://app.test',
			authorization_endpoint: 'http://app.test/connect',
			token_endpoint: 'http://app.test/api/oauth/token',
			registration_endpoint: 'http://app.test/api/oauth/register',
			code_challenge_methods_supported: ['S256'],
			client_id_metadata_document_supported: true,
			scopes_supported: ['content:read']
		});
	});

	it.each(['/api/oauth/register', '/api/oauth/token', '/api/oauth/revoke'])(
		'proxies %s without a session, with the API off',
		async (path) => {
			const handle = handlePocketbase(config);
			// SvelteKit matches the path to a protected dynamic route
			const { res, resolve } = await runHandle(
				handle,
				makeEvent(path, '/(app)/[team_slug]/[project_slug]')
			);

			expect(resolve).not.toHaveBeenCalled();
			expect(await res.json()).toEqual({ proxied: path });
		}
	);

	it.each(['/api/oauth/introspect', '/api/oauth/consent', '/api/oauth/grants'])(
		'keeps %s for the app itself',
		async (path) => {
			const handle = handlePocketbase(config);
			const { resolve } = await runHandle(handle, makeEvent(path, null));

			expect(resolve).toHaveBeenCalled();
			expect(upstream).not.toHaveBeenCalledWith(
				expect.objectContaining({ pathname: path }),
				expect.anything()
			);
		}
	);

	it('serves none of it unless enabled', async () => {
		const handle = handlePocketbase({ pocketbaseUrl: POCKETBASE_URL });
		for (const path of ['/.well-known/oauth-authorization-server', '/api/oauth/token']) {
			const { resolve } = await runHandle(handle, makeEvent(path, null));
			expect(resolve).toHaveBeenCalled();
		}
	});
});

describe('handlePocketbase keeps the session cookie in step with its token', () => {
	const USERS = '_pb_users_auth_';
	const record = {
		id: 'u1',
		collectionId: USERS,
		collectionName: 'users',
		email: 'ann@example.com'
	};

	/** An unsigned JWT: the SDK only reads `exp`. */
	const makeToken = (expiresInSeconds: number) => {
		const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
		const exp = Math.floor(Date.now() / 1000) + expiresInSeconds;
		return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ id: 'u1', collectionId: USERS, type: 'auth', exp })}.signature`;
	};

	const expiryOf = (token: string) => {
		const { exp } = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString());
		return new Date(exp * 1000).toUTCString();
	};

	const cookieHeader = (token: string) =>
		`pb_auth=${encodeURIComponent(JSON.stringify({ token, record }))}`;

	/** The token and record a `Set-Cookie` for `pb_auth` carries. */
	const sessionIn = (cookie: string) =>
		JSON.parse(decodeURIComponent(cookie.slice('pb_auth='.length, cookie.indexOf(';'))));

	/**
	 * PocketBase as the request's clients reach it, through `event.fetch`. It
	 * turns away any request with a token it does not know, whatever the
	 * endpoint, which is what PocketBase 0.42 does.
	 */
	const makePocketbase = (known: string[], refreshed = makeToken(5 * 24 * 60 * 60)) => {
		const json = (body: object, status = 200) =>
			new Response(JSON.stringify(body), {
				status,
				headers: { 'content-type': 'application/json' }
			});
		return vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
			const authorization = new Headers(init?.headers).get('authorization');
			if (authorization && !known.includes(authorization)) {
				return json({ status: 401, message: 'Missing or invalid authentication.' }, 401);
			}
			const url = String(input);
			if (url.endsWith('/api/collections/users/auth-refresh')) {
				return authorization
					? json({ token: refreshed, record })
					: json({ status: 401, message: 'Missing or invalid authentication.' }, 401);
			}
			if (url.endsWith('/api/collections/users/request-password-reset')) {
				return new Response(null, { status: 204 });
			}
			return json({}, 404);
		});
	};

	const withPocketbase = (event: RequestEvent, pocketbase: ReturnType<typeof makePocketbase>) =>
		({ ...event, fetch: pocketbase as unknown as typeof fetch }) as RequestEvent;

	const refreshes = (pocketbase: ReturnType<typeof makePocketbase>) =>
		pocketbase.mock.calls.filter(([url]) => String(url).endsWith('/auth-refresh'));

	beforeEach(() => {
		vi.spyOn(console, 'warn').mockImplementation(() => {});
	});

	afterEach(() => {
		vi.unstubAllEnvs();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
	});

	const config = { pocketbaseUrl: POCKETBASE_URL, auth: { protectedRoutes: ['/(app)'] } };

	it('drops an expired token: the cookie is cleared and the route gets an empty store', async () => {
		const expired = makeToken(-60);
		const pocketbase = makePocketbase([]);
		const event = withPocketbase(
			makeEvent('/reset', '/(public)/(auth)/reset', { cookie: cookieHeader(expired) }),
			pocketbase
		);

		// The reset form, five days after the visitor signed in. With the expired
		// token still in the store this was a 401 from PocketBase.
		let reset: Promise<unknown> | undefined;
		const { res } = await runHandle(handlePocketbase(config), event, (event) => {
			reset = event.locals.pb.collection('users').requestPasswordReset('ann@example.com');
			return reset;
		});

		expect(event.locals.pb.authStore.token).toBe('');
		await expect(reset).resolves.toBe(true);
		for (const [, init] of pocketbase.mock.calls) {
			expect(new Headers(init?.headers).has('authorization')).toBe(false);
		}
		// an expired token is not worth a refresh
		expect(refreshes(pocketbase)).toHaveLength(0);

		const [cleared, ...others] = sessionCookies(res);
		expect(others).toHaveLength(0);
		expect(cleared).toMatch(/^pb_auth=; Max-Age=0; Path=\//);
	});

	it('drops a token that is not a token at all', async () => {
		const event = makeEvent('/', '/', { cookie: cookieHeader('garbage') });

		const { res } = await runHandle(handlePocketbase(config), event);

		expect(event.locals.pb.authStore.token).toBe('');
		expect(sessionCookies(res)).toEqual([expect.stringMatching(/^pb_auth=; Max-Age=0;/)]);
	});

	it('clears the cookie on the redirect away from a protected page', async () => {
		const event = makeEvent('/dashboard', '/(app)/dashboard', {
			cookie: cookieHeader(makeToken(-60))
		});

		const { res, resolve } = await runHandle(handlePocketbase(config), event);

		expect(resolve).not.toHaveBeenCalled();
		expect(res.status).toBe(302);
		expect(sessionCookies(res)).toEqual([expect.stringMatching(/^pb_auth=;/)]);
	});

	it('re-issues the cookie of a live session with the refreshed token and its expiry', async () => {
		const current = makeToken(60 * 60);
		const refreshed = makeToken(5 * 24 * 60 * 60);
		const pocketbase = makePocketbase([current], refreshed);
		const event = withPocketbase(
			makeEvent('/', '/', { cookie: cookieHeader(current) }),
			pocketbase
		);

		const { res } = await runHandle(handlePocketbase(config), event);

		expect(event.locals.pb.authStore.token).toBe(refreshed);
		const [cookie, ...others] = sessionCookies(res);
		expect(others).toHaveLength(0);
		expect(sessionIn(cookie!)).toEqual({ token: refreshed, record });
		// It lasts as long as the token it carries, so a session that is used
		// keeps moving its end forward.
		expect(cookie).toContain(`; Expires=${expiryOf(refreshed)}`);
		expect(cookie).not.toMatch(/max-age/i);
		expect(cookie).toMatch(/; Path=\/(;|$)/);
		expect(cookie).toContain('; HttpOnly');
		expect(cookie).toContain('; SameSite=Lax');
	});

	it.each(['development', 'test', 'production'])(
		'leaves Secure to SvelteKit when NODE_ENV is %s',
		async (env) => {
			// SvelteKit turns it on unless the app runs in dev or on localhost over
			// http, and its dev server does not always run with NODE_ENV=development.
			// Set from NODE_ENV here, the cookie came back Secure over plain http
			// under `vela test:server`, and the client dropped it.
			vi.stubEnv('NODE_ENV', env);
			const live = makeToken(60 * 60);
			const set = vi.fn();
			const remove = vi.fn();
			const cookies = { set, delete: remove } as unknown as RequestEvent['cookies'];

			await runHandle(handlePocketbase(config), {
				...withPocketbase(
					makeEvent('/', '/', { cookie: cookieHeader(live) }),
					makePocketbase([live])
				),
				cookies,
				locals: {}
			} as RequestEvent).catch(() => {});
			await runHandle(handlePocketbase(config), {
				...makeEvent('/', '/', { cookie: cookieHeader(makeToken(-60)) }),
				cookies,
				locals: {}
			} as RequestEvent).catch(() => {});

			expect(set).toHaveBeenCalledTimes(1);
			expect(remove).toHaveBeenCalledTimes(1);
			for (const options of [set.mock.calls[0]![2], remove.mock.calls[0]![1]]) {
				expect(options).toMatchObject({ path: '/', httpOnly: true, sameSite: 'lax' });
				expect(options).not.toHaveProperty('secure');
			}
		}
	);

	it('keeps a record that the SDK could not write as a cookie itself', async () => {
		// `authStore.getCookie()` cuts this record at the `=` and throws on the name.
		const refreshedRecord = { ...record, name: 'Łukasz', website: 'https://example.com/?a=b;c' };
		const current = makeToken(60 * 60);
		const refreshed = makeToken(5 * 24 * 60 * 60);
		const pocketbase = vi.fn(async (input: URL | RequestInfo) =>
			String(input).endsWith('/auth-refresh')
				? Response.json({ token: refreshed, record: refreshedRecord })
				: new Response('{}', { status: 404 })
		);
		const event = {
			...makeEvent('/', '/', { cookie: cookieHeader(current) }),
			fetch: pocketbase as unknown as typeof fetch
		} as RequestEvent;

		const { res } = await runHandle(handlePocketbase(config), event);

		expect(sessionIn(sessionCookies(res)[0]!)).toEqual({
			token: refreshed,
			record: refreshedRecord
		});
	});

	it('ends a session PocketBase no longer accepts', async () => {
		// not expired, but refused: the user was deleted, or its tokens revoked
		const revoked = makeToken(60 * 60);
		const pocketbase = makePocketbase([]);
		const event = withPocketbase(
			makeEvent('/', '/', { cookie: cookieHeader(revoked) }),
			pocketbase
		);

		const { res } = await runHandle(handlePocketbase(config), event);

		expect(refreshes(pocketbase)).toHaveLength(1);
		expect(event.locals.pb.authStore.token).toBe('');
		expect(sessionCookies(res)).toEqual([expect.stringMatching(/^pb_auth=; Max-Age=0;/)]);
	});

	it('sets no session cookie on a request that brought none', async () => {
		const event = makeEvent('/', '/');

		const { res } = await runHandle(handlePocketbase(config), event);

		expect(event.locals.pb.authStore.token).toBe('');
		expect(sessionCookies(res)).toHaveLength(0);
		expect(res.headers.has('set-cookie')).toBe(false);
	});

	it('lets a route that signs the visitor in replace the cookie it cleared', async () => {
		// Signing in again while the browser still has a cookie PocketBase refuses.
		// The cleared cookie used to be `set` on the response after the route ran,
		// which threw away every cookie the route had set, the new session included.
		const pocketbase = makePocketbase([]);
		const event = withPocketbase(
			makeEvent('/login', '/(public)/(auth)/login', { cookie: cookieHeader(makeToken(60 * 60)) }),
			pocketbase
		);
		const signedIn = makeToken(5 * 24 * 60 * 60);

		const { res } = await runHandle(handlePocketbase(config), event, (event) => {
			event.locals.pb.authStore.save(signedIn, record);
			event.cookies.set('pb_auth', JSON.stringify({ token: signedIn, record }), { path: '/' });
			event.cookies.set('flash', 'welcome', { path: '/' });
		});

		const [cookie, ...others] = sessionCookies(res);
		expect(others).toHaveLength(0);
		expect(sessionIn(`${cookie};`)).toEqual({ token: signedIn, record });
		expect(res.headers.getSetCookie()).toContainEqual(expect.stringMatching(/^flash=welcome/));
	});

	it('lets a route that signs the visitor out have the last word over the re-issue', async () => {
		const current = makeToken(60 * 60);
		const pocketbase = makePocketbase([current]);
		const event = withPocketbase(
			makeEvent('/logout', '/(public)/(auth)/logout', { cookie: cookieHeader(current) }),
			pocketbase
		);

		const { res } = await runHandle(handlePocketbase(config), event, (event) => {
			event.locals.pb.authStore.clearCookie(event.cookies);
		});

		expect(sessionCookies(res)).toEqual([expect.stringMatching(/^pb_auth=; Max-Age=0;/)]);
	});

	describe('signing in with an OAuth2 provider', () => {
		const signedIn = makeToken(5 * 24 * 60 * 60);

		beforeEach(() => {
			// `proxy()` reaches PocketBase with the global fetch
			vi.stubGlobal(
				'fetch',
				vi.fn(async () =>
					Response.json({ token: signedIn, record, meta: { id: 'g1', email: record.email } })
				)
			);
		});

		it('writes a cookie that expires with the token, not thirty days on', async () => {
			const event = makeEvent('/api/collections/users/auth-with-oauth2', null);
			const request = new Request(event.url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({ provider: 'google', code: 'c' })
			});

			const { res, resolve } = await runHandle(handlePocketbase(config), {
				...event,
				request
			} as RequestEvent);

			expect(resolve).not.toHaveBeenCalled();
			const [cookie, ...others] = sessionCookies(res);
			expect(others).toHaveLength(0);
			expect(sessionIn(cookie!)).toEqual({ token: signedIn, record });
			expect(cookie).toContain(`; Expires=${expiryOf(signedIn)}`);
			expect(cookie).not.toMatch(/max-age/i);
		});

		/** The sign-in request of the SDK's OAuth2 popup flow, with PocketBase behind `event.fetch`. */
		const oauthSignIn = (body: string, pocketbase: ReturnType<typeof vi.fn>) => {
			const event = makeEvent('/api/collections/users/auth-with-oauth2', null);
			const request = new Request(event.url, {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body
			});
			return runHandle(handlePocketbase(config), {
				...event,
				request,
				fetch: pocketbase as unknown as typeof fetch
			} as RequestEvent);
		};

		/** A project with `oauth_accounts`, whose records cannot be written. */
		const brokenBookkeeping = () =>
			vi.fn(async (input: URL | RequestInfo, init?: RequestInit) => {
				const url = String(input);
				if (url.endsWith('/api/collections/oauth_accounts')) {
					return Response.json({ id: 'c1', name: 'oauth_accounts' });
				}
				if (url.includes('/api/collections/oauth_accounts/records')) {
					return init?.method === 'POST'
						? Response.json({ status: 400, message: 'Failed to create record.' }, { status: 400 })
						: Response.json({ page: 1, perPage: 1, totalItems: 0, items: [] });
				}
				return new Response('{}', { status: 404 });
			});

		it('still signs the visitor in when the provider account cannot be recorded', async () => {
			// PocketBase has already signed them in. A value too long for its
			// `oauth_accounts` field used to turn that into a 500.
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const pocketbase = brokenBookkeeping();

			const { res } = await oauthSignIn(
				JSON.stringify({ provider: 'google', code: 'c' }),
				pocketbase
			);

			expect(res.status).toBe(200);
			expect(sessionIn(sessionCookies(res)[0]!)).toEqual({ token: signedIn, record });
			expect(console.error).toHaveBeenCalled();
		});

		it('looks the provider account up by value, whatever the provider is called', async () => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
			const pocketbase = brokenBookkeeping();

			await oauthSignIn(JSON.stringify({ provider: 'x" || user != "', code: 'c' }), pocketbase);

			const lookup = pocketbase.mock.calls
				.map(([url]) => new URL(String(url), 'http://app.test'))
				.find((url) => url.pathname.endsWith('/oauth_accounts/records'));
			expect(lookup?.searchParams.get('filter')).toBe(
				'user = "u1" && provider = "x\\" || user != \\""'
			);
		});

		it.each([
			['not JSON', '<xml/>'],
			['JSON without a provider', '{}'],
			['empty', '']
		])("hands PocketBase's answer back when the body is %s", async (_name, body) => {
			vi.stubGlobal(
				'fetch',
				vi.fn(async () =>
					Response.json({ status: 400, message: 'Something went wrong.' }, { status: 400 })
				)
			);

			const { res } = await oauthSignIn(
				body,
				vi.fn(async () => new Response('{}', { status: 404 }))
			);

			expect(res.status).toBe(400);
			expect(sessionCookies(res)).toHaveLength(0);
		});
	});

	describe('more than one pb_auth cookie', () => {
		it('takes the one that is still good', async () => {
			// A browser sends every cookie of that name it holds, oldest first. A
			// dead one in front (set for another path or domain, so no response to
			// this one clears it) used to hide the live one for good.
			const live = makeToken(60 * 60);
			const refreshed = makeToken(5 * 24 * 60 * 60);
			const pocketbase = makePocketbase([live], refreshed);
			const cookie = [cookieHeader(makeToken(-60)), 'theme=dark', cookieHeader(live)].join('; ');
			const event = withPocketbase(makeEvent('/', '/', { cookie }), pocketbase);

			const { res } = await runHandle(handlePocketbase(config), event);

			expect(event.locals.pb.authStore.token).toBe(refreshed);
			expect(sessionIn(sessionCookies(res)[0]!)).toEqual({ token: refreshed, record });
		});

		it('clears the session when none of them is', async () => {
			const cookie = [cookieHeader(makeToken(-60)), cookieHeader('garbage'), 'pb_auth='].join('; ');
			const event = makeEvent('/', '/', { cookie });

			const { res } = await runHandle(handlePocketbase(config), event);

			expect(event.locals.pb.authStore.token).toBe('');
			expect(sessionCookies(res)).toEqual([expect.stringMatching(/^pb_auth=; Max-Age=0;/)]);
		});
	});

	describe('PocketBase does not answer the refresh', () => {
		const unavailable = [
			['is unreachable', async () => Promise.reject(new TypeError('fetch failed'))],
			['fails', async () => Response.json({ message: 'Internal Error' }, { status: 500 })],
			[
				'is rate limiting',
				async () => Response.json({ status: 429, message: 'Too Many Requests.' }, { status: 429 })
			]
		] as const;

		beforeEach(() => {
			vi.spyOn(console, 'error').mockImplementation(() => {});
		});

		it.each(unavailable)('keeps the cookie when PocketBase %s', async (_name, answer) => {
			const event = {
				...makeEvent('/', '/', { cookie: cookieHeader(makeToken(60 * 60)) }),
				fetch: vi.fn(answer) as unknown as typeof fetch
			} as RequestEvent;

			const { res } = await runHandle(handlePocketbase(config), event);

			expect(res.status).toBe(200);
			// nobody's request, since nothing vouched for the cookie
			expect(event.locals.pb.authStore.token).toBe('');
			expect(event.locals.pb.authStore.record).toBeNull();
			expect(sessionCookies(res)).toHaveLength(0);
		});

		it.each(unavailable)(
			'asks to try a protected page again when PocketBase %s',
			async (_name, answer) => {
				const event = {
					...makeEvent('/dashboard', '/(app)/dashboard', {
						cookie: cookieHeader(makeToken(60 * 60))
					}),
					fetch: vi.fn(answer) as unknown as typeof fetch
				} as RequestEvent;

				const { res, resolve } = await runHandle(handlePocketbase(config), event);

				expect(resolve).not.toHaveBeenCalled();
				expect(res.status).toBe(503);
				expect(res.headers.get('retry-after')).toBe('5');
				expect(res.headers.has('set-cookie')).toBe(false);
			}
		);

		it.each(unavailable)(
			'leaves the refresh-token route cookie alone when PocketBase %s',
			async (_name, answer) => {
				const event = {
					...makeEvent('/admin/api/refresh-token', null, {
						cookie: cookieHeader(makeToken(60 * 60))
					}),
					fetch: vi.fn(answer) as unknown as typeof fetch
				} as RequestEvent;

				const { res } = await runHandle(handlePocketbase(config), event);

				expect(res.status).toBe(503);
				expect(res.headers.has('set-cookie')).toBe(false);
			}
		);
	});

	describe('the refresh-token route', () => {
		const refreshToken = (token: string, pocketbase: ReturnType<typeof makePocketbase>) =>
			runHandle(
				handlePocketbase(config),
				withPocketbase(
					makeEvent('/admin/api/refresh-token', null, { cookie: cookieHeader(token) }),
					pocketbase
				)
			);

		it('answers an expired token with an empty, expired cookie', async () => {
			const pocketbase = makePocketbase([]);

			const { res } = await refreshToken(makeToken(-60), pocketbase);

			expect(refreshes(pocketbase)).toHaveLength(0);
			const [cookie, ...others] = sessionCookies(res);
			expect(others).toHaveLength(0);
			expect(sessionIn(cookie!)).toEqual({ token: '', record: null });
			expect(cookie).toContain('; Expires=Thu, 01 Jan 1970 00:00:00 GMT');
		});

		it('answers a live session with the refreshed token and its expiry', async () => {
			const current = makeToken(60 * 60);
			const refreshed = makeToken(5 * 24 * 60 * 60);

			const { res } = await refreshToken(current, makePocketbase([current], refreshed));

			const [cookie] = sessionCookies(res);
			expect(sessionIn(cookie!)).toEqual({ token: refreshed, record });
			expect(cookie).toContain(`; Expires=${expiryOf(refreshed)}`);
		});
	});
});
