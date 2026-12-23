import { existsSync, readFileSync } from 'node:fs';
import type { LearnedCapability } from './memory.js';

/** bot 持久化能力档案的只读快照；不会触发回写或覆盖正在学习的新记录。 */
export function loadCapabilityEntries(filePath: string): Record<string, LearnedCapability> {
  if (!existsSync(filePath)) return {};
  const raw = JSON.parse(readFileSync(filePath, 'utf8')) as { entries?: Record<string, LearnedCapability> };
  return Object.fromEntries(Object.entries(raw?.entries || {}).filter(([, value]) => Array.isArray(value?.operations)));
}
