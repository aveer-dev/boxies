// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Server calendar connection (AVE-207; see `lib/calendar-connection.ts`).
 * Web only in v1; full sessions only (scoped tokens are refused by the
 * session middleware's deny-by-default list).
 *
 * - `GET    /api/v1/calendar` — the connection (no tokens) and which providers can be connected.
 * - `POST   /api/v1/calendar/connect` `{ provider }` — `{ url }`: the provider's consent page.
 * - `GET    /api/v1/calendar/oauth/:provider/callback` — the provider sends the browser
 *   back here; redirects to `/settings/calendars?calendar=connected|<error>`.
 * - `DELETE /api/v1/calendar` — revoke at the provider and forget it.
 * - `POST   /api/v1/calendar/free-busy` `{ start, end }` — busy blocks on the primary calendar.
 * - `POST   /api/v1/calendar/events` — add an event to the primary calendar.
 */

import type { Context, Hono } from "hono";
import { z } from "zod";
import { authDb } from "../auth/authz";
import { appBaseUrl } from "../auth/mail";
import type { RequestPrincipal } from "../auth/principal";
import { isRateLimited, TOO_MANY } from "../auth/rate-limit";
import {
	availableCalendarProviders,
	CalendarReconnectError,
	calendarAccessToken,
	completeCalendarOAuth,
	consumeCalendarState,
	createCalendarEvent,
	fetchFreeBusy,
	getCalendarConnection,
	isCalendarProvider,
	revokeCalendarConnection,
	startCalendarOAuth,
} from "../lib/calendar-connection";
import type { MailboxContext } from "../lib/mailbox";

type App = Hono<MailboxContext>;
type C = Context<MailboxContext>;

export const CALENDAR_SETTINGS_PATH = "/settings/calendars";

/** Calendar calls go to the provider with the server's fetch; tests swap it. */
const globalFetch: typeof fetch = (input, init) => fetch(input, init);
let calendarFetch: typeof fetch = globalFetch;
export function setCalendarFetchForTesting(impl: typeof fetch | null) {
	calendarFetch = impl ?? globalFetch;
}

function fullPrincipal(c: C): RequestPrincipal | null {
	const p = c.get("principal");
	return p && !p.scope ? p : null;
}

const ConnectBody = z.object({ provider: z.enum(["google", "microsoft"]) });

const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?Z$/;
const WALL = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_FREE_BUSY_MS = 62 * 24 * 60 * 60 * 1000;

const FreeBusyBody = z
	.object({ start: z.string().regex(INSTANT), end: z.string().regex(INSTANT) })
	.refine((b) => {
		const span = Date.parse(b.end) - Date.parse(b.start);
		return span > 0 && span <= MAX_FREE_BUSY_MS;
	}, "end must be after start, within 62 days");

const EventBody = z
	.object({
		title: z.string().trim().min(1).max(500),
		start: z.string().max(40),
		end: z.string().max(40),
		allDay: z.boolean(),
		timeZone: z.string().regex(/^[A-Za-z_]+(?:\/[A-Za-z0-9_+-]+){0,2}$/).max(64).optional(),
		location: z.string().max(1000).optional(),
		description: z.string().max(8000).optional(),
		recurrence: z.string().regex(/^[A-Z0-9=;,:+-]+$/).max(500).optional(),
	})
	.refine((b) => {
		if (b.allDay) return DATE.test(b.start) && DATE.test(b.end) && b.end > b.start;
		if (INSTANT.test(b.start) && INSTANT.test(b.end)) return Date.parse(b.end) > Date.parse(b.start);
		return WALL.test(b.start) && WALL.test(b.end) && b.end > b.start && Boolean(b.timeZone);
	}, "start and end must be dates (all-day), UTC instants, or wall times with timeZone, end after start");

function settingsRedirect(c: C, result: string): Response {
	const url = `${appBaseUrl(c.env, c.req.url)}${CALENDAR_SETTINGS_PATH}?calendar=${encodeURIComponent(result)}`;
	return c.redirect(url, 302);
}

/** Free/busy and event calls with a fresh access token; 409 when the connection must be redone. */
async function withCalendar<T>(
	c: C,
	principal: RequestPrincipal,
	run: (provider: "google" | "microsoft", accessToken: string) => Promise<T>,
): Promise<Response> {
	const db = authDb(c.env.AUTH_DB);
	try {
		const access = await calendarAccessToken(c.env, db, principal.userId, calendarFetch);
		if (!access) return c.json({ error: "No calendar connected", code: "calendar_not_connected" }, 404);
		return c.json(await run(access.provider, access.accessToken));
	} catch (e) {
		if (e instanceof CalendarReconnectError) {
			return c.json({ error: e.message, code: "calendar_reconnect" }, 409);
		}
		console.error("[Calendar] Request failed:", (e as Error).message);
		return c.json({ error: "Your calendar didn't answer. Try again.", code: "calendar_unavailable" }, 502);
	}
}

export function registerCalendarRoutes(app: App) {
	app.get("/api/v1/calendar", async (c) => {
		const principal = fullPrincipal(c);
		if (!principal) return c.json({ error: "Unauthorized" }, 401);
		const connection = await getCalendarConnection(authDb(c.env.AUTH_DB), principal.userId);
		return c.json({ connection, available: availableCalendarProviders(c.env) });
	});

	app.post("/api/v1/calendar/connect", async (c) => {
		const principal = fullPrincipal(c);
		if (!principal) return c.json({ error: "Unauthorized" }, 401);
		const { provider } = ConnectBody.parse(await c.req.json());
		if (!availableCalendarProviders(c.env)[provider]) {
			return c.json({ error: "This calendar can't be connected yet", code: "calendar_unavailable" }, 400);
		}
		if (await isRateLimited(c.env, "calendar-connect", principal.userId)) return c.json(TOO_MANY, 429);
		const url = await startCalendarOAuth(c.env, authDb(c.env.AUTH_DB), {
			userId: principal.userId,
			sessionId: principal.sessionId,
			provider,
			baseUrl: appBaseUrl(c.env, c.req.url),
		});
		return c.json({ url });
	});

	app.get("/api/v1/calendar/oauth/:provider/callback", async (c) => {
		const principal = fullPrincipal(c);
		if (!principal) return settingsRedirect(c, "signed_out");
		const provider = c.req.param("provider");
		if (!isCalendarProvider(provider)) return c.json({ error: "Not found" }, 404);
		const db = authDb(c.env.AUTH_DB);
		const state = c.req.query("state") ?? "";
		// The state is checked (and spent) first, even when the user said no.
		const checked = await consumeCalendarState(db, {
			state,
			provider,
			userId: principal.userId,
			sessionId: principal.sessionId,
		});
		if (!checked.ok) return settingsRedirect(c, checked.error);
		if (c.req.query("error")) return settingsRedirect(c, "denied");
		const code = c.req.query("code");
		if (!code || code.length > 4096) return settingsRedirect(c, "exchange_failed");
		const result = await completeCalendarOAuth(
			c.env,
			db,
			{ userId: principal.userId, provider, code, codeVerifier: checked.codeVerifier, baseUrl: appBaseUrl(c.env, c.req.url) },
			calendarFetch,
		);
		return settingsRedirect(c, result.ok ? "connected" : result.error);
	});

	app.delete("/api/v1/calendar", async (c) => {
		const principal = fullPrincipal(c);
		if (!principal) return c.json({ error: "Unauthorized" }, 401);
		const removed = await revokeCalendarConnection(c.env, authDb(c.env.AUTH_DB), principal.userId, calendarFetch);
		return c.json({ ok: true, removed });
	});

	app.post("/api/v1/calendar/free-busy", async (c) => {
		const principal = fullPrincipal(c);
		if (!principal) return c.json({ error: "Unauthorized" }, 401);
		const range = FreeBusyBody.parse(await c.req.json());
		const start = new Date(range.start).toISOString();
		const end = new Date(range.end).toISOString();
		return withCalendar(c, principal, async (provider, token) => ({
			busy: await fetchFreeBusy(provider, token, { start, end }, calendarFetch),
		}));
	});

	app.post("/api/v1/calendar/events", async (c) => {
		const principal = fullPrincipal(c);
		if (!principal) return c.json({ error: "Unauthorized" }, 401);
		const event = EventBody.parse(await c.req.json());
		if (await isRateLimited(c.env, "calendar-event", principal.userId)) return c.json(TOO_MANY, 429);
		return withCalendar(c, principal, async (provider, token) => ({
			ok: true,
			provider,
			event: await createCalendarEvent(provider, token, event, calendarFetch),
		}));
	});
}
