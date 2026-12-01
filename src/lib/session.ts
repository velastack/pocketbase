import { getTokenPayload, type SvelteKitAuthStore } from 'pocketbase-sveltekit';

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
