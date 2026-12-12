import type { Pool } from "pg";
import { newId } from "../ids.ts";
import type { JoinedBy, WaitlistEntry, WaitlistStore } from "../owners/waitlist.ts";

/**
 * The Waitlist on the server (#280): a row of `waitlist_entries` per address
 * (migrations/postgres/0022_waitlist.sql), beside the account store's `owners`, whose addresses it
 * leaves out.
 */

interface EntryRow {
  id: string;
  email: string;
  note: string | null;
  joined_by: JoinedBy;
  verified: boolean;
  joined_at: Date;
  admitted_at: Date | null;
  email_sent_at: Date | null;
}

const columns =
  "id, email, note, joined_by, verified, joined_at, admitted_at, email_sent_at" as const;

function entryOf(row: EntryRow): WaitlistEntry {
  return {
    id: row.id,
    email: row.email,
    note: row.note,
    joinedBy: row.joined_by,
    verified: row.verified,
    joinedAt: row.joined_at.getTime(),
    admittedAt: row.admitted_at?.getTime() ?? undefined,
    emailSentAt: row.email_sent_at?.getTime() ?? undefined,
  };
}

export function serverWaitlist(pool: Pool): WaitlistStore {
  return {
    async join(email, note, now) {
      await pool.query(
        `INSERT INTO waitlist_entries (id, email, note, joined_by, joined_at)
         SELECT $1, $2, $3, 'form', $4
         WHERE NOT EXISTS (SELECT 1 FROM owners WHERE email = $2)
         ON CONFLICT (email) DO UPDATE SET note = excluded.note`,
        [newId("wle", now), email, note, new Date(now)],
      );
    },

    async holdSignUp(email, now, method) {
      await pool.query(
        `INSERT INTO waitlist_entries (id, email, joined_by, verified, joined_at)
         VALUES ($1, $2, $4, true, $3)
         ON CONFLICT (email) DO UPDATE SET verified = true`,
        [newId("wle", now), email, new Date(now), method],
      );
    },

    async isAdmitted(email) {
      const { rowCount } = await pool.query(
        "SELECT 1 FROM waitlist_entries WHERE email = $1 AND admitted_at IS NOT NULL",
        [email],
      );
      return (rowCount ?? 0) > 0;
    },

    async forget(email) {
      await pool.query("DELETE FROM waitlist_entries WHERE email = $1", [email]);
    },

    async list(limit, before) {
      // Identifiers sort by creation time, so the newest entry has the greatest one.
      const { rows } = await pool.query<EntryRow>(
        `SELECT ${columns} FROM waitlist_entries
         WHERE $1::text IS NULL OR id < $1
         ORDER BY id DESC LIMIT $2`,
        [before ?? null, limit],
      );
      return rows.map(entryOf);
    },

    async admit(id, now) {
      const { rows } = await pool.query<EntryRow>(
        `UPDATE waitlist_entries SET admitted_at = coalesce(admitted_at, $2)
         WHERE id = $1 RETURNING ${columns}`,
        [id, new Date(now)],
      );
      return rows[0] === undefined ? undefined : entryOf(rows[0]);
    },

    async remove(id) {
      const { rowCount } = await pool.query("DELETE FROM waitlist_entries WHERE id = $1", [id]);
      return (rowCount ?? 0) > 0;
    },

    async emailsDue(now, limit) {
      const { rows } = await pool.query<{ id: string }>(
        `SELECT id FROM waitlist_entries
         WHERE admitted_at IS NOT NULL AND email_sent_at IS NULL
           AND (email_not_before IS NULL OR email_not_before <= $1)
         ORDER BY admitted_at, id LIMIT $2`,
        [new Date(now), limit],
      );
      return rows.map((row) => row.id);
    },

    async takeEmail(id, now, holdUntil) {
      // One statement: of two processes that found the email due, one takes it.
      const { rows } = await pool.query<{ email: string }>(
        `UPDATE waitlist_entries SET email_not_before = $3
         WHERE id = $1 AND admitted_at IS NOT NULL AND email_sent_at IS NULL
           AND (email_not_before IS NULL OR email_not_before <= $2)
         RETURNING email`,
        [id, new Date(now), new Date(holdUntil)],
      );
      return rows[0]?.email;
    },

    async emailSent(id, now) {
      await pool.query(
        "UPDATE waitlist_entries SET email_sent_at = $2, email_not_before = NULL WHERE id = $1",
        [id, new Date(now)],
      );
    },

    async emailWaits(id, notBefore) {
      await pool.query("UPDATE waitlist_entries SET email_not_before = $2 WHERE id = $1", [
        id,
        new Date(notBefore),
      ]);
    },

    async purge(admittedBefore) {
      await pool.query("DELETE FROM waitlist_entries WHERE admitted_at < $1", [
        new Date(admittedBefore),
      ]);
    },
  };
}
