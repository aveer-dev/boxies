// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Workers Rate Limiting in front of the routes an attacker can hammer
 * without an account: sign-in, sign-up, OTP send/verify, password reset,
 * invites, domain checks and checkout.
 *
 * Limits are per key per minute (see `ratelimits` in wrangler.jsonc). They
 * fail open when the binding is missing or errors: every route behind them
 * has its own per-record caps as well (OTP attempts, reset issuance).
 *
 * Password checks are also capped per account (below), so many IPs can't
 * share out guesses against one login; networks the account has signed in
 * from are exempt from that cap (AVE-223).
 */

import { eq, inArray } from "drizzle-orm";
import { canonicalMailboxId } from "../lib/mailbox-routing";
import type { Env } from "../types";
import { authDb } from "./authz";
import { sha256Hex } from "./otp";
import * as schema from "./schema";
import { hasSignedInFromNetwork } from "./security-activity";

export type LimitBucket =
	| "sign-in" // AUTH_LIMITER
	| "sign-up"
	| "otp-send"
	| "otp-verify" // PASSWORD_RESET_LIMITER (guess throttle)
	| "invite" // INVITE_LIMITER
	| "domain-check" // PUBLIC_LIMITER
	| "checkout";

function limiterFor(env: Env, bucket: LimitBucket): RateLimit | undefined {
	switch (bucket) {
		case "otp-verify":
			return env.PASSWORD_RESET_LIMITER;
		case "invite":
			return env.INVITE_LIMITER;
		case "domain-check":
		case "checkout":
			return env.PUBLIC_LIMITER;
		default:
			return env.AUTH_LIMITER;
	}
}

export function clientIp(headers: Headers): string {
	return headers.get("cf-connecting-ip") ?? "unknown";
}

/** True when `key` is over its limit for `bucket` (the caller should 429). */
export async function isRateLimited(env: Env, bucket: LimitBucket, key: string): Promise<boolean> {
	const limiter = limiterFor(env, bucket);
	if (!limiter) return false;
	try {
		const { success } = await limiter.limit({ key: `${bucket}:${key}` });
		return !success;
	} catch (e) {
		console.error(`[RateLimit] ${bucket} limiter failed:`, (e as Error).message || e);
		return false;
	}
}

export const TOO_MANY = { error: "Too many attempts. Wait a minute and try again." } as const;

// ── Per-account password failures ────────────────────────────────
//
// Wrong passwords count per login (any IP). After ACCOUNT_FAILURE_LIMIT of
// them inside ACCOUNT_FAILURE_WINDOW_MS the login is locked, and password
// checks for it answer 429 (`TOO_MANY`, the same reply as the per-IP limit)
// without looking at the password.
//
// The lock only applies to networks the account hasn't been seen on (AVE-223):
// addresses are public, so a flat lock let anyone keep a password-only user
// locked out. A request from an IPv4 /24 (IPv6 /48) the account signed in from
// in the last 90 days (a recorded sign-in or a live app session,
// `hasSignedInFromNetwork`) skips the account lock and is held only to its
// per-IP / per-user limit. Its wrong passwords still count.
//
// The lock backs off: the failure that reaches the limit locks for
// ACCOUNT_LOCK_BASE_MS (1 minute), and each further failure (an unseen network
// gets one guess per lock) doubles it, up to ACCOUNT_LOCK_MAX_MS (15 minutes):
// 1, 2, 4, 8, 15, 15… The lock runs from the latest failure. A locked count is
// kept until ACCOUNT_LOCK_MAX_MS + ACCOUNT_FAILURE_WINDOW_MS after the latest
// failure, then starts over. A successful sign-in does not reset the count.
//
// The key is applied to any email, existing or not, so a lockout doesn't
// reveal whether an account exists (a nonexistent one has no seen networks).
// Passkey, social and emailed-code sign-in don't check it.
//
// Workers Rate Limiting periods are 10 or 60 seconds and count every call,
// so the counts live in Better Auth's `verification` table (like OTP
// attempts), one row per login with a fixed id: `value` is the count,
// `updated_at` the latest failure. The cron's `deleteExpiredVerifications`
// removes them once expired. Fails open, like the limiter above.

export const ACCOUNT_FAILURE_LIMIT = 10;
export const ACCOUNT_FAILURE_WINDOW_MS = 15 * 60 * 1000;
export const ACCOUNT_LOCK_BASE_MS = 60 * 1000;
export const ACCOUNT_LOCK_MAX_MS = 15 * 60 * 1000;

/** How long `failures` wrong passwords lock the login for unseen networks (0 below the limit). */
export function accountLockMs(failures: number): number {
	if (!(failures >= ACCOUNT_FAILURE_LIMIT)) return 0;
	const doublings = Math.min(failures - ACCOUNT_FAILURE_LIMIT, 10);
	return Math.min(ACCOUNT_LOCK_BASE_MS * 2 ** doublings, ACCOUNT_LOCK_MAX_MS);
}

/** The login a password attempt counts against: canonical address (plus-tags dropped), else trimmed + lowercased. */
export function accountLoginKey(email: string): string {
	return canonicalMailboxId(email) ?? email.trim().toLowerCase();
}

async function failureRowId(email: string): Promise<string> {
	return `password-failures:${await sha256Hex(accountLoginKey(email))}`;
}

/**
 * True while `email` is locked for networks it hasn't been seen on. Most
 * callers want `isAccountLockedFor`, which lets seen networks through.
 */
export async function isAccountLocked(env: Env, email: string, now = Date.now()): Promise<boolean> {
	if (!env.AUTH_DB) return false;
	try {
		const row = await env.AUTH_DB.prepare("SELECT value, expires_at, updated_at FROM verification WHERE id = ?")
			.bind(await failureRowId(email))
			.first<{ value: string; expires_at: number; updated_at: number }>();
		if (!row || Number(row.expires_at) <= now) return false;
		return Number(row.updated_at) + accountLockMs(Number(row.value)) > now;
	} catch (e) {
		console.error("[RateLimit] account lock check failed:", (e as Error).message || e);
		return false;
	}
}

/**
 * True when a password attempt for `email` from `ip` should get 429 without
 * checking the password: the login is locked and the account hasn't signed in
 * from `ip`'s network. `userId` when the caller already knows the account
 * (signed-in routes); otherwise it is looked up by `email`.
 */
export async function isAccountLockedFor(
	env: Env,
	email: string,
	opts: { ip: string | null; userId?: string | null },
	now = Date.now(),
): Promise<boolean> {
	if (!(await isAccountLocked(env, email, now))) return false;
	try {
		const db = authDb(env.AUTH_DB);
		let userId = opts.userId ?? null;
		if (!userId) {
			const key = accountLoginKey(email);
			const raw = email.trim().toLowerCase();
			const user = await db
				.select({ id: schema.user.id })
				.from(schema.user)
				.where(key === raw ? eq(schema.user.email, key) : inArray(schema.user.email, [key, raw]))
				.get();
			userId = user?.id ?? null;
		}
		if (!userId) return true;
		return !(await hasSignedInFromNetwork(db, { userId, ip: opts.ip, now }));
	} catch (e) {
		// Can't tell whether the network is known: keep the lock.
		console.error("[RateLimit] seen-network check failed:", (e as Error).message || e);
		return true;
	}
}

/**
 * Count one wrong password for `email`. One atomic upsert, so concurrent
 * guesses can't race past the limit: an expired row starts over at 1, and
 * once the count reaches the limit the row is kept for the longest lock plus
 * a window, so the next failure backs off further.
 */
export async function recordPasswordFailure(env: Env, email: string, now = Date.now()): Promise<void> {
	if (!env.AUTH_DB) return;
	try {
		const id = await failureRowId(email);
		const windowEnd = now + ACCOUNT_FAILURE_WINDOW_MS;
		const lockedKeep = now + ACCOUNT_LOCK_MAX_MS + ACCOUNT_FAILURE_WINDOW_MS;
		await env.AUTH_DB.prepare(
			`INSERT INTO verification (id, identifier, value, expires_at, created_at, updated_at)
			VALUES (?, ?, '1', ?, ?, ?)
			ON CONFLICT(id) DO UPDATE SET
				value = CASE WHEN verification.expires_at <= ? THEN '1'
					ELSE CAST(CAST(verification.value AS INTEGER) + 1 AS TEXT) END,
				expires_at = CASE WHEN verification.expires_at <= ? THEN ?
					WHEN CAST(verification.value AS INTEGER) + 1 >= ? THEN ?
					ELSE verification.expires_at END,
				updated_at = ?`,
		)
			.bind(id, id, windowEnd, now, now, now, now, windowEnd, ACCOUNT_FAILURE_LIMIT, lockedKeep, now)
			.run();
	} catch (e) {
		console.error("[RateLimit] account failure count failed:", (e as Error).message || e);
	}
}
