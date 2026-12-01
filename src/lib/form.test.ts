import { describe, it, expect, vi } from 'vitest';
import { ClientResponseError } from 'pocketbase-sveltekit';

// The real module only loads under Vite (it reaches `$app/server`): see
// entry-points.test.ts. This is its `setError`, as far as these helpers go.
vi.mock('sveltekit-superforms/server', () => ({
	setError: (
		form: { errors: Record<string, string[]>; valid: boolean },
		path: string,
		text: string
	) => {
		(form.errors[path] ??= []).push(text);
		form.valid = false;
	}
}));

const { setDefaultData, setPocketbaseErrors } = await import('./form.js');

const makeForm = (data: Record<string, unknown> = { email: '', name: '' }) =>
	({ data, errors: {} as Record<string, string[]>, valid: true }) as any;

describe('setPocketbaseErrors', () => {
	it("puts PocketBase's field errors on the form", () => {
		const form = makeForm();
		const error = new ClientResponseError({
			status: 400,
			data: {
				message: 'Failed to create record.',
				data: {
					email: {
						code: 'validation_not_unique',
						message: 'The email is invalid or already in use.'
					},
					name: { code: 'validation_required', message: 'Cannot be blank.' }
				}
			}
		});

		expect(setPocketbaseErrors(form, error)).toBe(true);
		expect(form.errors).toEqual({
			email: ['The email is invalid or already in use.'],
			name: ['Cannot be blank.']
		});
	});

	it.each([
		[
			'PocketBase refused the request outright',
			new ClientResponseError({
				status: 403,
				data: { message: 'Only superusers can perform this action.', data: {} }
			})
		],
		['PocketBase was not reachable', new ClientResponseError(new TypeError('fetch failed'))],
		[
			'the proxy answered with something else',
			new ClientResponseError({ status: 502, data: 'Bad Gateway' })
		],
		[
			'the error is not from PocketBase',
			new TypeError("Cannot read properties of undefined (reading 'id')")
		],
		['a string was thrown', 'nope'],
		['nothing was thrown', undefined],
		['null was thrown', null]
	])('sets nothing, and says so, when %s', (_name, error) => {
		const form = makeForm();

		// This runs inside a `catch`. Throwing here turns a handled failure into a 500.
		expect(setPocketbaseErrors(form, error)).toBe(false);
		expect(form.errors).toEqual({});
		expect(form.valid).toBe(true);
	});

	it('skips a field whose error has no message', () => {
		const form = makeForm();
		const error = {
			response: { data: { email: { code: 'x' }, name: null, age: { message: 'Too young.' } } }
		};

		expect(setPocketbaseErrors(form, error)).toBe(true);
		expect(form.errors).toEqual({ age: ['Too young.'] });
	});
});

describe('setDefaultData', () => {
	it("fills the form's own fields from the record, and only those", () => {
		const form = makeForm({ email: '', name: 'typed', bio: 'kept' });

		setDefaultData(form, {
			email: 'ann@example.com',
			name: '',
			id: 'u1',
			password: 'x',
			bio: undefined
		});

		expect(form.data).toEqual({ email: 'ann@example.com', name: '', bio: 'kept' });
	});
});
