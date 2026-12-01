import { getRequestEvent } from '$app/server';
import { error } from '@sveltejs/kit';

// Imported by the package's own name so it resolves to the module the
// generated .svelte-kit/pocketbase/$types.d.ts augments with `Models`.
// @ts-ignore
import type { Models } from '@velastack/pocketbase';

/**
 * The signed-in user of the current request, or a 401.
 *
 * Call it first in anything that needs a session and cannot count on
 * `protectedRoutes` for one, which is every remote function. `protectedRoutes`
 * goes by `event.route.id`: for a page or an endpoint that is where the code
 * lives, but a `query` has none, and for a `form` or a `command` it is the page
 * the browser says it called from, in a header the browser writes. Whoever
 * sends the request decides what it says.
 *
 * ```ts
 * export const renameProject = command(schema, async ({ id, name }) => {
 * 	const user = requireUser();
 * 	// from here on there is a user, and `user.id` is theirs
 * });
 * ```
 *
 * The user is the one `handlePocketbase` verified for this request: the record
 * PocketBase returned for the session token, never what the cookie claims.
 * When PocketBase could not be asked, there is no user, and this throws.
 *
 * It throws `error(401)` and does not redirect: a `command` cannot redirect,
 * and a page that wants to send the visitor to the login page is better served
 * by `protectedRoutes`, which also brings them back afterwards.
 */
export const requireUser = (): Models['users'] => {
	const { locals } = getRequestEvent();
	const store = locals.pb?.authStore;
	const user = store?.isValid ? store.record : null;

	if (!user) error(401, 'Unauthorized');

	return user as Models['users'];
};
