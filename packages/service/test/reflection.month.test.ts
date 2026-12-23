import { test, expect } from 'vitest';
import { reflectVault, DAY } from './reflectHarness.js';
import { nextTask } from '../src/reflection/tasks.js';
import { answerTask } from '../src/reflection/answers.js';
import { isUnprovenReflection } from '../src/reflection/labels.js';
import { runHousekeeping } from '../src/housekeeping/housekeeping.js';
import { setSettings } from '../src/settings/settings.js';

test('a month with a model that always answers "lesson" feeds on nothing of its own', async () => {
  const v = reflectVault();
  setSettings(v.ctx, { values: { 'backup.enabled': false } });
  const mine = Array.from({ length: 5 }, (_, i) => v.mem(`my own lesson ${i}`, { kind: 'lesson', origin: 'user', trust: 'trusted', body: `the user wrote number ${i}` }));
  const own = () => v.db.prepare(`SELECT id, kind, title, body, tags, status, trust, confidence, updated_at, helpful_count FROM memories WHERE origin = 'user' ORDER BY id`).all();
  const before = own();
  const associates = Array.from({ length: 20 }, (_, i) => v.mem(`fact special${i}`, { kind: i % 2 ? 'knowledge' : 'skill', tags: [`t${i % 5}`] }));
  associates.forEach((id) => v.recalled(id, 4));

  let made = 0;
  let sessions = 0;
  for (let day = 0; day < 30; day += 1) {
    for (let i = 0; i < 3; i += 1) v.exp(`task ${day % 6} of the garden planner went wrong at step ${i} on day ${day}`);
    let today = 0;
    let matches = 0;
    for (let s = 0; s < 2; s += 1) {
      sessions += 1;
      let sessionId: string | undefined;
      for (;;) {
        const r = nextTask(v.ctx, sessionId ? { sessionId } : {});
        if (!r.task) break;
        sessionId = r.sessionId!;
        if (r.task.finder === 'same_kind') matches += 1; else today += 1;
        // Asking which tasks a lesson is about makes nothing new, so those may be asked about.
        if (r.task.finder !== 'same_kind') for (const m of r.task.memories) expect(isUnprovenReflection(v.db, m.id), `task on day ${day} holds ${m.title}`).toBe(false);
        const sources = r.task.memories.map((m) => m.id);
        // Alike on purpose: what reflection makes would be good food for a close call or a repeated trouble.
        const a = answerTask(v.ctx, { taskId: r.task.id, answer: { type: 'lesson', title: `garden planner idea${made}`, body: ['a', 'b', 'c', 'd', 'e'].map((x) => `${x}word${made}`).join(' ') + ` special${made % 20}`, sources, reason: 'r' } });
        // Often recalled and sharing a rare word with a fact: exactly what a finder would love to pick up again.
        if (a.stored === 'lesson') { made += 1; v.recalled(a.memoryId!, 9); }
        v.pass(30_000);
      }
      v.pass(6 * 3_600_000);
    }
    expect(today).toBeLessThanOrEqual(10);
    expect(matches).toBeLessThanOrEqual(20);
    v.at(new Date(Date.parse('2026-12-22T10:00:00.000Z') + (day + 1) * DAY).toISOString());
    expect((await runHousekeeping(v.ctx, v.ctx.now(), { force: true })).warnings).toEqual([]);
  }
  expect(made).toBeGreaterThan(10);
  expect(sessions).toBe(60);
  expect(own()).toEqual(before);
  expect(mine).toHaveLength(5);
  expect(v.count('lesson_state WHERE proven = 1')).toBe(0);
  expect(v.count("events WHERE type = 'lesson_promoted'")).toBe(0);
  // Nobody used any of them: a month later all are gone from use.
  v.pass(31 * DAY);
  await runHousekeeping(v.ctx, v.ctx.now(), { force: true });
  expect(v.count("memories m JOIN reflected_memories r ON r.memory_id = m.id AND m.status = 'active'")).toBe(0);
  v.close();
}, 60_000);
