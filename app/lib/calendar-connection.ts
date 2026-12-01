// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Web helpers for the server-connected calendar (AVE-207): labels, the
 * OAuth result messages, and an invite turned into a free/busy range and an
 * event to add. Pure, so the unit tests can load it.
 */

import type { EmailInvite } from "shared/mail-cards";
import { calendarNotes, displayLocation, inviteSpan, inviteTitle, joinLink, simpleRecurrence } from "./mail-cards";

export type CalendarProviderId = "google" | "microsoft";

export function calendarProviderLabel(provider: CalendarProviderId): string {
	return provider === "google" ? "Google Calendar" : "Microsoft 365";
}

/** What the `?calendar=` result of the OAuth callback means for the person. */
export function calendarResultMessage(result: string): { ok: boolean; title: string } {
	switch (result) {
		case "connected":
			return { ok: true, title: "Calendar connected" };
		case "denied":
			return { ok: false, title: "Calendar not connected: access wasn't allowed" };
		case "expired_state":
			return { ok: false, title: "That took too long. Try connecting again." };
		case "no_refresh_token":
			return { ok: false, title: "Your calendar didn't give lasting access. Try connecting again." };
		default:
			return { ok: false, title: "Couldn't connect your calendar. Try again." };
	}
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const pad = (n: number) => String(n).padStart(2, "0");
const ymdDash = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
const wallStamp = (d: Date) => `${ymdDash(d)}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;

/** A wall time (UTC fields) as that clock time in the viewer's zone. */
function wallToLocal(d: Date): Date {
	return new Date(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
}

/** The invite's span as real instants for a free/busy lookup; wall and all-day times in the viewer's zone. */
export function inviteBusyRange(invite: EmailInvite): { start: string; end: string } | null {
	if (invite.cancelled) return null;
	const span = inviteSpan(invite);
	if (!span) return null;
	if (span.allDay) {
		const last = span.lastDay ?? span.start.date;
		return {
			start: wallToLocal(span.start.date).toISOString(),
			end: wallToLocal(new Date(last.getTime() + DAY_MS)).toISOString(),
		};
	}
	const start = span.start.wall ? wallToLocal(span.start.date) : span.start.date;
	const endRaw = span.end?.date ?? new Date(span.start.date.getTime() + HOUR_MS);
	const end = span.start.wall ? wallToLocal(endRaw) : endRaw;
	return { start: start.toISOString(), end: end.toISOString() };
}

/** Busy blocks that overlap the range. */
export function overlappingBusy(
	range: { start: string; end: string },
	busy: readonly { start: string; end: string }[],
): { start: string; end: string }[] {
	const s = Date.parse(range.start);
	const e = Date.parse(range.end);
	return busy.filter((b) => Date.parse(b.start) < e && Date.parse(b.end) > s);
}

export type InviteEventRequest = {
	title: string;
	start: string;
	end: string;
	allDay: boolean;
	timeZone?: string;
	location?: string;
	description?: string;
	recurrence?: string;
};

/**
 * The event the server adds for this invite: all-day dates (exclusive end),
 * UTC instants, or floating wall times in the viewer's zone (`timeZone`).
 */
export function inviteEventRequest(invite: EmailInvite, viewerTimeZone?: string): InviteEventRequest | null {
	if (invite.cancelled) return null;
	const span = inviteSpan(invite);
	if (!span) return null;
	const base = {
		title: inviteTitle(invite).slice(0, 500),
		location: (displayLocation(invite) ?? joinLink(invite) ?? undefined)?.slice(0, 1000),
		description: calendarNotes(invite)?.slice(0, 8000) ?? undefined,
		recurrence: simpleRecurrence(invite.recurrence)?.rule,
	};
	if (span.allDay) {
		const last = span.lastDay ?? span.start.date;
		return { ...base, allDay: true, start: ymdDash(span.start.date), end: ymdDash(new Date(last.getTime() + DAY_MS)) };
	}
	const endDate = span.end?.date ?? new Date(span.start.date.getTime() + HOUR_MS);
	if (span.start.wall) {
		const timeZone = viewerTimeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
		return { ...base, allDay: false, start: wallStamp(span.start.date), end: wallStamp(endDate), timeZone };
	}
	return { ...base, allDay: false, start: span.start.date.toISOString(), end: endDate.toISOString() };
}
