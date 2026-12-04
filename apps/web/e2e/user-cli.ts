import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { E2E_DATABASE_PATH } from '../playwright.config.ts';

const script = fileURLToPath(new URL('../../../packages/core/scripts/user.ts', import.meta.url));
const env = { ...process.env, DATABASE_PATH: E2E_DATABASE_PATH };

/**
 * Runs the user CLI on the e2e database and resolves with what it printed. Never execFileSync: it
 * froze the worker's event loop past the server's 5 s keep-alive, so the next request reused a
 * closed socket ("other side closed", SI-591).
 */
export function userCli(args: string[], input = ''): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = execFile('node', [script, ...args], { env, encoding: 'utf8' }, (error, stdout) =>
			error ? reject(error) : resolve(stdout)
		);
		child.stdin?.end(input);
	});
}
