import {
	expect,
	expectGone,
	INVITE_CODE,
	newNote,
	note,
	saveRecoveryKey,
	signUp,
	test,
	uniqueName,
	url
} from './helpers';

// The test server only lets people with the invite code register.

test('registering needs the invite code', async ({ app }) => {
	const { page } = await app.open('visitor');
	await page.goto(url('/register'));

	await test.step('a wrong invite code is rejected', async () => {
		await signUp(page, uniqueName('nope'), 'not the code');
		await expect(page.getByText('That invite code isn’t valid.')).toBeVisible();
		await expect(page).toHaveURL(url('/register'));
	});

	await test.step('the sign-up endpoint itself also checks it', async () => {
		const response = await page.evaluate(async () => {
			const response = await fetch('/api/auth/sign-up/email', {
				method: 'POST',
				headers: { 'content-type': 'application/json' },
				body: JSON.stringify({
					email: `${crypto.randomUUID()}@example.com`,
					name: '',
					username: `direct${Date.now()}`,
					password: 'a password that is long enough',
					publicKey: 'x',
					privateKey: 'x',
					salt: 'x',
					nonce: 'x'
				})
			});
			return { status: response.status, body: await response.json() };
		});
		expect(response.status).toBe(403);
		expect(response.body.code).toBe('INVALID_INVITE_CODE');
	});

	await test.step('the right invite code works', async () => {
		await signUp(page, uniqueName('invited'));
		await saveRecoveryKey(page);
	});
});

test('an invite link fills in the code', async ({ app }) => {
	const { page } = await app.open('invited');
	await page.goto(url(`/register?invite=${encodeURIComponent(INVITE_CODE)}`));
	await expect(page.locator('#inviteCode')).toHaveValue(INVITE_CODE);

	await page.fill('#username', uniqueName('linked'));
	await page.fill('#password', 'correct horse battery staple');
	await page.click('button[type=submit]');
	await saveRecoveryKey(page);
});

test('registering while logged in logs out of the current account first', async ({ app }) => {
	const { page } = await app.register(uniqueName('current'));
	await newNote(page, 'Note of the current account');
	const signOut = page.getByRole('button', { name: 'Sign out' });
	const unlockedSession = () => page.evaluate(() => sessionStorage.getItem('plakkert_session'));

	await test.step('opening the register page does not log out', async () => {
		await page.goto(url('/settings'));
		await page.getByRole('link', { name: 'register page' }).click();
		await expect(page).toHaveURL(url('/register'));
		await expect(page.locator('#inviteCode')).toBeVisible();
		await expect(signOut).toBeVisible();
		expect(await unlockedSession()).not.toBeNull();
	});

	await test.step('registering logs out before signing up, even if that fails', async () => {
		const calls: string[] = [];
		page.on('request', (request) => {
			const { pathname } = new URL(request.url());
			if (/^\/api\/auth\/sign-(out|up)/.test(pathname)) calls.push(pathname);
		});
		await signUp(page, uniqueName('nope'), 'not the code');
		await expect(page.getByText('That invite code isn’t valid.')).toBeVisible();
		expect(calls).toEqual(['/api/auth/sign-out', '/api/auth/sign-up/email']);
		await expect(signOut).toBeHidden();
		expect(await unlockedSession()).toBeNull();
	});

	await test.step('the new account has none of the notes', async () => {
		const username = uniqueName('next');
		await signUp(page, username);
		await saveRecoveryKey(page);
		await expect(signOut).toBeVisible();
		await expectGone(page, 'Note of the current account');
		await newNote(page, 'Note of the new account');
		await expect(note(page, 'Note of the new account')).toBeVisible();
		const serverUser = await page.evaluate(async () => (await fetch('/api/user')).json());
		expect(serverUser.username).toBe(username);
	});
});
