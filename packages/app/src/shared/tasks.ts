import type { TaskRecord } from '@limit-budget/core';

export interface CloudTask {
  taskKey: string;
  updatedAt: number;
  status: string;
}

export type ListedTask = TaskRecord | (CloudTask & { source: 'cloud'; surface: 'cloud' });

export const cloudStatusPattern = /^[a-z][a-z0-9_-]{0,39}$/;

export function taskTime(task: ListedTask): number {
  return task.source === 'cloud' ? task.updatedAt : (task.end ?? task.start);
}
