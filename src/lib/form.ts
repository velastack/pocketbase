// Imported from the /server entry, not the package root. These are server-side
// helpers for `+page.server.ts` actions, and the root entry re-exports
// SuperDebug.svelte — which makes this module unloadable by Node whenever a
// bundler externalises it for SSR.
import { setError, type SuperValidated } from 'sveltekit-superforms/server';

export const setDefaultData = (form: SuperValidated<any, any>, record: Record<string, unknown>) => {
	Object.keys(form.data).forEach((key) => {
		if (record[key] !== undefined) {
			form.data[key] = record[key];
		}
	});
};

/**
 * Put the field errors of a failed PocketBase call on the form.
 *
 * Returns whether there were any. Not every failure names a field: a request
 * PocketBase refuses outright (403, 404, 429), or one that never reached it,
 * has none, and the form would come back failed with nothing to show for it.
 * When this returns false, say something yourself:
 *
 * ```ts
 * if (!setPocketbaseErrors(form, error)) {
 * 	return message(form, { type: 'error', text: 'Could not save.' }, { status: 400 });
 * }
 * return fail(400, { form });
 * ```
 */
export const setPocketbaseErrors = (form: SuperValidated<any, any>, error: unknown): boolean => {
	// Anything can be thrown in the `try` this is called from: an error that is
	// not PocketBase's has no `response`, and a network failure has no `data`.
	const data = (error as { response?: { data?: unknown } } | null | undefined)?.response?.data;
	if (!data || typeof data !== 'object') return false;

	let found = false;
	for (const [key, detail] of Object.entries(data)) {
		const text = (detail as { message?: unknown } | null)?.message;
		if (typeof text !== 'string' || !text) continue;
		setError(form, key, text);
		found = true;
	}
	return found;
};
