import { expect, type APIRequestContext } from '@playwright/test';
import { randomInt } from 'node:crypto';

/**
 * A client address of its own for a sign-in, in the header the proxy sets in production
 * (x-real-ip, docs/auth.md). Without it, every sign-in of the run shared one bucket of Better
 * Auth's limit (5 a minute) and had to wait it out once the specs ran in parallel (SI-592).
 */
export const ownAddress = () => ({
	'x-real-ip': `10.${randomInt(256)}.${randomInt(256)}.${randomInt(1, 255)}`
});

/** Signs in through Better Auth's email endpoint, not the form. */
export async function signIn(request: APIRequestContext, email: string, password: string) {
	const res = await request.post('/api/auth/sign-in/email', {
		data: { email, password },
		headers: ownAddress()
	});
	expect(res.ok()).toBe(true);
}
