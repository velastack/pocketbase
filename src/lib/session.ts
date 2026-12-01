import {
	cookieParse,
	getTokenPayload,
	isTokenExpired,
	type SvelteKitAuthStore
} from 'pocketbase-sveltekit';

/** The cookie the session travels in: the SDK's default name. */
export const SESSION_COOKIE = 'pb_auth';

/**
 * When a token stops being accepted, which is when its cookie should go too.
 * A cookie that outlives its token is sent on every request and gets each one
 * turned away by PocketBase.
 */
export const sessionExpiry = (token: string): Date | undefined => {
	const { exp } = getTokenPayload(token);
	return typeof exp === 'number' ? new Date(exp * 1000) : undefined;
};

/**
 * The store as the value of its cookie, for `event.cookies.set`. This is what
 * `exportToCookie` writes, record cut down to fit when the whole would be too
 * long for a browser to keep, read back out of the encoded cookie. The SDK's
 * own `getCookie()` serializes the JSON unencoded: it cuts the value at the
 * first `=` or `;` in a record, and throws on a character outside Latin-1.
 */
export const sessionCookieValue = (store: SvelteKitAuthStore): string => {
	const [pair = ''] = store.exportToCookie().split(';');
	return decodeURIComponent(pair.slice(pair.indexOf('=') + 1));
};

/**
 * Whether a failed call was PocketBase turning the token down, as opposed to
 * PocketBase not answering: unreachable (no status), failing (5xx), or asking
 * the caller to slow down (408, 429). Only the first says anything about the
 * session.
 */
export const refusedByPocketbase = (error: unknown): boolean => {
	const status = (error as { status?: unknown } | null)?.status;
	return (
		typeof status === 'number' && status >= 400 && status < 500 && status !== 408 && status !== 429
	);
};

/** The value of every cookie called `name` in a `Cookie` header, in order. */
const cookieValues = (header: string, name: string): string[] =>
	header
		.split(';')
		.map((pair) => pair.trim())
		.filter((pair) => pair.startsWith(`${name}=`))
		.map((pair) => pair.slice(name.length + 1));

/**
 * Load the session from a `Cookie` header. A browser can hold more than one
 * `pb_auth` (set for different paths or domains) and sends them all; the SDK
 * reads the first and stops. When that one is dead and another is not, the
 * visitor would be signed out on every request, with a cookie no response to
 * this path clears. So the first that carries an unexpired token is taken,
 * and the first of all when none does.
 */
export const loadSession = (store: SvelteKitAuthStore, header: string): void => {
	try {
		store.loadFromCookie(header);
	} catch {
		// pocketbase-sveltekit 0.29.0 and earlier throw on a cookie whose value
		// is the JSON `null`. A cookie is the browser's to send: it never gets
		// to be a 500.
		store.clear();
	}
	if (store.isValid) return;

	for (const value of cookieValues(header, SESSION_COOKIE).slice(1)) {
		const { token, record } = (() => {
			try {
				const data = JSON.parse(cookieParse(`${SESSION_COOKIE}=${value}`)[SESSION_COOKIE]);
				return data && typeof data === 'object' ? data : {};
			} catch {
				return {};
			}
		})();
		if (typeof token === 'string' && !isTokenExpired(token)) {
			store.save(token, record && typeof record === 'object' ? record : null);
			return;
		}
	}
};
