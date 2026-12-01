import type { RequestEvent } from '@sveltejs/kit';
import { cookieParse, cookieSerialize, getTokenPayload } from 'pocketbase-sveltekit';
import type { handlePocketbase } from '../src/lib/middleware.js';

type Handle = ReturnType<typeof handlePocketbase>;

/** The app's own code for a request: a load function, a form action, an endpoint. */
export type Route = (event: RequestEvent) => unknown;

export type RequestInitLike = {
	method?: string;
	headers?: Record<string, string>;
	body?: BodyInit | null;
	/** `event.route.id`: the route SvelteKit matched, or null for none. */
	routeId?: string | null;
	route?: Route;
	address?: string;
};

type SetCookieOptions = {
	path?: string;
	domain?: string;
	maxAge?: number;
	expires?: Date;
	httpOnly?: boolean;
	secure?: boolean;
	sameSite?: boolean | 'lax' | 'strict' | 'none';
	encode?: (value: string) => string;
};

/**
 * SvelteKit's `event.cookies`, as far as the hook and the generated pages use
 * it. What a request sets is kept by path and name, so a later `set` or
 * `delete` of the same cookie replaces the earlier one; `get` sees what was
 * set during the request before what the browser sent.
 */
const makeCookies = (header: string) => {
	const sent = cookieParse(header);
	const written = new Map<string, { name: string; value: string; options: SetCookieOptions }>();
	const defaults: SetCookieOptions = { httpOnly: true, path: '/', sameSite: 'lax', secure: true };

	const set = (name: string, value: string, options: SetCookieOptions = {}) => {
		const merged = { ...defaults, ...options };
		written.set(`${merged.path}?${name}`, { name, value, options: merged });
	};

	return {
		get: (name: string): string | undefined => {
			const own = [...written.values()].find((cookie) => cookie.name === name);
			return own ? own.value || undefined : sent[name];
		},
		set,
		delete: (name: string, options: SetCookieOptions = {}) =>
			set(name, '', { ...options, maxAge: 0 }),
		/** The `Set-Cookie` headers of everything written, as SvelteKit adds them after `resolve`. */
		headers: () =>
			[...written.values()].map(({ name, value, options: { encode, ...options } }) =>
				cookieSerialize(name, value, {
					...options,
					...(encode ? { encode: (raw) => encode(String(raw)) } : {})
				})
			)
	};
};

export type TestApp = {
	origin: string;
	handle: Handle;
	/** One request, with exactly the headers given. */
	request: (
		path: string,
		init?: RequestInitLike
	) => Promise<{ res: Response; event: RequestEvent }>;
};

/**
 * Enough of SvelteKit to run the hook the way an app does. `event.fetch` for
 * a path on the app's own origin goes back through the hook, as SvelteKit's
 * does: that is how `locals.pb`, whose base URL is the admin path, reaches
 * PocketBase through the proxy.
 */
export const makeApp = (handle: Handle, origin = 'https://app.test'): TestApp => {
	const request: TestApp['request'] = async (path, init = {}) => {
		const url = new URL(path, origin);
		const headers = new Headers(init.headers);
		const hasBody = init.body !== undefined && init.body !== null;
		const req = new Request(url, {
			method: init.method ?? (hasBody ? 'POST' : 'GET'),
			headers,
			body: init.body ?? null,
			...(hasBody ? { duplex: 'half' } : {})
		} as RequestInit);
		const cookies = makeCookies(headers.get('cookie') ?? '');
		const address = init.address ?? '203.0.113.7';

		const eventFetch = async (input: URL | RequestInfo, fetchInit?: RequestInit) => {
			const target = new URL(input instanceof Request ? input.url : String(input), url);
			if (target.origin !== url.origin) return fetch(input, fetchInit);
			// A request of the app to itself carries the visitor's cookies.
			const subHeaders = new Headers(fetchInit?.headers);
			if (!subHeaders.has('cookie') && headers.has('cookie')) {
				subHeaders.set('cookie', headers.get('cookie')!);
			}
			try {
				const { res } = await request(target.pathname + target.search, {
					method: fetchInit?.method,
					headers: Object.fromEntries(subHeaders),
					body: (fetchInit?.body as BodyInit | null | undefined) ?? undefined,
					routeId: null,
					address
				});
				return res;
			} catch {
				// SvelteKit answers a hook that threw with its error page
				return Response.json({ message: 'Internal Error' }, { status: 500 });
			}
		};

		const event = {
			url,
			request: req,
			route: { id: init.routeId === undefined ? '/' : init.routeId },
			fetch: eventFetch as typeof fetch,
			locals: {},
			cookies: cookies as unknown as RequestEvent['cookies'],
			params: {},
			platform: undefined,
			getClientAddress: () => address,
			isDataRequest: false,
			isSubRequest: false,
			setHeaders: () => {}
		} as unknown as RequestEvent;

		const resolve = async () => {
			const out = init.route ? await init.route(event) : undefined;
			// no route of the app's own matched a request the hook let through
			const res =
				out instanceof Response
					? new Response(out.body, out)
					: new Response(init.routeId === null ? 'Not found' : 'page', {
							status: init.routeId === null ? 404 : 200
						});
			for (const cookie of cookies.headers()) res.headers.append('set-cookie', cookie);
			return res;
		};

		const res = await handle({ event, resolve });
		return { res, event };
	};

	return { origin, handle, request };
};

/**
 * A browser's cookie jar, for following a visitor across requests. It keeps
 * what a response sets and drops what a response expires, the way a browser
 * does, including a cookie whose `Expires` has passed by the time of the next
 * request.
 */
export const makeBrowser = (app: TestApp) => {
	const jar = new Map<string, { value: string; expires: number | null }>();

	const store = (res: Response) => {
		for (const header of res.headers.getSetCookie()) {
			const [pair = '', ...attributes] = header.split(';').map((part) => part.trim());
			const name = pair.slice(0, pair.indexOf('='));
			const value = pair.slice(pair.indexOf('=') + 1);
			let expires: number | null = null;
			for (const attribute of attributes) {
				const [key = '', attributeValue = ''] = attribute.split('=');
				if (key.toLowerCase() === 'expires') expires = Date.parse(attributeValue);
			}
			// Max-Age wins over Expires
			for (const attribute of attributes) {
				const [key = '', attributeValue = ''] = attribute.split('=');
				if (key.toLowerCase() === 'max-age') expires = Date.now() + Number(attributeValue) * 1000;
			}
			if (!value || (expires !== null && expires <= Date.now())) jar.delete(name);
			else jar.set(name, { value, expires });
		}
	};

	const header = () => {
		for (const [name, cookie] of jar) {
			if (cookie.expires !== null && cookie.expires <= Date.now()) jar.delete(name);
		}
		return [...jar].map(([name, cookie]) => `${name}=${cookie.value}`).join('; ');
	};

	return {
		request: async (path: string, init: RequestInitLike = {}) => {
			const cookie = header();
			const result = await app.request(path, {
				...init,
				headers: { ...(cookie ? { cookie } : {}), ...init.headers }
			});
			store(result.res);
			return result;
		},
		/** The raw value of a cookie the browser holds, or undefined. */
		cookie: (name: string) => jar.get(name)?.value,
		/** Put a cookie in the jar, as if an earlier response had set it. */
		setCookie: (name: string, value: string) => jar.set(name, { value, expires: null }),
		/** The token the browser's session cookie carries, or '' when it has none. */
		sessionToken: (): string => {
			const raw = jar.get('pb_auth')?.value;
			if (!raw) return '';
			try {
				return JSON.parse(decodeURIComponent(raw)).token ?? '';
			} catch {
				return '';
			}
		}
	};
};

export type TestBrowser = ReturnType<typeof makeBrowser>;

/**
 * The login action the auth patterns generate: sign in on `locals.pb` and
 * write the cookie with the token's expiry.
 */
export const signIn =
	(email: string, password: string): Route =>
	async ({ locals, cookies }) => {
		try {
			await locals.pb.collection('users').authWithPassword(email, password);
		} catch (error: any) {
			return Response.json({ message: error.response?.message ?? null }, { status: error.status });
		}
		cookies.set('pb_auth', locals.pb.authStore.getCookie(), {
			path: '/',
			httpOnly: true,
			sameSite: 'lax',
			secure: true,
			expires: new Date(getTokenPayload(locals.pb.authStore.token).exp * 1000)
		});
		return new Response(null, { status: 303, headers: { location: '/dashboard' } });
	};

/** The logout endpoint the auth patterns generate. */
export const signOut: Route = ({ locals, cookies }) => {
	locals.pb.authStore.clear();
	locals.pb.authStore.clearCookie(cookies);
	return new Response(null, { status: 303, headers: { location: '/' } });
};

/** A `pb_auth` cookie value: `encodeURIComponent` of the JSON the SDK stores. */
export const sessionCookie = (token: string, record: unknown = null) =>
	encodeURIComponent(JSON.stringify({ token, record }));

/** An unsigned token with the claims of a `users` auth token. */
export const forgeToken = (claims: Record<string, unknown>) => {
	const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
	return `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ type: 'auth', collectionId: '_pb_users_auth_', ...claims })}.signature`;
};
