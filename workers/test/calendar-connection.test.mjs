/**
 * Server calendar connection (AVE-207): refresh-token encryption, OAuth state
 * binding, the /api/v1/calendar routes, and revocation on disconnect and
 * account deletion.
 * Run: node --experimental-strip-types --import ./workers/test/register-ts-ext.mjs workers/test/calendar-connection.test.mjs
 */

import assert from "node:assert/strict";
import { eq } from "drizzle-orm";
import * as schema from "../auth/schema.ts";
import {
	consumeCalendarState,
	decryptRefreshToken,
	encryptRefreshToken,
	startCalendarOAuth,
} from "../lib/calendar-connection.ts";
import { setCalendarFetchForTesting } from "../routes/calendar.ts";
import { deleteUserAccount } from "../routes/account.ts";
import { addUser, createAuthTestEnv, principalFor, request } from "./auth-fixtures.mjs";

const KEY = Buffer.alloc(32, 7).toString("base64");
const OTHER_KEY = Buffer.alloc(32, 9).toString("base64");
const CAL_ENV = {
	CALENDAR_TOKEN_KEY: KEY,
	GOOGLE_CALENDAR_CLIENT_ID: "g-client",
	GOOGLE_CALENDAR_CLIENT_SECRET: "g-secret",
	MICROSOFT_CALENDAR_CLIENT_ID: "m-client",
	MICROSOFT_CALENDAR_CLIENT_SECRET: "m-secret",
};

function idToken(claims) {
	const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
	return `${enc({ alg: "none" })}.${enc(claims)}.sig`;
}

/** Records calls; answers like Google / Microsoft. */
function fakeProviders(overrides = {}) {
	const calls = [];
	const impl = async (url, init = {}) => {
		const u = String(url);
		const body = init.body instanceof URLSearchParams ? Object.fromEntries(init.body) : init.body ? JSON.parse(init.body) : null;
		calls.push({ url: u, method: init.method ?? "GET", body, headers: init.headers ?? {} });
		for (const [prefix, handler] of Object.entries(overrides)) if (u.startsWith(prefix)) return handler(body);
		const json = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } });
		if (u === "https://oauth2.googleapis.com/token" || u.endsWith("/oauth2/v2.0/token")) {
			if (body.grant_type === "authorization_code") {
				return json({ access_token: "at", refresh_token: "rt-1", scope: "s", id_token: idToken({ email: "Ada@Gmail.com" }) });
			}
			return json({ access_token: "at-2" });
		}
		if (u === "https://oauth2.googleapis.com/revoke") return json({});
		if (u.startsWith("https://www.googleapis.com/calendar/v3/freeBusy")) {
			return json({ calendars: { primary: { busy: [{ start: "2026-12-01T10:00:00Z", end: "2026-12-01T11:00:00Z" }] } } });
		}
		if (u.startsWith("https://www.googleapis.com/calendar/v3/calendars/primary/events")) return json({ id: "ev1", htmlLink: "https://calendar.google.com/x" });
		if (u.startsWith("https://graph.microsoft.com/v1.0/me/calendarView")) {
			return json({ value: [
				{ start: { dateTime: "2026-12-01T09:00:00.0000000" }, end: { dateTime: "2026-12-01T09:30:00.0000000" }, showAs: "busy" },
				{ start: { dateTime: "2026-12-01T12:00:00" }, end: { dateTime: "2026-12-01T13:00:00" }, showAs: "free" },
			] });
		}
		if (u.startsWith("https://graph.microsoft.com/v1.0/me/events")) return json({ id: "m1", webLink: "https://outlook.office.com/x" });
		return json({ error: "unexpected" }, 500);
	};
	return { impl, calls };
}

async function connect(env, db, user, provider = "google") {
	const principal = principalFor(user);
	const res = await request(env, { principal, method: "POST", path: "/api/v1/calendar/connect", body: { provider } });
	assert.equal(res.status, 200);
	const state = new URL(res.payload.url).searchParams.get("state");
	const cb = await request(env, { principal, path: `/api/v1/calendar/oauth/${provider}/callback?state=${state}&code=abc` });
	assert.equal(cb.status, 302);
	return { principal, url: res.payload.url, location: cb.headers.get("location") };
}

// ── Crypto ──────────────────────────────────────────────────────
{
	const binding = { userId: "ada", provider: "google" };
	const enc = await encryptRefreshToken(KEY, "refresh-secret", binding);
	assert.match(enc, /^v1\.[\w-]+\.[\w-]+$/);
	assert.ok(!enc.includes("refresh-secret"));
	assert.notEqual(enc, await encryptRefreshToken(KEY, "refresh-secret", binding), "fresh IV each time");
	assert.equal(await decryptRefreshToken(KEY, enc, binding), "refresh-secret");
	await assert.rejects(decryptRefreshToken(KEY, enc, { userId: "bob", provider: "google" }), "bound to the user");
	await assert.rejects(decryptRefreshToken(KEY, enc, { userId: "ada", provider: "microsoft" }), "bound to the provider");
	await assert.rejects(decryptRefreshToken(OTHER_KEY, enc, binding), "another key");
	const [v, iv, ct] = enc.split(".");
	const flipped = (ct[0] === "A" ? "B" : "A") + ct.slice(1);
	await assert.rejects(decryptRefreshToken(KEY, `${v}.${iv}.${flipped}`, binding), "tampered");
	await assert.rejects(encryptRefreshToken(undefined, "x", binding), /CALENDAR_TOKEN_KEY/);
	await assert.rejects(encryptRefreshToken(Buffer.alloc(16).toString("base64"), "x", binding), /32 bytes/);
}

// ── State: single use, session-bound, expiring ──────────────────
{
	const { env, db } = createAuthTestEnv(CAL_ENV);
	await addUser(db, { id: "ada", email: "ada@inboxies.email" });
	const start = async (now) => {
		const url = await startCalendarOAuth(env, db, { userId: "ada", sessionId: "s1", provider: "google", baseUrl: "https://inboxies.test", now });
		return new URL(url);
	};
	const url = await start();
	const p = url.searchParams;
	assert.equal(p.get("code_challenge_method"), "S256");
	assert.equal(p.get("access_type"), "offline");
	assert.equal(p.get("redirect_uri"), "https://inboxies.test/api/v1/calendar/oauth/google/callback");
	assert.ok(p.get("scope").includes("calendar.freebusy") && p.get("scope").includes("calendar.events.owned"));
	assert.ok(!/auth\/calendar(\s|$)/.test(p.get("scope")), "not the full calendar scope");
	const rows = await db.select().from(schema.calendarOAuthState).all();
	assert.equal(rows.length, 1);
	assert.notEqual(rows[0].stateHash, p.get("state"), "state stored hashed");

	const base = { provider: "google", userId: "ada", sessionId: "s1" };
	assert.deepEqual(await consumeCalendarState(db, { ...base, state: p.get("state"), sessionId: "other" }), { ok: false, error: "session_mismatch" });
	// Spent even by the failed attempt.
	assert.deepEqual(await consumeCalendarState(db, { ...base, state: p.get("state") }), { ok: false, error: "invalid_state" });

	const second = (await start()).searchParams.get("state");
	assert.deepEqual(await consumeCalendarState(db, { ...base, state: second, provider: "microsoft" }), { ok: false, error: "invalid_state" });
	const third = (await start()).searchParams.get("state");
	assert.deepEqual(await consumeCalendarState(db, { ...base, state: third, userId: "bob" }), { ok: false, error: "session_mismatch" });
	const fourth = (await start()).searchParams.get("state");
	const ok = await consumeCalendarState(db, { ...base, state: fourth });
	assert.equal(ok.ok, true);
	assert.ok(ok.codeVerifier.length >= 43);

	const old = (await start(new Date(Date.now() - 11 * 60 * 1000))).searchParams.get("state");
	assert.deepEqual(await consumeCalendarState(db, { ...base, state: old }), { ok: false, error: "expired_state" });
	assert.deepEqual(await consumeCalendarState(db, { ...base, state: "" }), { ok: false, error: "invalid_state" });
}

// ── Routes: Google connect, use, disconnect ─────────────────────
{
	const { env, db } = createAuthTestEnv(CAL_ENV);
	const ada = await addUser(db, { id: "ada", email: "ada@inboxies.email" });
	const fake = fakeProviders();
	setCalendarFetchForTesting(fake.impl);

	assert.equal((await request(env, { path: "/api/v1/calendar" })).status, 401);
	const scoped = principalFor(ada, { scope: "aliases" });
	assert.equal((await request(env, { principal: scoped, path: "/api/v1/calendar" })).status, 401);

	const status0 = await request(env, { principal: principalFor(ada), path: "/api/v1/calendar" });
	assert.deepEqual(status0.payload, { connection: null, available: { google: true, microsoft: true } });

	const { principal, location } = await connect(env, db, ada);
	assert.equal(location, "https://inboxies.test/settings/calendars?calendar=connected");
	const exchange = fake.calls.find((c) => c.body?.grant_type === "authorization_code");
	assert.ok(exchange.body.code_verifier, "PKCE verifier sent");
	assert.equal(exchange.body.client_secret, "g-secret");

	const row = await db.select().from(schema.calendarConnection).where(eq(schema.calendarConnection.userId, "ada")).get();
	assert.equal(row.provider, "google");
	assert.equal(row.accountEmail, "ada@gmail.com");
	assert.ok(!row.refreshTokenEnc.includes("rt-1"), "refresh token encrypted at rest");

	const status = await request(env, { principal, path: "/api/v1/calendar" });
	assert.equal(status.payload.connection.provider, "google");
	assert.equal(status.payload.connection.accountEmail, "ada@gmail.com");
	assert.ok(!JSON.stringify(status.payload).includes("rt-1") && !JSON.stringify(status.payload).includes("v1."), "no token reaches the client");

	// A replayed callback is refused.
	const replay = await request(env, { principal, path: `/api/v1/calendar/oauth/google/callback?state=nope&code=abc` });
	assert.equal(replay.headers.get("location"), "https://inboxies.test/settings/calendars?calendar=invalid_state");

	const fb = await request(env, { principal, method: "POST", path: "/api/v1/calendar/free-busy", body: { start: "2026-12-01T00:00:00Z", end: "2026-12-02T00:00:00Z" } });
	assert.equal(fb.status, 200);
	assert.deepEqual(fb.payload.busy, [{ start: "2026-12-01T10:00:00Z", end: "2026-12-01T11:00:00Z" }]);
	const refresh = fake.calls.find((c) => c.body?.grant_type === "refresh_token");
	assert.equal(refresh.body.refresh_token, "rt-1");
	const bad = await request(env, { principal, method: "POST", path: "/api/v1/calendar/free-busy", body: { start: "2026-12-01T00:00:00Z", end: "2027-06-01T00:00:00Z" } });
	assert.equal(bad.status, 400);

	const ev = await request(env, {
		principal,
		method: "POST",
		path: "/api/v1/calendar/events",
		body: { title: "Standup", start: "2026-12-01T15:00:00", end: "2026-12-01T15:30:00", allDay: false, timeZone: "America/Chicago", recurrence: "FREQ=WEEKLY" },
	});
	assert.equal(ev.status, 200);
	assert.equal(ev.payload.event.id, "ev1");
	const insert = fake.calls.find((c) => c.url.includes("/calendars/primary/events"));
	assert.deepEqual(insert.body.start, { dateTime: "2026-12-01T15:00:00", timeZone: "America/Chicago" });
	assert.deepEqual(insert.body.recurrence, ["RRULE:FREQ=WEEKLY"]);
	const floatingNoZone = await request(env, {
		principal, method: "POST", path: "/api/v1/calendar/events",
		body: { title: "x", start: "2026-12-01T15:00:00", end: "2026-12-01T16:00:00", allDay: false },
	});
	assert.equal(floatingNoZone.status, 400);

	const del = await request(env, { principal, method: "DELETE", path: "/api/v1/calendar" });
	assert.deepEqual(del.payload, { ok: true, removed: true });
	const revoke = fake.calls.find((c) => c.url === "https://oauth2.googleapis.com/revoke");
	assert.equal(revoke.body.token, "rt-1");
	assert.equal(await db.select().from(schema.calendarConnection).get(), undefined);
	const none = await request(env, { principal, method: "POST", path: "/api/v1/calendar/free-busy", body: { start: "2026-12-01T00:00:00Z", end: "2026-12-02T00:00:00Z" } });
	assert.equal(none.status, 404);
}

// ── Microsoft, rotation, revoked grant, denied consent ──────────
{
	const { env, db } = createAuthTestEnv(CAL_ENV);
	const ada = await addUser(db, { id: "ada", email: "ada@inboxies.email" });
	let refreshAnswer = { access_token: "at-m", refresh_token: "rt-rotated" };
	const fake = fakeProviders({
		"https://login.microsoftonline.com/common/oauth2/v2.0/token": (body) => {
			if (body.grant_type === "authorization_code") {
				return new Response(JSON.stringify({ access_token: "a", refresh_token: "rt-m", id_token: idToken({ preferred_username: "ada@contoso.com" }) }), { headers: { "content-type": "application/json" } });
			}
			const status = refreshAnswer.error ? 400 : 200;
			return new Response(JSON.stringify(refreshAnswer), { status, headers: { "content-type": "application/json" } });
		},
	});
	setCalendarFetchForTesting(fake.impl);
	const { principal, url } = await connect(env, db, ada, "microsoft");
	assert.ok(new URL(url).searchParams.get("scope").includes("Calendars.ReadWrite"));
	assert.ok(new URL(url).searchParams.get("scope").includes("offline_access"));

	const fb = await request(env, { principal, method: "POST", path: "/api/v1/calendar/free-busy", body: { start: "2026-12-01T00:00:00Z", end: "2026-12-02T00:00:00Z" } });
	assert.deepEqual(fb.payload.busy, [{ start: "2026-12-01T09:00:00.000Z", end: "2026-12-01T09:30:00.000Z" }]);
	// The rotated refresh token replaced the stored one.
	const row = await db.select().from(schema.calendarConnection).get();
	const { decryptRefreshToken: dec } = await import("../lib/calendar-connection.ts");
	assert.equal(await dec(KEY, row.refreshTokenEnc, { userId: "ada", provider: "microsoft" }), "rt-rotated");

	const ev = await request(env, { principal, method: "POST", path: "/api/v1/calendar/events", body: { title: "Lunch", start: "2026-12-02", end: "2026-12-03", allDay: true } });
	assert.equal(ev.status, 200);
	const created = fake.calls.find((c) => c.url.startsWith("https://graph.microsoft.com/v1.0/me/events"));
	assert.equal(created.body.isAllDay, true);
	assert.deepEqual(created.body.start, { dateTime: "2026-12-02T00:00:00", timeZone: "UTC" });

	// Revoked at Microsoft: the row goes and the client is told to reconnect.
	refreshAnswer = { error: "invalid_grant" };
	const gone = await request(env, { principal, method: "POST", path: "/api/v1/calendar/free-busy", body: { start: "2026-12-01T00:00:00Z", end: "2026-12-02T00:00:00Z" } });
	assert.equal(gone.status, 409);
	assert.equal(gone.payload.code, "calendar_reconnect");
	assert.equal(await db.select().from(schema.calendarConnection).get(), undefined);

	// Consent declined: state spent, nothing stored.
	const start = await request(env, { principal, method: "POST", path: "/api/v1/calendar/connect", body: { provider: "microsoft" } });
	const state = new URL(start.payload.url).searchParams.get("state");
	const denied = await request(env, { principal, path: `/api/v1/calendar/oauth/microsoft/callback?state=${state}&error=access_denied` });
	assert.equal(denied.headers.get("location"), "https://inboxies.test/settings/calendars?calendar=denied");
	assert.equal(await db.select().from(schema.calendarConnection).get(), undefined);
}

// ── Not configured ──────────────────────────────────────────────
{
	const { env, db } = createAuthTestEnv({ GOOGLE_CALENDAR_CLIENT_ID: "g", GOOGLE_CALENDAR_CLIENT_SECRET: "s" });
	const ada = await addUser(db, { id: "ada", email: "ada@inboxies.email" });
	const status = await request(env, { principal: principalFor(ada), path: "/api/v1/calendar" });
	assert.deepEqual(status.payload.available, { google: false, microsoft: false }, "no CALENDAR_TOKEN_KEY, no provider");
	const res = await request(env, { principal: principalFor(ada), method: "POST", path: "/api/v1/calendar/connect", body: { provider: "google" } });
	assert.equal(res.status, 400);
}

// ── Account deletion revokes the calendar ───────────────────────
{
	const { env, db } = createAuthTestEnv(CAL_ENV);
	const ada = await addUser(db, { id: "ada", email: "ada@inboxies.email" });
	const fake = fakeProviders();
	setCalendarFetchForTesting(fake.impl);
	await connect(env, db, ada);
	const realFetch = globalThis.fetch;
	globalThis.fetch = fake.impl; // deleteUserAccount uses the global fetch
	try {
		await deleteUserAccount(env, "ada");
	} finally {
		globalThis.fetch = realFetch;
	}
	assert.ok(fake.calls.some((c) => c.url === "https://oauth2.googleapis.com/revoke" && c.body.token === "rt-1"));
	assert.equal(await db.select().from(schema.calendarConnection).get(), undefined);
}

setCalendarFetchForTesting(null);
console.log("calendar-connection tests passed");
