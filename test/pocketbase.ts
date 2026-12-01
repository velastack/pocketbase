import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getBinaryPath } from 'pocketbase-server';
import PocketBase from 'pocketbase-sveltekit';

export const SUPERUSER = { email: 'admin@example.com', password: 'integration-test' };

const freePort = () =>
	new Promise<number>((resolve, reject) => {
		const server = createServer();
		server.once('error', reject);
		server.listen(0, '127.0.0.1', () => {
			const { port } = server.address() as { port: number };
			server.close(() => resolve(port));
		});
	});

export type TestPocketbase = {
	url: string;
	/** A superuser client, straight to PocketBase. */
	admin: PocketBase;
	/** Stop the server, keeping its data: what a deploy or a crash looks like. */
	stop: () => Promise<void>;
	/** Start it again on the same address. */
	start: () => Promise<void>;
	/** Stop it for good and delete its data. */
	destroy: () => Promise<void>;
};

/**
 * A real PocketBase, on a data directory of its own, with one superuser. The
 * tests that use it see what PocketBase actually answers, which is where the
 * mocks in `src/lib` were wrong before: they did not know that PocketBase 0.42
 * turns away every request that carries a token it cannot accept.
 */
export const startPocketbase = async (): Promise<TestPocketbase> => {
	const bin = getBinaryPath();
	const root = mkdtempSync(join(tmpdir(), 'velastack-pocketbase-it-'));
	// Everything PocketBase writes goes under `root`. Left to its defaults it
	// puts the migrations for each collection a test creates next to the data
	// directory, where the next run's server would pick them up.
	const dirs = [
		'--dir',
		join(root, 'data'),
		'--migrationsDir',
		join(root, 'migrations'),
		'--hooksDir',
		join(root, 'hooks')
	];
	const port = await freePort();
	const url = `http://127.0.0.1:${port}`;

	const upsert = spawnSync(
		bin,
		['superuser', 'upsert', SUPERUSER.email, SUPERUSER.password, ...dirs],
		{ encoding: 'utf8' }
	);
	if (upsert.status !== 0) {
		throw new Error(`pocketbase superuser upsert failed: ${upsert.stderr || upsert.stdout}`);
	}

	let child: ChildProcess | null = null;

	const start = async () => {
		if (child && child.exitCode === null) return;
		const started = spawn(bin, ['serve', ...dirs, '--http', `127.0.0.1:${port}`], {
			stdio: 'ignore'
		});
		child = started;
		for (let attempt = 0; attempt < 200; attempt++) {
			if (started.exitCode !== null) throw new Error('pocketbase exited before it was ready');
			try {
				if ((await fetch(`${url}/api/health`)).ok) return;
			} catch {}
			await new Promise((resolve) => setTimeout(resolve, 50));
		}
		throw new Error('pocketbase did not become ready');
	};

	const stop = async () => {
		const running = child;
		child = null;
		if (!running || running.exitCode !== null) return;
		await new Promise<void>((resolve) => {
			running.once('exit', () => resolve());
			running.kill('SIGTERM');
		});
	};

	// A suite that fails in its setup never reaches its teardown.
	process.once('exit', () => child?.kill('SIGKILL'));

	await start();

	const admin = new PocketBase(url);
	admin.autoCancellation(false);
	await admin.collection('_superusers').authWithPassword(SUPERUSER.email, SUPERUSER.password);

	return {
		url,
		admin,
		stop,
		start,
		destroy: async () => {
			await stop();
			rmSync(root, { recursive: true, force: true });
		}
	};
};

let userCount = 0;

/** A new user who can sign in with `password`. */
export const createUser = async (
	pocketbase: TestPocketbase,
	fields: Record<string, unknown> = {}
) => {
	const password = 'correct horse battery';
	const email = `user-${++userCount}-${Math.random().toString(36).slice(2)}@example.com`;
	const record = await pocketbase.admin
		.collection('users')
		.create({ email, password, passwordConfirm: password, verified: true, ...fields });
	return { id: record.id as string, email, password, record };
};

/** The `api_keys` collection as `vela enable api-keys` creates it. */
export const createApiKeysCollection = (pocketbase: TestPocketbase) =>
	pocketbase.admin.collections.create({
		name: 'api_keys',
		type: 'base',
		listRule: '@request.auth.id = user.id',
		viewRule: '@request.auth.id = user.id',
		fields: [
			{ name: 'user', type: 'relation', collectionId: '_pb_users_auth_', maxSelect: 1 },
			{ name: 'key_hash', type: 'text' },
			{ name: 'label', type: 'text' },
			{ name: 'last_used', type: 'date' }
		]
	});

/** `teams` and `team_memberships`, as far as the hook reads them. */
export const createTeamsCollections = async (pocketbase: TestPocketbase) => {
	const teams = await pocketbase.admin.collections.create({
		name: 'teams',
		type: 'base',
		fields: [{ name: 'name', type: 'text' }]
	});
	await pocketbase.admin.collections.create({
		name: 'team_memberships',
		type: 'base',
		fields: [
			{ name: 'team', type: 'relation', collectionId: teams.id, maxSelect: 1 },
			{ name: 'user', type: 'relation', collectionId: '_pb_users_auth_', maxSelect: 1 },
			{ name: 'role', type: 'text' }
		]
	});
};

/** A collection only its owner may read: what a signed-in page lists. */
export const createNotesCollection = (pocketbase: TestPocketbase) =>
	pocketbase.admin.collections.create({
		name: 'notes',
		type: 'base',
		listRule: '@request.auth.id = owner.id',
		viewRule: '@request.auth.id = owner.id',
		fields: [
			{ name: 'owner', type: 'relation', collectionId: '_pb_users_auth_', maxSelect: 1 },
			{ name: 'text', type: 'text' }
		]
	});
