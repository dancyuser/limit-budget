import { describe, expect, it } from 'vitest';
import { parseCloudPage } from '../src/providers/codexCloud.js';
import { Store } from '../src/shared/db.js';
import { tasksCsv } from '../src/shared/export.js';
import { UsageService } from '../src/shared/service.js';

describe('журнал Codex Cloud', () => {
  it('выгружает задачу без локального журнала и сохраняет только метаданные', () => {
    const updated = Date.UTC(2026, 11, 3, 12);
    const tasks = parseCloudPage(JSON.stringify({
      cursor: 'next-page',
      tasks: [{
        id: 'remote-task-1',
        updated_at: '2026-12-03T12:00:00.000Z',
        status: 'ready',
        title: 'private title',
        summary: 'private text',
        url: 'https://example.test/private',
      }],
    }), updated);
    expect(tasks.cursor).toBe('next-page');
    expect(tasks.tasks).toEqual([{ taskKey: expect.stringMatching(/^[a-f0-9]{64}$/), updatedAt: updated, status: 'ready' }]);
    const db = new Store(':memory:');
    try {
      db.startTask({
        provider: 'chatgpt', source: 'rollout', surface: 'codex_cli', start: updated - 120_000, end: updated - 30_000,
      });
      db.upsertCloudTasks(tasks.tasks);
      db.upsertCloudTasks([{ ...tasks.tasks[0], updatedAt: updated - 1000, status: 'queued' }]);
      const service = new UsageService({ store: db, providers: [] });
      const listed = service.listedTasks(updated - 120_000, updated);
      expect(listed.map((task) => task.source)).toEqual(['rollout', 'cloud']);
      expect(listed[1]).toEqual({ ...tasks.tasks[0], source: 'cloud', surface: 'cloud' });
      expect(service.historyTasks(updated - 120_000, updated)).toHaveLength(1);
      expect(tasksCsv(listed)).toContain(',,cloud,,,cloud,,2026-12-03T12:00:00.000Z,ready,');
    } finally {
      db.close();
    }
  });

  it('распознаёт секунды Unix и отклоняет поломанный формат', () => {
    const updated = Date.UTC(2026, 11, 3, 12);
    const page = parseCloudPage(JSON.stringify({
      tasks: [{ id: 'remote-task-1', updated_at: updated / 1000, status: '=invalid' }],
    }), updated);
    expect(page.tasks[0]).toMatchObject({ updatedAt: updated, status: 'unknown' });
    expect(() => parseCloudPage('{"tasks":[{"id":"invalid"}]}', updated)).toThrow();
  });
});
