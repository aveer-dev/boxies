// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * D1 schema for identity and permissions (`AUTH_DB`).
 *
 * The first four tables belong to Better Auth, plus `passkey` (passkey
 * plugin) and `twoFactor` (twoFactor plugin): their JS property names must
 * match Better Auth's field names (the drizzle adapter maps by key). The rest
 * are ours. Every permission is a row keyed by `user.id`; emails are
 * attributes, never identities.
 *
 * After editing, regenerate the SQL migration:
 *   pnpm auth:generate
 */

import { sql } from "drizzle-orm";
import {
	type AnySQLiteColumn,
	index,
	integer,
	primaryKey,
	sqliteTable,
	text,
	uniqueIndex,
} from "drizzle-orm/sqlite-core";

const createdAt = () =>
	integer("created_at", { mode: "timestamp_ms" })
		.notNull()
		.default(sql`(unixepoch('subsecond') * 1000)`);

const updatedAt = () =>
	integer("updated_at", { mode: "timestamp_ms" })
		.notNull()
		.default(sql`(unixepoch('subsecond') * 1000)`)
		.$onUpdate(() => new Date());

// ── Better Auth ──────────────────────────────────────────────────

export const user = sqliteTable("user", {
	id: text("id").primaryKey(),
	name: text("name").notNull(),
	email: text("email").notNull().unique(),
	emailVerified: integer("email_verified", { mode: "boolean" })
		.notNull()
		.default(false),
	image: text("image"),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
	/**
	 * Set by the twoFactor plugin once the user confirms a TOTP code. Password
	 * sign-in then answers with a two-factor challenge instead of a session.
	 * Optional for everyone; nothing enforces it.
	 */
	twoFactorEnabled: integer("two_factor_enabled", { mode: "boolean" })
		.notNull()
		.default(false),
});

export const session = sqliteTable(
	"session",
	{
		id: text("id").primaryKey(),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		token: text("token").notNull().unique(),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
		ipAddress: text("ip_address"),
		userAgent: text("user_agent"),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/**
		 * Null for a full app session. "aliases" for browser-extension and
		 * AutoFill tokens, which may only list mailboxes and manage private
		 * emails; "watch" for Apple Watch / Wear OS tokens, which may only
		 * triage the inbox and quick-reply (see `lib/auth-paths.ts`).
		 */
		scope: text("scope"),
		/** Name shown in the session list ("Browser extension", "iPhone AutoFill"). */
		label: text("label"),
		/**
		 * The full phone session a "watch" session was minted from (AVE-143).
		 * The watch session lives exactly as long as it: deleting the parent
		 * deletes it, and it is refused once the parent is gone or expired.
		 */
		parentSessionId: text("parent_session_id").references((): AnySQLiteColumn => session.id, {
			onDelete: "cascade",
		}),
	},
	(t) => [
		index("session_user_id_idx").on(t.userId),
		index("session_expires_at_idx").on(t.expiresAt),
		index("session_parent_session_id_idx").on(t.parentSessionId),
	],
);

export const account = sqliteTable(
	"account",
	{
		id: text("id").primaryKey(),
		/** Provider's id for the person: Apple/Google `sub`, or the user id for "credential". */
		accountId: text("account_id").notNull(),
		/** "credential" (password), "apple", "google". */
		providerId: text("provider_id").notNull(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		accessToken: text("access_token"),
		refreshToken: text("refresh_token"),
		idToken: text("id_token"),
		accessTokenExpiresAt: integer("access_token_expires_at", { mode: "timestamp_ms" }),
		refreshTokenExpiresAt: integer("refresh_token_expires_at", { mode: "timestamp_ms" }),
		scope: text("scope"),
		password: text("password"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		index("account_user_id_idx").on(t.userId),
		// One person per provider identity: an Apple/Google sub can only ever
		// belong to one user.
		uniqueIndex("account_provider_account_uidx").on(t.providerId, t.accountId),
	],
);

/**
 * Sign in with Apple refresh tokens, one per Apple client a user signed in
 * through: the iOS bundle id (native) or the web Services ID (Apple JS).
 * Apple only revokes a token when `client_id` matches the client that
 * issued it, so each token keeps its client. Revoked on account deletion and
 * Apple unlink (`auth/apple.ts`). Tokens from before this table live in
 * `account.refresh_token` and belong to the bundle id.
 */
export const appleRefreshToken = sqliteTable(
	"apple_refresh_token",
	{
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** The bundle id or Services ID the token was issued to. */
		clientId: text("client_id").notNull(),
		refreshToken: text("refresh_token").notNull(),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [primaryKey({ columns: [t.userId, t.clientId] })],
);

/**
 * A calendar connected on the server (AVE-207): Google Calendar or
 * Microsoft 365, one per user. Only the refresh token is kept, AES-GCM
 * encrypted with `CALENDAR_TOKEN_KEY` (`lib/calendar-connection.ts`); access
 * tokens are minted per request and never stored. Revoked at the provider
 * and deleted on disconnect and account deletion.
 */
export const calendarConnection = sqliteTable("calendar_connection", {
	userId: text("user_id")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade" }),
	/** "google" | "microsoft". */
	provider: text("provider").notNull(),
	/** The calendar account's address, for display; null when the provider didn't say. */
	accountEmail: text("account_email"),
	/** `v1.<iv>.<ciphertext>` (base64url), bound to user id and provider as AAD. */
	refreshTokenEnc: text("refresh_token_enc").notNull(),
	/** Space-separated scopes the provider granted. */
	scopes: text("scopes").notNull(),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

/**
 * Pending calendar OAuth flows (AVE-207): the `state` (stored as its
 * SHA-256), bound to the session that started it, and the PKCE verifier.
 * Single use; expire after 10 minutes.
 */
export const calendarOAuthState = sqliteTable(
	"calendar_oauth_state",
	{
		stateHash: text("state_hash").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		sessionId: text("session_id").notNull(),
		provider: text("provider").notNull(),
		codeVerifier: text("code_verifier").notNull(),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		createdAt: createdAt(),
	},
	(t) => [index("calendar_oauth_state_user_id_idx").on(t.userId)],
);

export const verification = sqliteTable(
	"verification",
	{
		id: text("id").primaryKey(),
		identifier: text("identifier").notNull(),
		value: text("value").notNull(),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [index("verification_identifier_idx").on(t.identifier)],
);

/**
 * WebAuthn credentials (`@better-auth/passkey`). A passkey signs the user in
 * by itself, with no password and no two-factor step.
 */
export const passkey = sqliteTable(
	"passkey",
	{
		id: text("id").primaryKey(),
		/** User-chosen label ("MacBook", "iPhone"). */
		name: text("name"),
		/** COSE public key, base64. */
		publicKey: text("public_key").notNull(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** base64url credential id; unique across all users. */
		credentialID: text("credential_id").notNull(),
		/** Signature counter (replay detection). */
		counter: integer("counter").notNull(),
		/** "singleDevice" or "multiDevice" (synced). */
		deviceType: text("device_type").notNull(),
		backedUp: integer("backed_up", { mode: "boolean" }).notNull(),
		/** Comma-separated transports ("internal,hybrid"). */
		transports: text("transports"),
		createdAt: integer("created_at", { mode: "timestamp_ms" }).default(
			sql`(unixepoch('subsecond') * 1000)`,
		),
		/** Authenticator model id (all zeros for Apple and other private platforms). */
		aaguid: text("aaguid"),
	},
	(t) => [
		index("passkey_user_id_idx").on(t.userId),
		uniqueIndex("passkey_credential_id_uidx").on(t.credentialID),
	],
);

/**
 * TOTP secret and backup (recovery) codes (Better Auth twoFactor plugin).
 * Both are encrypted with BETTER_AUTH_SECRET by the plugin before they get
 * here; nothing in this table is usable without that secret.
 */
export const twoFactor = sqliteTable(
	"two_factor",
	{
		id: text("id").primaryKey(),
		/** Encrypted TOTP secret. */
		secret: text("secret").notNull(),
		/** Encrypted JSON array of one-time backup codes. */
		backupCodes: text("backup_codes").notNull(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** False until the user confirms a first TOTP code while enabling. */
		verified: integer("verified", { mode: "boolean" }).notNull().default(true),
		/** Consecutive failed codes across challenges; locks the account at 10. */
		failedVerificationCount: integer("failed_verification_count").notNull().default(0),
		lockedUntil: integer("locked_until", { mode: "timestamp_ms" }),
	},
	(t) => [uniqueIndex("two_factor_user_id_uidx").on(t.userId)],
);

// ── Inboxies permissions ─────────────────────────────────────────

/** A mailbox address. Settings and mail stay in R2 / the mailbox Durable Object. */
export const mailbox = sqliteTable(
	"mailbox",
	{
		/** Canonical address, e.g. `ada@inboxies.email`. */
		id: text("id").primaryKey(),
		domain: text("domain").notNull(),
		createdAt: createdAt(),
		deletedAt: integer("deleted_at", { mode: "timestamp_ms" }),
	},
	(t) => [index("mailbox_domain_idx").on(t.domain)],
);

export const MAILBOX_ROLES = ["owner", "member"] as const;
export type MailboxRole = (typeof MAILBOX_ROLES)[number];

export const mailboxMember = sqliteTable(
	"mailbox_member",
	{
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailbox.id, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		role: text("role", { enum: MAILBOX_ROLES }).notNull(),
		createdAt: createdAt(),
	},
	(t) => [
		primaryKey({ columns: [t.mailboxId, t.userId] }),
		index("mailbox_member_user_id_idx").on(t.userId),
	],
);

/** `suspended`: the domain's subscription ended; its mailboxes are read-only until renewed. */
export const DOMAIN_STATUSES = ["pending", "active", "suspended", "decommissioned"] as const;
export type DomainStatus = (typeof DOMAIN_STATUSES)[number];

/** A customer domain. Registrar/DNS details stay in R2 domain metadata. */
export const domain = sqliteTable(
	"domain",
	{
		domain: text("domain").primaryKey(),
		ownerUserId: text("owner_user_id").references(() => user.id, {
			onDelete: "set null",
		}),
		status: text("status", { enum: DOMAIN_STATUSES }).notNull().default("pending"),
		/** Value the owner publishes as a DNS TXT record to prove control. */
		verificationToken: text("verification_token"),
		verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [index("domain_owner_user_id_idx").on(t.ownerUserId)],
);

export const DOMAIN_RESERVATION_STATUSES = ["checkout", "awaiting_payment", "provisioning"] as const;
export type DomainReservationStatus = (typeof DOMAIN_RESERVATION_STATUSES)[number];

/**
 * One in-flight purchase per domain, so two buyers can't both pay for it.
 * The row goes away once the domain is provisioned, refunded or abandoned.
 */
export const domainReservation = sqliteTable("domain_reservation", {
	domain: text("domain").primaryKey(),
	/** Secret in the checkout's cancel URL; lets that browser give the hold back. */
	holdId: text("hold_id"),
	/** Stripe Checkout Session id; null until the session exists. */
	sessionId: text("session_id"),
	status: text("status", { enum: DOMAIN_RESERVATION_STATUSES }).notNull(),
	/**
	 * When the hold lapses: checkout expiry plus a grace period for late webhooks,
	 * or the provisioning lease. Null while a delayed payment is pending.
	 */
	expiresAt: integer("expires_at", { mode: "timestamp_ms" }),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

export const domainAdmin = sqliteTable(
	"domain_admin",
	{
		domain: text("domain")
			.notNull()
			.references(() => domain.domain, { onDelete: "cascade" }),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		createdAt: createdAt(),
	},
	(t) => [
		primaryKey({ columns: [t.domain, t.userId] }),
		index("domain_admin_user_id_idx").on(t.userId),
	],
);

export const invite = sqliteTable(
	"invite",
	{
		/** SHA-256 of the invite token; the token itself is never stored. */
		tokenHash: text("token_hash").primaryKey(),
		mailboxId: text("mailbox_id")
			.notNull()
			.references(() => mailbox.id, { onDelete: "cascade" }),
		role: text("role", { enum: MAILBOX_ROLES }).notNull(),
		inviteeEmail: text("invitee_email").notNull(),
		inviteeName: text("invitee_name"),
		createdBy: text("created_by").references(() => user.id, { onDelete: "set null" }),
		expiresAt: integer("expires_at", { mode: "timestamp_ms" }).notNull(),
		acceptedBy: text("accepted_by").references(() => user.id, { onDelete: "set null" }),
		acceptedAt: integer("accepted_at", { mode: "timestamp_ms" }),
		revokedAt: integer("revoked_at", { mode: "timestamp_ms" }),
		/** Invite emails sent so far and when the last went out (resend throttle). */
		emailCount: integer("email_count").notNull().default(1),
		lastEmailedAt: integer("last_emailed_at", { mode: "timestamp_ms" }),
		createdAt: createdAt(),
	},
	(t) => [index("invite_mailbox_id_idx").on(t.mailboxId)],
);

/** Where password resets go. Only used once verified by OTP. */
export const recoveryEmail = sqliteTable("recovery_email", {
	userId: text("user_id")
		.primaryKey()
		.references(() => user.id, { onDelete: "cascade" }),
	email: text("email").notNull(),
	verifiedAt: integer("verified_at", { mode: "timestamp_ms" }),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

export const auditLog = sqliteTable(
	"audit_log",
	{
		id: text("id").primaryKey(),
		createdAt: createdAt(),
		actorUserId: text("actor_user_id"),
		action: text("action").notNull(),
		target: text("target"),
		/** JSON blob. */
		detail: text("detail"),
	},
	(t) => [index("audit_log_created_at_idx").on(t.createdAt)],
);

export const SUPPRESSION_REASONS = ["hard_bounce", "complaint"] as const;
export type SuppressionReason = (typeof SUPPRESSION_REASONS)[number];

export const SUPPRESSION_SOURCES = ["email_sending_event", "inbound_dsn"] as const;
export type SuppressionSource = (typeof SUPPRESSION_SOURCES)[number];

/**
 * Recipients we stop sending to from a domain after a hard bounce or a spam
 * complaint (AVE-37). Keyed by the sending domain (`private.<domain>` folds
 * into `<domain>`) so one customer's bad address can't keep hurting the
 * domain's reputation, and customers on other domains are unaffected.
 * Deleting a row is the un-suppress action.
 */
export const emailSuppression = sqliteTable(
	"email_suppression",
	{
		domain: text("domain").notNull(),
		/** Lower-cased bare address. */
		recipient: text("recipient").notNull(),
		reason: text("reason", { enum: SUPPRESSION_REASONS }).notNull(),
		source: text("source", { enum: SUPPRESSION_SOURCES }).notNull(),
		/** Email Sending `eventId`, or the DSN's Message-ID. */
		sourceEventId: text("source_event_id"),
		/** Mailbox whose send bounced; manages the row with domain admins. */
		sourceMailboxId: text("source_mailbox_id"),
		/** Sent row id (DSN) or provider message id (Email Sending event). */
		sourceMessageId: text("source_message_id"),
		/** SMTP status / diagnostic or complaint type, for display. */
		detail: text("detail"),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [
		primaryKey({ columns: [t.domain, t.recipient] }),
		index("email_suppression_source_mailbox_idx").on(t.sourceMailboxId),
	],
);

/**
 * Finalizing a decommissioned domain (AVE-43, lib/domain-offboarding.ts).
 * One row per decommission: when the grace period ends, whether the admins
 * were warned, and how far the finalize got, so a crash mid-way resumes
 * instead of starting over. No foreign key: the row outlives the domain row
 * it describes, as the record that the domain's data was deleted.
 */
export const domainOffboarding = sqliteTable(
	"domain_offboarding",
	{
		domain: text("domain").primaryKey(),
		decommissionedAt: integer("decommissioned_at", { mode: "timestamp_ms" }).notNull(),
		/** Earliest time the scheduled finalize may run (decommission + grace, never < warning + 7 days). */
		finalizeAfter: integer("finalize_after", { mode: "timestamp_ms" }).notNull(),
		warningSentAt: integer("warning_sent_at", { mode: "timestamp_ms" }),
		/** Set when an owner asked to finalize now (typed confirmation passed). */
		finalizeRequestedBy: text("finalize_requested_by"),
		finalizeRequestedAt: integer("finalize_requested_at", { mode: "timestamp_ms" }),
		finalizeStartedAt: integer("finalize_started_at", { mode: "timestamp_ms" }),
		finalizedAt: integer("finalized_at", { mode: "timestamp_ms" }),
		/** Billing copied from the domain metadata before it is deleted. */
		subscriptionId: text("subscription_id"),
		customerId: text("customer_id"),
		subscriptionCanceledAt: integer("subscription_canceled_at", { mode: "timestamp_ms" }),
		mailboxesPurged: integer("mailboxes_purged").notNull().default(0),
		/**
		 * Copied from the domain metadata before it is deleted: the Cloudflare zone
		 * Inboxies created for the domain, and whether we registered it
		 * (Cloudflare Registrar). Null = unknown (metadata already gone).
		 */
		zoneId: text("zone_id"),
		registrarManaged: integer("registrar_managed", { mode: "boolean" }),
		/** Mailboxes, aliases, access and registry are gone (steps 1-5). */
		dataDeletedAt: integer("data_deleted_at", { mode: "timestamp_ms" }),
		/** The Cloudflare zone was deleted (or was already gone / never recorded). */
		zoneDeletedAt: integer("zone_deleted_at", { mode: "timestamp_ms" }),
		/**
		 * Zone deletion is deferred until then: a domain still registered through
		 * Cloudflare Registrar must stay on Cloudflare nameservers, so its zone
		 * goes only once the registration has lapsed. Null = not deferred.
		 */
		zoneDeleteAfter: integer("zone_delete_after", { mode: "timestamp_ms" }),
		/** Registrar auto-renew is off (or the domain isn't ours / already gone). */
		registrarReleasedAt: integer("registrar_released_at", { mode: "timestamp_ms" }),
		/** Last step reached ("billing", "mailboxes", "aliases", "access", "registry", "cloudflare", "zone_deferred", "done"). */
		step: text("step"),
		lastError: text("last_error"),
		attempts: integer("attempts").notNull().default(0),
		/** A runner holds the row until then; another runner skips it. */
		leaseUntil: integer("lease_until", { mode: "timestamp_ms" }),
		createdAt: createdAt(),
		updatedAt: updatedAt(),
	},
	(t) => [index("domain_offboarding_finalize_after_idx").on(t.finalizeAfter)],
);

/**
 * A user's security activity (AVE-151): sign-ins and changes to how the
 * account is signed in to. Feeds the "new device" check (sign-ins of the
 * last 90 days) and the read-only "Recent security activity" list. Only an
 * IP prefix is kept, never the full address. Rows older than 90 days are
 * swept by the scheduled maintenance.
 */
export const securityEvent = sqliteTable(
	"security_event",
	{
		id: text("id").primaryKey(),
		userId: text("user_id")
			.notNull()
			.references(() => user.id, { onDelete: "cascade" }),
		/** `SecurityEventKind` (`auth/security-activity.ts`). */
		kind: text("kind").notNull(),
		/** Browser/app and OS family ("Chrome on macOS"); null when unknown. */
		device: text("device"),
		/** IPv4 /24 or IPv6 /48 ("203.0.113.0/24"). */
		ipPrefix: text("ip_prefix"),
		/** ISO 3166-1 alpha-2 country from Cloudflare's geolocation. */
		country: text("country"),
		city: text("city"),
		/** Sign-ins only: no sign-in in the last 90 days matched this device. */
		newDevice: integer("new_device", { mode: "boolean" }).notNull().default(false),
		/** JSON (e.g. `{ "provider": "google" }`). */
		detail: text("detail"),
		createdAt: createdAt(),
	},
	(t) => [
		index("security_event_user_created_idx").on(t.userId, t.createdAt),
		index("security_event_created_at_idx").on(t.createdAt),
	],
);
