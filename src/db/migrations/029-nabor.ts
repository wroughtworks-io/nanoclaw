import type { Migration } from './index.js';

/**
 * Nábor — recruiting outreach behind a host-enforced approval (Wroughtworks decision 0034).
 *
 *   container_configs.nabor_approvers — JSON map of namespaced user id → short
 *     name (e.g. {"slack:U123":"rene"}). NULL = feature off for that agent.
 *     Only these users may approve a send, and the short name is what the
 *     worker on the Mac records as the approver.
 *
 *   nabor_sends — a contact the agent proposed. The host holds the exact text;
 *     on an approved click it writes that text, verbatim, to a queue directory
 *     outside every container mount (data/nabor/<agent_group_id>/approved/).
 *     status: awaiting | approved | rejected | failed.
 *
 * Adds a column and a table only, so pinning the previous build is safe.
 */
export const migration029: Migration = {
  version: 29,
  name: 'nabor',
  async up(db) {
    await db.exec(`ALTER TABLE container_configs ADD COLUMN nabor_approvers TEXT;`);
    await db.exec(`
      CREATE TABLE nabor_sends (
        id              TEXT PRIMARY KEY,
        agent_group_id  TEXT NOT NULL,
        session_id      TEXT NOT NULL,
        approval_id     TEXT,
        profile         TEXT NOT NULL,
        name            TEXT NOT NULL,
        headline        TEXT,
        reason          TEXT NOT NULL,
        text            TEXT NOT NULL,
        status          TEXT NOT NULL DEFAULT 'awaiting',
        approved_by     TEXT,
        created_at      TEXT NOT NULL,
        resolved_at     TEXT
      );
    `);
    await db.exec(`CREATE INDEX idx_nabor_sends_group ON nabor_sends(agent_group_id, status);`);
  },
};
