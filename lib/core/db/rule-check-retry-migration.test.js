import { describe, expect, test } from 'vitest';

import { migrations } from '../../../migrations/index.js';
import { getTestDatabase } from '../../test/helpers.js';

import { migrate } from './migrate.js';

const db = getTestDatabase('rule-check-retry-migration');

describe('the rule-check-retry migration', () => {
  test('adds a retry time to the members, keeping when they were checked', async () => {
    await migrate(
      db,
      migrations.filter(({ version }) => version < 17),
    );

    await db.batch([
      {
        sql:
          'INSERT INTO "user" (id, name, email, emailVerified, createdAt, updatedAt) ' +
          'VALUES (?, ?, ?, 0, ?, ?)',
        params: ['u1', 'Ada', 'ada@example.com', '2026-01-01', '2026-01-01'],
      },
      {
        sql:
          'INSERT INTO rule_member (user_id, rule_id, created_at, checked_at) ' +
          'VALUES (?, ?, ?, ?)',
        params: ['u1', 'r1', 1, 2],
      },
    ]);

    await expect(
      migrate(
        db,
        migrations.filter(({ version }) => version <= 17),
      ),
    ).resolves.toBe(17);
    await expect(db.first('SELECT * FROM rule_member')).resolves.toEqual({
      user_id: 'u1',
      rule_id: 'r1',
      created_at: 1,
      checked_at: 2,
      retry_at: null,
    });
  });
});
