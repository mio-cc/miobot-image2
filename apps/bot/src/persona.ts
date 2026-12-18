import type { AppConfig } from '../../../packages/config/src/index.js';

export interface ResolvedBotPersona {
  name?: string;
  systemPrompt?: string;
}

/** Resolve the per-group persona over the enabled global persona. */
export function resolveBotPersona(cfg: AppConfig, groupId?: string | number): ResolvedBotPersona | undefined {
  const global = cfg.bot?.persona?.enabled ? cfg.bot.persona : undefined;
  const group = groupId === undefined || groupId === null
    ? undefined
    : cfg.bot?.groupOverrides?.[String(groupId)]?.persona;

  // An explicit group disable suppresses persona instructions for this group.
  if (group?.enabled === false) return undefined;

  const name = String(group?.name || global?.name || '').trim();
  const systemPrompt = String(group?.systemPrompt || global?.systemPrompt || '').trim();
  if (!name && !systemPrompt) return undefined;
  return { ...(name ? { name } : {}), ...(systemPrompt ? { systemPrompt } : {}) };
}
