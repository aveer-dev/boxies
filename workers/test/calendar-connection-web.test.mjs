// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

// Web helpers for the server-connected calendar (AVE-207): invite → event, busy range, overlaps, messages.
import assert from "node:assert/strict";
import {
	calendarResultMessage,
	inviteBusyRange,
	inviteEventRequest,
	overlappingBusy,
} from "../../app/lib/calendar-connection.ts";

process.env.TZ = "UTC";
const base = { method: "REQUEST", status: null, cancelled: false, uid: "u", sequence: 0, title: "Sync", end: null, allDay: false, location: null, description: null, url: null, organizer: null, recurrence: null };

// Instant: UTC instants, an hour by default.
{
	const ev = inviteEventRequest({ ...base, start: "2026-12-01T15:00:00.000Z" });
	assert.equal(ev.start, "2026-12-01T15:00:00.000Z");
	assert.equal(ev.end, "2026-12-01T16:00:00.000Z");
	assert.equal(ev.allDay, false);
	assert.equal(ev.timeZone, undefined);
}
// Floating: wall times plus the viewer's zone.
{
	const ev = inviteEventRequest({ ...base, start: "2026-12-01T09:30:00", end: "2026-12-01T10:00:00" }, "Europe/Paris");
	assert.deepEqual([ev.start, ev.end, ev.timeZone], ["2026-12-01T09:30:00", "2026-12-01T10:00:00", "Europe/Paris"]);
}
// All-day: dates with an exclusive end; recurrence without the prefix.
{
	const ev = inviteEventRequest({ ...base, start: "2026-12-05", allDay: true, recurrence: "RRULE:FREQ=WEEKLY" });
	assert.deepEqual([ev.start, ev.end, ev.allDay, ev.recurrence], ["2026-12-05", "2026-12-06", true, "FREQ=WEEKLY"]);
	assert.deepEqual(inviteBusyRange({ ...base, start: "2026-12-05", allDay: true }), {
		start: "2026-12-05T00:00:00.000Z",
		end: "2026-12-06T00:00:00.000Z",
	});
}
// Cancelled or unreadable: nothing to add.
assert.equal(inviteEventRequest({ ...base, start: "2026-12-01T15:00:00Z", cancelled: true }), null);
assert.equal(inviteBusyRange({ ...base, start: "soon" }), null);

// Overlaps: touching edges don't count.
{
	const range = { start: "2026-12-01T10:00:00Z", end: "2026-12-01T11:00:00Z" };
	const busy = [
		{ start: "2026-12-01T09:00:00Z", end: "2026-12-01T10:00:00Z" },
		{ start: "2026-12-01T10:30:00Z", end: "2026-12-01T12:00:00Z" },
		{ start: "2026-12-01T11:00:00Z", end: "2026-12-01T11:30:00Z" },
	];
	assert.equal(overlappingBusy(range, busy).length, 1);
}

assert.equal(calendarResultMessage("connected").ok, true);
assert.equal(calendarResultMessage("session_mismatch").ok, false);
assert.equal(calendarResultMessage("<script>").title, "Couldn't connect your calendar. Try again.");
console.log("calendar-connection-web tests passed");
