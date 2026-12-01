// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * A calendar connected on the server (AVE-207): Google Calendar or
 * Microsoft 365, one per user, so the web app can check free/busy and add
 * invites to the user's calendar.
 *
 * Security plan (approved on AVE-207):
 * - Narrow scopes: Google `calendar.freebusy` + `calendar.events.owned`;
 *   Microsoft `Calendars.ReadWrite` + `offline_access`. `openid email` only
 *   to show which account is connected.
 * - Only the refresh token is stored, AES-GCM encrypted with the Worker
 *   secret `CALENDAR_TOKEN_KEY` (32 random bytes, base64), with the user id
 *   and provider as additional data so a row can't be moved to another user.
 *   Access tokens are minted per request and never stored. No token is ever
 *   sent to a client.
 * - The OAuth `state` is random, single use, kept only as its SHA-256, bound
 *   to the session that started the flow, and expires after 10 minutes. PKCE
 *   (S256) on both providers.
 * - Disconnect and account deletion revoke the token at Google and delete
 *   the row. Microsoft's identity platform has no endpoint to revoke one
 *   refresh token (only "sign out everywhere"), so for Microsoft the row is
 *   deleted and the token, useless without our client secret, expires.
 *
 * Env: CALENDAR_TOKEN_KEY, GOOGLE_CALENDAR_CLIENT_ID,
 * GOOGLE_CALENDAR_CLIENT_SECRET, MICROSOFT_CALENDAR_CLIENT_ID,
 * MICROSOFT_CALENDAR_CLIENT_SECRET. A provider without its client id and
 * secret, or without CALENDAR_TOKEN_KEY, is unavailable.
 */

import { and, eq, lt } from "drizzle-orm";
import { decodeJwt } from "jose";
import type { AuthDb } from "../auth/authz";
import * as schema from "../auth/schema";
import type { Env } from "../types";

export const CALENDAR_PROVIDERS = ["google", "microsoft"] as const;
export type CalendarProvider = (typeof CALENDAR_PROVIDERS)[number];

export function isCalendarProvider(value: unknown): value is CalendarProvider {
	return value === "google" || value === "microsoft";
}

export const CALENDAR_STATE_TTL_MS = 10 * 60 * 1000;

interface ProviderConfig {
	authorizeUrl: string;
	tokenUrl: string;
	revokeUrl: string | null;
	scopes: string[];
	extraAuthorizeParams: Record<string, string>;
}

const PROVIDERS: Record<CalendarProvider, ProviderConfig> = {
	google: {
		authorizeUrl: "https://accounts.google.com/o/oauth2/v2/auth",
		tokenUrl: "https://oauth2.googleapis.com/token",
		revokeUrl: "https://oauth2.googleapis.com/revoke",
		scopes: [
			"openid",
			"email",
			"https://www.googleapis.com/auth/calendar.freebusy",
			"https://www.googleapis.com/auth/calendar.events.owned",
		],
		// A refresh token every time: Google only sends one on the first consent otherwise.
		extraAuthorizeParams: { access_type: "offline", prompt: "consent" },
	},
	microsoft: {
		authorizeUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/authorize",
		tokenUrl: "https://login.microsoftonline.com/common/oauth2/v2.0/token",
		revokeUrl: null,
		scopes: ["openid", "email", "offline_access", "Calendars.ReadWrite"],
		extraAuthorizeParams: { response_mode: "query", prompt: "select_account" },
	},
};

type ClientCredentials = { clientId: string; clientSecret: string };

function clientCredentials(env: Env, provider: CalendarProvider): ClientCredentials | null {
	const clientId = provider === "google" ? env.GOOGLE_CALENDAR_CLIENT_ID : env.MICROSOFT_CALENDAR_CLIENT_ID;
	const clientSecret = provider === "google" ? env.GOOGLE_CALENDAR_CLIENT_SECRET : env.MICROSOFT_CALENDAR_CLIENT_SECRET;
	if (!clientId?.trim() || !clientSecret?.trim()) return null;
	return { clientId: clientId.trim(), clientSecret: clientSecret.trim() };
}

/** Which providers can be connected on this deployment. */
export function availableCalendarProviders(env: Env): Record<CalendarProvider, boolean> {
	const keyed = Boolean(env.CALENDAR_TOKEN_KEY?.trim());
	return {
		google: keyed && clientCredentials(env, "google") !== null,
		microsoft: keyed && clientCredentials(env, "microsoft") !== null,
	};
}

export function calendarRedirectUri(baseUrl: string, provider: CalendarProvider): string {
	return `${baseUrl.replace(/\/+$/, "")}/api/v1/calendar/oauth/${provider}/callback`;
}

// region Encoding and crypto

function base64UrlEncode(bytes: Uint8Array): string {
	let binary = "";
	for (const b of bytes) binary += String.fromCharCode(b);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): Uint8Array<ArrayBuffer> {
	const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
	const binary = atob(b64 + "=".repeat((4 - (b64.length % 4)) % 4));
	const out = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
	return out;
}

function randomToken(bytes = 32): string {
	return base64UrlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function sha256Base64Url(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return base64UrlEncode(new Uint8Array(digest));
}

/** PKCE S256 challenge for `verifier`. */
export function pkceChallenge(verifier: string): Promise<string> {
	return sha256Base64Url(verifier);
}

/** The AES-256-GCM key from `CALENDAR_TOKEN_KEY` (32 bytes, base64 or base64url). */
async function tokenKey(secret: string | undefined): Promise<CryptoKey> {
	if (!secret?.trim()) throw new Error("CALENDAR_TOKEN_KEY is not set");
	let raw: Uint8Array<ArrayBuffer>;
	try {
		raw = base64UrlDecode(secret.trim().replace(/=+$/, ""));
	} catch {
		throw new Error("CALENDAR_TOKEN_KEY must be base64");
	}
	if (raw.length !== 32) throw new Error("CALENDAR_TOKEN_KEY must be 32 bytes");
	return crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

function tokenAad(userId: string, provider: string): Uint8Array<ArrayBuffer> {
	return new TextEncoder().encode(`calendar:${userId}:${provider}`);
}

/** `v1.<iv>.<ciphertext>` (base64url); the user id and provider are bound as AAD. */
export async function encryptRefreshToken(
	secret: string | undefined,
	token: string,
	binding: { userId: string; provider: string },
): Promise<string> {
	const key = await tokenKey(secret);
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const ct = await crypto.subtle.encrypt(
		{ name: "AES-GCM", iv, additionalData: tokenAad(binding.userId, binding.provider) },
		key,
		new TextEncoder().encode(token),
	);
	return `v1.${base64UrlEncode(iv)}.${base64UrlEncode(new Uint8Array(ct))}`;
}

/** Throws when the value was tampered with, encrypted for another user/provider, or with another key. */
export async function decryptRefreshToken(
	secret: string | undefined,
	value: string,
	binding: { userId: string; provider: string },
): Promise<string> {
	const [version, ivPart, ctPart] = value.split(".");
	if (version !== "v1" || !ivPart || !ctPart) throw new Error("Unknown token format");
	const key = await tokenKey(secret);
	const pt = await crypto.subtle.decrypt(
		{ name: "AES-GCM", iv: base64UrlDecode(ivPart), additionalData: tokenAad(binding.userId, binding.provider) },
		key,
		base64UrlDecode(ctPart),
	);
	return new TextDecoder().decode(pt);
}

// endregion

// region OAuth flow

/**
 * Start a flow for the signed-in session: store the state (hashed) and PKCE
 * verifier, and return the provider's consent URL.
 */
export async function startCalendarOAuth(
	env: Env,
	db: AuthDb,
	opts: { userId: string; sessionId: string; provider: CalendarProvider; baseUrl: string; now?: Date },
): Promise<string> {
	const creds = clientCredentials(env, opts.provider);
	if (!creds || !env.CALENDAR_TOKEN_KEY?.trim()) throw new Error("Calendar provider not configured");
	const config = PROVIDERS[opts.provider];
	const now = opts.now ?? new Date();
	const state = randomToken();
	const verifier = randomToken(48);
	// Expired flows go whenever a new one starts; one user's are few.
	await db.delete(schema.calendarOAuthState).where(lt(schema.calendarOAuthState.expiresAt, now));
	await db.insert(schema.calendarOAuthState).values({
		stateHash: await sha256Base64Url(state),
		userId: opts.userId,
		sessionId: opts.sessionId,
		provider: opts.provider,
		codeVerifier: verifier,
		expiresAt: new Date(now.getTime() + CALENDAR_STATE_TTL_MS),
	});
	const params = new URLSearchParams({
		client_id: creds.clientId,
		redirect_uri: calendarRedirectUri(opts.baseUrl, opts.provider),
		response_type: "code",
		scope: config.scopes.join(" "),
		state,
		code_challenge: await pkceChallenge(verifier),
		code_challenge_method: "S256",
		...config.extraAuthorizeParams,
	});
	return `${config.authorizeUrl}?${params}`;
}

export type CalendarCallbackError =
	| "invalid_state"
	| "expired_state"
	| "session_mismatch"
	| "denied"
	| "exchange_failed"
	| "no_refresh_token"
	| "not_configured";

/**
 * Consume `state` (single use, whatever the outcome). It must exist, be
 * unexpired, be for `provider`, and belong to this user's same session.
 */
export async function consumeCalendarState(
	db: AuthDb,
	opts: { state: string; provider: CalendarProvider; userId: string; sessionId: string; now?: Date },
): Promise<{ ok: true; codeVerifier: string } | { ok: false; error: CalendarCallbackError }> {
	if (!opts.state || opts.state.length > 256) return { ok: false, error: "invalid_state" };
	const stateHash = await sha256Base64Url(opts.state);
	const row = await db
		.delete(schema.calendarOAuthState)
		.where(eq(schema.calendarOAuthState.stateHash, stateHash))
		.returning()
		.get();
	if (!row || row.provider !== opts.provider) return { ok: false, error: "invalid_state" };
	if (row.expiresAt.getTime() <= (opts.now ?? new Date()).getTime()) return { ok: false, error: "expired_state" };
	if (row.userId !== opts.userId || row.sessionId !== opts.sessionId) return { ok: false, error: "session_mismatch" };
	return { ok: true, codeVerifier: row.codeVerifier };
}

type TokenResponse = {
	access_token?: string;
	refresh_token?: string;
	id_token?: string;
	scope?: string;
	error?: string;
};

async function postToken(
	provider: CalendarProvider,
	body: Record<string, string>,
	fetchImpl: typeof fetch,
): Promise<{ ok: boolean; status: number; body: TokenResponse }> {
	const res = await fetchImpl(PROVIDERS[provider].tokenUrl, {
		method: "POST",
		headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
		body: new URLSearchParams(body),
	});
	const json = (await res.json().catch(() => ({}))) as TokenResponse;
	return { ok: res.ok, status: res.status, body: json };
}

/** The account's address from the ID token the token endpoint returned (TLS, our client: no signature check needed). */
function accountEmailFromIdToken(idToken: string | undefined): string | null {
	if (!idToken) return null;
	try {
		const claims = decodeJwt(idToken) as { email?: unknown; preferred_username?: unknown };
		const email = typeof claims.email === "string" ? claims.email : typeof claims.preferred_username === "string" ? claims.preferred_username : null;
		return email && email.length <= 320 ? email.toLowerCase() : null;
	} catch {
		return null;
	}
}

/**
 * Exchange the callback `code` and store the connection, replacing any
 * earlier one (whose token is revoked first: one calendar per user).
 */
export async function completeCalendarOAuth(
	env: Env,
	db: AuthDb,
	opts: { userId: string; provider: CalendarProvider; code: string; codeVerifier: string; baseUrl: string },
	fetchImpl: typeof fetch = fetch,
): Promise<{ ok: true; accountEmail: string | null } | { ok: false; error: CalendarCallbackError }> {
	const creds = clientCredentials(env, opts.provider);
	if (!creds || !env.CALENDAR_TOKEN_KEY?.trim()) return { ok: false, error: "not_configured" };
	let token: TokenResponse;
	try {
		const res = await postToken(
			opts.provider,
			{
				client_id: creds.clientId,
				client_secret: creds.clientSecret,
				code: opts.code,
				code_verifier: opts.codeVerifier,
				grant_type: "authorization_code",
				redirect_uri: calendarRedirectUri(opts.baseUrl, opts.provider),
			},
			fetchImpl,
		);
		if (!res.ok) {
			console.error("[Calendar] Code exchange failed:", opts.provider, res.status, res.body.error ?? "");
			return { ok: false, error: "exchange_failed" };
		}
		token = res.body;
	} catch (e) {
		console.error("[Calendar] Code exchange failed:", opts.provider, (e as Error).message);
		return { ok: false, error: "exchange_failed" };
	}
	if (!token.refresh_token) return { ok: false, error: "no_refresh_token" };
	const accountEmail = accountEmailFromIdToken(token.id_token);
	// One calendar per user: the earlier one (maybe another provider) is revoked first.
	await revokeCalendarConnection(env, db, opts.userId, fetchImpl);
	const refreshTokenEnc = await encryptRefreshToken(env.CALENDAR_TOKEN_KEY, token.refresh_token, {
		userId: opts.userId,
		provider: opts.provider,
	});
	const scopes = token.scope?.trim() || PROVIDERS[opts.provider].scopes.join(" ");
	const now = new Date();
	await db
		.insert(schema.calendarConnection)
		.values({ userId: opts.userId, provider: opts.provider, accountEmail, refreshTokenEnc, scopes })
		.onConflictDoUpdate({
			target: schema.calendarConnection.userId,
			set: { provider: opts.provider, accountEmail, refreshTokenEnc, scopes, createdAt: now, updatedAt: now },
		});
	return { ok: true, accountEmail };
}

// endregion

// region Connection

export type CalendarConnectionView = {
	provider: CalendarProvider;
	accountEmail: string | null;
	connectedAt: string;
};

export async function getCalendarConnection(db: AuthDb, userId: string): Promise<CalendarConnectionView | null> {
	const row = await db
		.select()
		.from(schema.calendarConnection)
		.where(eq(schema.calendarConnection.userId, userId))
		.get();
	if (!row || !isCalendarProvider(row.provider)) return null;
	return { provider: row.provider, accountEmail: row.accountEmail ?? null, connectedAt: row.createdAt.toISOString() };
}

/**
 * Revoke `userId`'s calendar token at the provider (Google; Microsoft has no
 * per-token revoke) and delete the row. Best effort at the provider: never
 * throws for it, so disconnect and account deletion go ahead when it fails.
 * Returns whether a connection existed.
 */
export async function revokeCalendarConnection(
	env: Env,
	db: AuthDb,
	userId: string,
	fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
	let row: typeof schema.calendarConnection.$inferSelect | undefined;
	try {
		row = await db.select().from(schema.calendarConnection).where(eq(schema.calendarConnection.userId, userId)).get();
	} catch (e) {
		console.error("[Calendar] Couldn't read the connection:", (e as Error).message);
		return false;
	}
	if (!row) return false;
	const revokeUrl = isCalendarProvider(row.provider) ? PROVIDERS[row.provider].revokeUrl : null;
	if (revokeUrl) {
		try {
			const token = await decryptRefreshToken(env.CALENDAR_TOKEN_KEY, row.refreshTokenEnc, {
				userId,
				provider: row.provider,
			});
			const res = await fetchImpl(revokeUrl, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ token }),
			});
			if (!res.ok) console.error("[Calendar] Revoke failed:", row.provider, res.status);
		} catch (e) {
			console.error("[Calendar] Revoke failed:", row.provider, (e as Error).message);
		}
	}
	await db
		.delete(schema.calendarConnection)
		.where(and(eq(schema.calendarConnection.userId, userId), eq(schema.calendarConnection.provider, row.provider)));
	await db.delete(schema.calendarOAuthState).where(eq(schema.calendarOAuthState.userId, userId));
	return true;
}

export class CalendarReconnectError extends Error {
	constructor() {
		super("Your calendar needs to be connected again");
		this.name = "CalendarReconnectError";
	}
}

/**
 * A fresh access token for the user's connection (never stored). A refresh
 * token the provider rejects (revoked at Google/Microsoft, expired) deletes
 * the row and throws `CalendarReconnectError`. A rotated refresh token
 * (Microsoft) replaces the stored one.
 */
export async function calendarAccessToken(
	env: Env,
	db: AuthDb,
	userId: string,
	fetchImpl: typeof fetch = fetch,
): Promise<{ provider: CalendarProvider; accessToken: string } | null> {
	const row = await db.select().from(schema.calendarConnection).where(eq(schema.calendarConnection.userId, userId)).get();
	if (!row || !isCalendarProvider(row.provider)) return null;
	const provider = row.provider;
	const creds = clientCredentials(env, provider);
	if (!creds) throw new Error("Calendar provider not configured");
	const refreshToken = await decryptRefreshToken(env.CALENDAR_TOKEN_KEY, row.refreshTokenEnc, { userId, provider });
	const res = await postToken(
		provider,
		{
			client_id: creds.clientId,
			client_secret: creds.clientSecret,
			refresh_token: refreshToken,
			grant_type: "refresh_token",
			...(provider === "microsoft" ? { scope: PROVIDERS.microsoft.scopes.join(" ") } : {}),
		},
		fetchImpl,
	);
	if (!res.ok || !res.body.access_token) {
		if (res.body.error === "invalid_grant") {
			await db.delete(schema.calendarConnection).where(eq(schema.calendarConnection.userId, userId));
			throw new CalendarReconnectError();
		}
		throw new Error(`Token refresh failed (${res.status})`);
	}
	if (res.body.refresh_token && res.body.refresh_token !== refreshToken) {
		const refreshTokenEnc = await encryptRefreshToken(env.CALENDAR_TOKEN_KEY, res.body.refresh_token, { userId, provider });
		await db
			.update(schema.calendarConnection)
			.set({ refreshTokenEnc, updatedAt: new Date() })
			.where(eq(schema.calendarConnection.userId, userId));
	}
	return { provider, accessToken: res.body.access_token };
}

// endregion

// region Calendar API

export type BusyBlock = { start: string; end: string };

/** Busy blocks on the primary calendar between two instants (ISO). */
export async function fetchFreeBusy(
	provider: CalendarProvider,
	accessToken: string,
	range: { start: string; end: string },
	fetchImpl: typeof fetch = fetch,
): Promise<BusyBlock[]> {
	if (provider === "google") {
		const res = await fetchImpl("https://www.googleapis.com/calendar/v3/freeBusy", {
			method: "POST",
			headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
			body: JSON.stringify({ timeMin: range.start, timeMax: range.end, items: [{ id: "primary" }] }),
		});
		if (!res.ok) throw new Error(`Google free/busy failed (${res.status})`);
		const body = (await res.json()) as { calendars?: Record<string, { busy?: BusyBlock[] }> };
		return (body.calendars?.primary?.busy ?? []).filter((b) => typeof b.start === "string" && typeof b.end === "string");
	}
	const params = new URLSearchParams({
		startDateTime: range.start,
		endDateTime: range.end,
		$select: "start,end,showAs,isCancelled",
		$top: "50",
	});
	const res = await fetchImpl(`https://graph.microsoft.com/v1.0/me/calendarView?${params}`, {
		headers: { authorization: `Bearer ${accessToken}`, prefer: 'outlook.timezone="UTC"' },
	});
	if (!res.ok) throw new Error(`Microsoft calendar view failed (${res.status})`);
	const body = (await res.json()) as {
		value?: { start?: { dateTime?: string }; end?: { dateTime?: string }; showAs?: string; isCancelled?: boolean }[];
	};
	const utc = (v: string) => (/[zZ]|[+-]\d{2}:?\d{2}$/.test(v) ? v : `${v}Z`);
	return (body.value ?? [])
		.filter((e) => !e.isCancelled && e.showAs !== "free" && e.start?.dateTime && e.end?.dateTime)
		.map((e) => ({ start: new Date(utc(e.start!.dateTime!)).toISOString(), end: new Date(utc(e.end!.dateTime!)).toISOString() }));
}

/**
 * An event to add. Timed: `start`/`end` are UTC instants ("…Z"), or wall
 * times without offset plus `timeZone` (a floating invite in the viewer's
 * zone). All-day: dates, `end` exclusive.
 */
export type CalendarEventInput = {
	title: string;
	start: string;
	end: string;
	allDay: boolean;
	timeZone?: string;
	location?: string;
	description?: string;
	/** RRULE body without the "RRULE:" prefix; Google only. */
	recurrence?: string;
};

function stripZ(value: string): string {
	return new Date(value).toISOString().replace(/\.\d{3}Z$/, "");
}

export async function createCalendarEvent(
	provider: CalendarProvider,
	accessToken: string,
	event: CalendarEventInput,
	fetchImpl: typeof fetch = fetch,
): Promise<{ id: string | null; htmlLink: string | null }> {
	const instant = /[zZ]$/.test(event.start);
	if (provider === "google") {
		const when = (v: string) =>
			event.allDay ? { date: v } : instant ? { dateTime: v } : { dateTime: v, timeZone: event.timeZone ?? "UTC" };
		const res = await fetchImpl("https://www.googleapis.com/calendar/v3/calendars/primary/events", {
			method: "POST",
			headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
			body: JSON.stringify({
				summary: event.title,
				start: when(event.start),
				end: when(event.end),
				...(event.location ? { location: event.location } : {}),
				...(event.description ? { description: event.description } : {}),
				...(event.recurrence ? { recurrence: [`RRULE:${event.recurrence}`] } : {}),
			}),
		});
		if (!res.ok) throw new Error(`Google event insert failed (${res.status})`);
		const body = (await res.json()) as { id?: string; htmlLink?: string };
		return { id: body.id ?? null, htmlLink: body.htmlLink ?? null };
	}
	const when = (v: string) =>
		event.allDay
			? { dateTime: `${v}T00:00:00`, timeZone: "UTC" }
			: instant
				? { dateTime: stripZ(v), timeZone: "UTC" }
				: { dateTime: v, timeZone: event.timeZone ?? "UTC" };
	const res = await fetchImpl("https://graph.microsoft.com/v1.0/me/events", {
		method: "POST",
		headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
		body: JSON.stringify({
			subject: event.title,
			start: when(event.start),
			end: when(event.end),
			isAllDay: event.allDay,
			...(event.location ? { location: { displayName: event.location } } : {}),
			...(event.description ? { body: { contentType: "text", content: event.description } } : {}),
		}),
	});
	if (!res.ok) throw new Error(`Microsoft event create failed (${res.status})`);
	const body = (await res.json()) as { id?: string; webLink?: string };
	return { id: body.id ?? null, htmlLink: body.webLink ?? null };
}

// endregion
