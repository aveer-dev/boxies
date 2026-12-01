/**
 * Per-account password throttle (AVE-124, workers/auth/rate-limit.ts): wrong
 * passwords count per login across IPs, on /api/v1/auth/password, Better
 * Auth's /api/auth/sign-in/email and the change-password routes; after 10 the
 * login answers the same 429 as the per-IP limit, whether or not the account
 * exists. The lock backs off (1, 2, 4, 8, 15, 15… minutes) and only applies to
 * networks (IPv4 /24) the account hasn't signed in from (AVE-223): a known
 * network still signs in, re-auths and changes the password. The per-IP limit
 * is unchanged.
 * Run: node --experimental-strip-types --import ./workers/test/register-ts-ext.mjs workers/test/auth-account-lockout.test.mjs
 */

import assert from "node:assert/strict";
import {
	ACCOUNT_FAILURE_LIMIT,
	ACCOUNT_FAILURE_WINDOW_MS,
	ACCOUNT_LOCK_BASE_MS,
	ACCOUNT_LOCK_MAX_MS,
	TOO_MANY,
	accountLockMs,
	isAccountLocked,
	isAccountLockedFor,
	recordPasswordFailure,
} from "../auth/rate-limit.ts";
import { recordSecurityEvent } from "../auth/security-activity.ts";
import { addUser, authedRequest, createAuthTestEnv, signIn } from "./auth-fixtures.mjs";

/** Workers Rate Limiting stand-in: `limit` calls per key, no expiry. */
function mockLimiter(limit = 10) {
	const counts = new Map();
	return {
		counts,
		async limit({ key }) {
			const n = (counts.get(key) ?? 0) + 1;
			counts.set(key, n);
			return { success: n <= limit };
		},
	};
}

const AUTH_LIMITER = mockLimiter(10);
const { env, d1, db } = createAuthTestEnv({ AUTH_LIMITER });
await addUser(db, { id: "ada", email: "ada@inboxies.email", password: "ada password 123" });
await addUser(db, { id: "bob", email: "bob@inboxies.email", password: "bob password 123" });
const cat = await addUser(db, { id: "cat", email: "cat@inboxies.email", password: "cat password 123" });
const dan = await addUser(db, { id: "dan", email: "dan@inboxies.email", password: "dan password 123" });
await addUser(db, { id: "eve", email: "eve@inboxies.email", password: "eve password 123" });

let ipCounter = 0;
/** A new IPv4 /24 each time, so no attempt lands on a network an account was seen on. */
const freshIp = () => `198.${18 + Math.floor(++ipCounter / 250)}.${ipCounter % 250}.1`;

const login = (body, ip = freshIp()) =>
	authedRequest(env, {
		method: "POST",
		path: "/api/v1/auth/password",
		body,
		headers: { "cf-connecting-ip": ip },
	});

const baLogin = (body, ip = freshIp()) =>
	authedRequest(env, {
		method: "POST",
		path: "/api/auth/sign-in/email",
		body,
		headers: { "cf-connecting-ip": ip, origin: "https://inboxies.test" },
	});

/** Expire every lock / count as if the cool-down had passed. */
const expireCounts = () =>
	d1.prepare("UPDATE verification SET expires_at = ? WHERE id LIKE 'password-failures:%'").bind(Date.now() - 1).run();

// ── Same account, a new IP each time ────────────────────────────
{
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) {
		const res = await login({ email: "ada@inboxies.email", password: `wrong ${i}` });
		assert.equal(res.status, 401, `attempt ${i + 1} is a plain failure`);
	}
	const blocked = await login({ email: "ada@inboxies.email", password: "wrong again" });
	assert.equal(blocked.status, 429);
	assert.deepEqual(blocked.payload, TOO_MANY);
	// The right password doesn't get through during the cool-down either.
	const right = await login({ email: "ada@inboxies.email", password: "ada password 123" });
	assert.equal(right.status, 429);
	// Case, whitespace and plus-tags name the same login.
	assert.equal((await login({ email: "  ADA+x@Inboxies.Email ", password: "wrong" })).status, 429);
	// Better Auth's email sign-in shares the count.
	assert.equal((await baLogin({ email: "ada@inboxies.email", password: "ada password 123" })).status, 429);
	// Other accounts are unaffected.
	assert.equal((await login({ email: "bob@inboxies.email", password: "bob password 123" })).status, 200);
	// No IP was over its own limit.
	assert.ok([...AUTH_LIMITER.counts.values()].every((n) => n <= 10));
}

// ── A nonexistent account answers exactly the same ──────────────
{
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) {
		const res = await login({ email: "nobody@inboxies.email", password: `wrong ${i}` });
		assert.equal(res.status, 401);
		assert.deepEqual(res.payload, { error: "Invalid email or password" });
	}
	const blocked = await login({ email: "nobody@inboxies.email", password: "wrong again" });
	assert.equal(blocked.status, 429);
	assert.deepEqual(blocked.payload, TOO_MANY);
}

// ── Better Auth's /api/auth/sign-in/email counts per account too ─
{
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) {
		assert.equal((await baLogin({ email: "cat@inboxies.email", password: `wrong ${i}` })).status, 401);
	}
	const blocked = await baLogin({ email: "cat@inboxies.email", password: "cat password 123" });
	assert.equal(blocked.status, 429);
	assert.deepEqual(blocked.payload, TOO_MANY);
	assert.equal((await login({ email: "cat@inboxies.email", password: "cat password 123" })).status, 429);
	// Passkey sign-in isn't behind the account key.
	const passkey = await authedRequest(env, {
		path: "/api/auth/passkey/generate-authenticate-options",
		headers: { "cf-connecting-ip": freshIp(), origin: "https://inboxies.test" },
	});
	assert.notEqual(passkey.status, 429);
}

// ── The cool-down ends; a fresh window starts over ──────────────
{
	await expireCounts();
	assert.equal((await login({ email: "ada@inboxies.email", password: "ada password 123" })).status, 200);
	assert.equal((await baLogin({ email: "cat@inboxies.email", password: "cat password 123" })).status, 200);
	// One failure after expiry is just one.
	assert.equal((await login({ email: "ada@inboxies.email", password: "wrong" })).status, 401);
	assert.equal(await isAccountLocked(env, "ada@inboxies.email"), false);
}

// ── Correct sign-ins don't reset the count (it ages out) ────────
{
	for (let i = 0; i < 5; i++) await login({ email: "eve@inboxies.email", password: `wrong ${i}` });
	assert.equal((await login({ email: "eve@inboxies.email", password: "eve password 123" })).status, 200);
	for (let i = 0; i < 5; i++) await login({ email: "eve@inboxies.email", password: `wrong ${i}` });
	assert.equal((await login({ email: "eve@inboxies.email", password: "eve password 123" })).status, 429);
}

// ── Lock length backs off: 1, 2, 4, 8, 15, 15… minutes ─────────
{
	const MIN = 60 * 1000;
	assert.equal(ACCOUNT_LOCK_BASE_MS, MIN);
	assert.equal(ACCOUNT_LOCK_MAX_MS, 15 * MIN);
	assert.equal(accountLockMs(0), 0);
	assert.equal(accountLockMs(ACCOUNT_FAILURE_LIMIT - 1), 0);
	assert.deepEqual(
		[0, 1, 2, 3, 4, 5, 6, 50, 5000].map((k) => accountLockMs(ACCOUNT_FAILURE_LIMIT + k) / MIN),
		[1, 2, 4, 8, 15, 15, 15, 15, 15],
	);
}

// ── Window and cool-down timing (helpers, explicit clock) ───────
{
	const t0 = 1_000_000_000_000;
	const who = "timing@example.com";
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT - 1; i++) await recordPasswordFailure(env, who, t0 + i);
	assert.equal(await isAccountLocked(env, who, t0 + 100), false);
	// Each failure after the limit (one per lock) locks twice as long, from that failure.
	let t = t0 + 1000;
	for (const minutes of [1, 2, 4, 8, 15, 15]) {
		await recordPasswordFailure(env, who, t);
		const lock = minutes * 60 * 1000;
		assert.equal(await isAccountLocked(env, who, t + 1), true, `${minutes} min lock starts`);
		assert.equal(await isAccountLocked(env, who, t + lock - 1), true, `${minutes} min lock holds`);
		assert.equal(await isAccountLocked(env, who, t + lock), false, `${minutes} min lock ends`);
		t += lock;
	}
	// The locked count is kept for the longest lock plus a window after the
	// latest failure: a failure inside that still gets 15 minutes…
	// (t is where the last 15 minute lock ended, so the count is kept until t + one window.)
	t += ACCOUNT_FAILURE_WINDOW_MS - 1000;
	await recordPasswordFailure(env, who, t);
	assert.equal(await isAccountLocked(env, who, t + ACCOUNT_LOCK_MAX_MS - 1), true);
	// …and after it, counting starts at 1 again.
	t += ACCOUNT_LOCK_MAX_MS + ACCOUNT_FAILURE_WINDOW_MS;
	await recordPasswordFailure(env, who, t);
	assert.equal(await isAccountLocked(env, who, t + 1), false);
	const row = await d1.prepare("SELECT value FROM verification WHERE id LIKE 'password-failures:%' AND expires_at > ?")
		.bind(t)
		.all();
	assert.ok(row.results.some((r) => r.value === "1"));
	// The stored key is hashed, not the address.
	const ids = await d1.prepare("SELECT id, identifier FROM verification WHERE id LIKE 'password-failures:%'").all();
	assert.ok(ids.results.every((r) => !r.id.includes("@") && !r.identifier.includes("@")));
}

// ── A network the account signed in from isn't locked out ────────
{
	const fay = await addUser(db, { id: "fay", email: "fay@inboxies.email", password: "fay password 123" });
	// A live app session from 203.0.113.5 makes 203.0.113.0/24 a seen network.
	await signIn(env, fay, { headers: new Headers({ "cf-connecting-ip": "203.0.113.5" }) });
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) {
		assert.equal((await login({ email: "fay@inboxies.email", password: `wrong ${i}` })).status, 401);
	}
	assert.equal(await isAccountLocked(env, "fay@inboxies.email"), true);
	// Unseen networks get 429, even with the right password.
	assert.equal((await login({ email: "fay@inboxies.email", password: "fay password 123" })).status, 429);
	assert.equal((await baLogin({ email: "fay@inboxies.email", password: "fay password 123" })).status, 429);
	// Any address in the seen /24 still signs in, on both sign-in routes…
	assert.equal((await login({ email: "fay@inboxies.email", password: "fay password 123" }, "203.0.113.77")).status, 200);
	assert.equal((await baLogin({ email: "FAY@inboxies.email", password: "fay password 123" }, "203.0.113.78")).status, 200);
	// …and a wrong password from it is a plain failure, not a 429.
	assert.equal((await login({ email: "fay@inboxies.email", password: "wrong" }, "203.0.113.79")).status, 401);
	// It stays subject to its own per-IP limit.
	const ip = "203.0.113.80";
	for (let i = 0; i < 10; i++) await login({ email: "fay@inboxies.email", password: `wrong ip ${i}` }, ip);
	assert.equal((await login({ email: "fay@inboxies.email", password: "fay password 123" }, ip)).status, 429);
	// Neighbouring /24s are not the same network.
	assert.equal((await login({ email: "fay@inboxies.email", password: "fay password 123" }, "203.0.114.5")).status, 429);
}

// ── Seen = a recorded sign-in in the last 90 days, or a full app session ─
{
	const gil = await addUser(db, { id: "gil", email: "gil@inboxies.email", password: "gil password 123" });
	const now = Date.now();
	const DAY = 24 * 60 * 60 * 1000;
	const at = (ipPrefix, ageDays) =>
		recordSecurityEvent(db, {
			userId: gil.id,
			kind: "sign_in",
			device: { device: "Safari on iOS", ipPrefix, country: "NG", city: null },
			at: new Date(now - ageDays * DAY),
		});
	await at("192.0.2.0/24", 10);
	await at("100.64.1.0/24", 91);
	// Some other kind of event from a network isn't a sign-in.
	await recordSecurityEvent(db, {
		userId: gil.id,
		kind: "password_reset",
		device: { device: null, ipPrefix: "100.64.2.0/24", country: null, city: null },
	});
	// An extension/AutoFill token isn't a full sign-in either.
	await signIn(env, gil, { scope: "aliases", label: "Browser extension", headers: new Headers({ "cf-connecting-ip": "100.64.3.9" }) });
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) await recordPasswordFailure(env, gil.email);
	const lockedFor = (ip) => isAccountLockedFor(env, gil.email, { ip });
	assert.equal(await lockedFor("192.0.2.200"), false, "recent sign-in network");
	assert.equal(await lockedFor("100.64.1.7"), true, "sign-in older than 90 days");
	assert.equal(await lockedFor("100.64.2.7"), true, "not a sign-in event");
	assert.equal(await lockedFor("100.64.3.7"), true, "scoped session");
	assert.equal(await lockedFor("unknown"), true, "no client IP");
	assert.equal(await lockedFor(null), true);
	// Country or device alone never counts.
	assert.equal(await lockedFor("198.51.100.1"), true);
	// Another account's network doesn't unlock this one.
	assert.equal(await isAccountLockedFor(env, "fay@inboxies.email", { ip: "192.0.2.200" }), true);
	// A nonexistent account has no seen networks.
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) await recordPasswordFailure(env, "ghost@inboxies.email");
	assert.equal(await isAccountLockedFor(env, "ghost@inboxies.email", { ip: "192.0.2.200" }), true);
	// Not locked at all: no lookup needed, never 429.
	assert.equal(await isAccountLockedFor(env, "bob@inboxies.email", { ip: "198.51.100.1" }), false);
}

// ── Change password (signed in) counts against the same account ─
{
	const { token } = await signIn(env, dan);
	const change = (currentPassword) =>
		authedRequest(env, {
			method: "POST",
			path: "/api/v1/me/identities/password",
			token,
			body: { currentPassword, newPassword: "a brand new password 1" },
		});
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) assert.equal((await change(`wrong ${i}`)).status, 403);
	assert.equal(await isAccountLocked(env, "dan@inboxies.email"), true);
	assert.equal((await change("dan password 123")).status, 429);
	assert.equal((await login({ email: "dan@inboxies.email", password: "dan password 123" })).status, 429);
}

// ── Better Auth /change-password counts too ─────────────────────
{
	await expireCounts();
	const { token } = await signIn(env, cat);
	const change = (currentPassword) =>
		authedRequest(env, {
			method: "POST",
			path: "/api/auth/change-password",
			token,
			body: { currentPassword, newPassword: "a brand new password 1" },
			headers: { "cf-connecting-ip": freshIp(), origin: "https://inboxies.test" },
		});
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) assert.equal((await change(`wrong ${i}`)).status, 400);
	assert.equal((await change("cat password 123")).status, 429);
	assert.equal(await isAccountLocked(env, "cat@inboxies.email"), true);
}

// ── Change password from a seen network goes through the lock ───
{
	const hal = await addUser(db, { id: "hal", email: "hal@inboxies.email", password: "hal password 123" });
	const home = "203.0.113.20";
	const { token } = await signIn(env, hal, { headers: new Headers({ "cf-connecting-ip": home }) });
	for (let i = 0; i < ACCOUNT_FAILURE_LIMIT; i++) {
		assert.equal((await login({ email: "hal@inboxies.email", password: `wrong ${i}` })).status, 401);
	}
	const change = (ip, path = "/api/v1/me/identities/password", newPassword = "a brand new password 1") =>
		authedRequest(env, {
			method: "POST",
			path,
			token,
			body: { currentPassword: "hal password 123", newPassword },
			headers: { "cf-connecting-ip": ip, origin: "https://inboxies.test" },
		});
	// The same session from an unseen network is still locked.
	assert.equal((await change(freshIp())).status, 429);
	assert.equal((await change(freshIp(), "/api/auth/change-password")).status, 429);
	// From the network it signed in on, the right password changes it.
	assert.equal((await change("203.0.113.21")).status, 200);
}

// ── Per-IP limit unchanged: one IP, many accounts → 429 after 10 ─
{
	await expireCounts();
	const ip = "198.51.100.7";
	for (let i = 0; i < 10; i++) {
		assert.equal((await login({ email: `user${i}@example.com`, password: "wrong" }, ip)).status, 401);
	}
	const blocked = await login({ email: "bob@inboxies.email", password: "bob password 123" }, ip);
	assert.equal(blocked.status, 429);
	assert.deepEqual(blocked.payload, TOO_MANY);
	// None of those accounts is locked: one failure each.
	assert.equal(await isAccountLocked(env, "user0@example.com"), false);
}

console.log("auth-account-lockout tests passed");
