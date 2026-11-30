// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button, Loader, useKumoToastManager } from "@cloudflare/kumo";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useMailboxId } from "~/hooks/useCurrentMailbox";
import { calendarProviderLabel, calendarResultMessage } from "~/lib/calendar-connection";
import { useCalendarConnection } from "~/queries/account";
import { queryKeys } from "~/queries/keys";
import api, { type CalendarProvider } from "~/services/api";
import ConfirmDialog from "./ConfirmDialog";
import SettingsSubpage from "./SettingsSubpage";

const PROVIDERS: CalendarProvider[] = ["google", "microsoft"];

/**
 * Settings → Calendars (AVE-207): one calendar connected on the server, so
 * invites in the reader show free/busy and "Add to calendar" goes straight in.
 * The phone apps keep using the phone's calendars.
 */
export default function CalendarsSettings() {
	const mailboxId = useMailboxId();
	const toastManager = useKumoToastManager();
	const queryClient = useQueryClient();
	const { data, isLoading, isError, refetch } = useCalendarConnection();
	const [busy, setBusy] = useState<CalendarProvider | "disconnect" | null>(null);
	const [confirming, setConfirming] = useState(false);

	// The OAuth callback lands here with ?calendar=<result>; say it once and drop it from the URL.
	useEffect(() => {
		const url = new URL(window.location.href);
		const result = url.searchParams.get("calendar");
		if (!result) return;
		url.searchParams.delete("calendar");
		window.history.replaceState(window.history.state, "", `${url.pathname}${url.search}${url.hash}`);
		const message = calendarResultMessage(result);
		toastManager.add({ title: message.title, variant: message.ok ? "success" : "error" });
		void queryClient.invalidateQueries({ queryKey: queryKeys.account.calendar });
	}, [toastManager, queryClient]);

	const connect = async (provider: CalendarProvider) => {
		setBusy(provider);
		try {
			const { url } = await api.connectCalendar(provider);
			window.location.assign(url);
		} catch (err) {
			toastManager.add({
				title: err instanceof Error && err.message ? err.message : "Couldn't start connecting your calendar",
				variant: "error",
			});
			setBusy(null);
		}
	};

	const disconnect = async () => {
		setBusy("disconnect");
		try {
			await api.disconnectCalendar();
			await queryClient.invalidateQueries({ queryKey: queryKeys.account.calendar });
			toastManager.add({ title: "Calendar disconnected", variant: "success" });
		} catch (err) {
			toastManager.add({
				title: err instanceof Error && err.message ? err.message : "Couldn't disconnect your calendar",
				variant: "error",
			});
		} finally {
			setBusy(null);
			setConfirming(false);
		}
	};

	if (!mailboxId) return null;
	const connection = data?.connection ?? null;
	const offered = PROVIDERS.filter((p) => data?.available[p]);

	return (
		<SettingsSubpage mailboxId={mailboxId} title="Calendars">
			<p className="text-sm text-kumo-subtle mb-4">
				Connect a calendar to see whether you're free when an invite arrives and add it in one click. Inboxies
				can check when you're busy and add events you accept; it never reads your other events' details.
			</p>
			{isLoading ? (
				<Loader />
			) : isError ? (
				<div className="rounded-2xl border border-kumo-line bg-kumo-base px-4 py-8 text-center">
					<p className="text-sm text-kumo-default mb-3">Couldn't load your calendar</p>
					<Button variant="secondary" size="sm" onClick={() => refetch()}>
						Try again
					</Button>
				</div>
			) : connection ? (
				<div className="flex items-center gap-3 rounded-2xl border border-kumo-line bg-kumo-base px-4 py-3">
					<div className="min-w-0 flex-1">
						<div className="text-sm font-medium text-kumo-default truncate">
							{calendarProviderLabel(connection.provider)}
						</div>
						<div className="text-xs text-kumo-subtle truncate">
							{connection.accountEmail ?? "Connected"} · since{" "}
							{new Date(connection.connectedAt).toLocaleDateString()}
						</div>
					</div>
					<Button variant="ghost" size="sm" onClick={() => setConfirming(true)} disabled={busy !== null}>
						Disconnect
					</Button>
				</div>
			) : offered.length === 0 ? (
				<div className="rounded-2xl border border-kumo-line bg-kumo-base px-4 py-8 text-center">
					<p className="text-sm text-kumo-default mb-1">Calendar connections aren't available yet</p>
					<p className="text-xs text-kumo-subtle">Invites can still be added with Google Calendar or a .ics file.</p>
				</div>
			) : (
				<div className="flex flex-wrap gap-2">
					{offered.map((p) => (
						<Button key={p} variant="secondary" onClick={() => connect(p)} disabled={busy !== null} loading={busy === p}>
							Connect {calendarProviderLabel(p)}
						</Button>
					))}
				</div>
			)}
			{connection?.provider === "microsoft" && (
				<p className="mt-3 text-xs text-kumo-subtle">
					Disconnecting forgets Inboxies' access. To remove the app from your Microsoft account as well, use
					your account's app permissions page.
				</p>
			)}
			<ConfirmDialog
				open={confirming}
				onCancel={() => setConfirming(false)}
				title="Disconnect your calendar?"
				description="Invites go back to adding with Google Calendar or a .ics file. You can connect again any time."
				confirmLabel="Disconnect"
				onConfirm={disconnect}
				busy={busy === "disconnect"}
			/>
		</SettingsSubpage>
	);
}
