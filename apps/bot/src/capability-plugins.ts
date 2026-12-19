import { promises as fs, watch as watchFs, type FSWatcher } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { CapabilityDescriptor, CapabilityHandler } from '../../../packages/orchestration/src/index.js';
import type { StructuredLogger } from '../../../packages/logger/src/index.js';

/**
 * T4.2 插件注册 API 的目录加载器。
 *
 * 数据目录 capabilities/*.mjs，模块 default 导出工厂：
 *   export default (ctx) => ({ descriptor, handler })
 * ctx 提供 getConfig / client / logger / dataDir——插件可以拿模型客户端做自己的事。
 * 单个插件加载失败只告警不拖垮启动；成功清单写入 capabilities/plugins.json，
 * web 面板进程（独立进程，不执行插件 JS）读清单展示，实现"面板可见"。
 */

export interface CapabilityPluginContext {
  getConfig: () => unknown;
  client: unknown;
  logger?: StructuredLogger;
  dataDir: string;
}

export interface LoadedCapabilityPlugin {
  descriptor: CapabilityDescriptor;
  handler: CapabilityHandler;
  source: string;
}

export interface CapabilityPluginManifestEntry {
  id: string;
  name: string;
  version: string;
  description: string;
  source: string;
  loadedAt: string;
  descriptor: CapabilityDescriptor;
}

export function pluginManifestPath(capabilitiesDir: string): string {
  return path.join(capabilitiesDir, 'plugins.json');
}

export async function loadCapabilityPlugins(
  capabilitiesDir: string,
  ctx: CapabilityPluginContext,
  register: (plugin: LoadedCapabilityPlugin) => void,
  options: { logger?: StructuredLogger } = {},
): Promise<CapabilityPluginManifestEntry[]> {
  const manifest: CapabilityPluginManifestEntry[] = [];
  let files: string[] = [];
  try {
    files = (await fs.readdir(capabilitiesDir)).filter((file) => file.endsWith('.mjs')).sort();
  } catch {
    return manifest; // 目录不存在 = 无插件，正常路径
  }
  for (const file of files) {
    try {
      const mod = await import(pathToFileURL(path.join(capabilitiesDir, file)).href);
      const factory = (mod as { default?: unknown; plugin?: unknown }).default || (mod as { plugin?: unknown }).plugin;
      if (typeof factory !== 'function') throw new Error('缺少 default 导出工厂函数 (ctx) => ({ descriptor, handler })');
      const loaded = (factory as (ctx: CapabilityPluginContext) => { descriptor?: CapabilityDescriptor; handler?: CapabilityHandler })(ctx);
      if (!loaded?.descriptor?.id || typeof loaded?.handler?.execute !== 'function') {
        throw new Error('插件形态无效：需要 { descriptor: {id, ...}, handler: { execute } }');
      }
      const descriptor = { ...loaded.descriptor, presentationHint: String(loaded.descriptor.presentationHint || '').trim() };
      register({ descriptor, handler: loaded.handler, source: file });
      manifest.push({
        id: descriptor.id,
        name: String(descriptor.name || descriptor.id),
        version: String(descriptor.version || '-'),
        description: String(descriptor.description || ''),
        source: file,
        loadedAt: new Date().toISOString(),
        descriptor,
      });
      options.logger?.info('能力插件已加载', { id: loaded.descriptor.id, source: file });
    } catch (error) {
      options.logger?.warn('能力插件加载失败，已跳过', { file, error: String((error as Error)?.message || error) });
    }
  }
  try {
    await fs.mkdir(capabilitiesDir, { recursive: true });
    await fs.writeFile(pluginManifestPath(capabilitiesDir), JSON.stringify({ plugins: manifest }, null, 2), 'utf8');
  } catch (error) {
    options.logger?.warn('能力插件清单写入失败（面板将看不到插件，不影响运行）', { error: String((error as Error)?.message || error) });
  }
  return manifest;
}

export interface CapabilityPluginReloader {
  /** 串行重载插件目录；失败的已加载插件继续保留。 */
  reload(): Promise<CapabilityPluginManifestEntry[]>;
  /** 监听目录变化，返回停止监听的函数。 */
  watch(): () => void;
  close(): void;
}

interface PluginReloadRecord {
  source: string;
  signature: string;
  plugin: LoadedCapabilityPlugin;
  loadedAt: string;
}

/**
 * 运行期插件装配器。插件是用户可编辑的能力来源，单纯在启动时 import
 * 会让面板保存后的文件变化一直等到重启才生效；这里按文件签名增量重载，
 * 对删除执行注销，对修改使用带 query 的 import 规避 ESM 模块缓存。
 */
export function createCapabilityPluginReloader(
  capabilitiesDir: string,
  ctx: CapabilityPluginContext,
  register: (plugin: LoadedCapabilityPlugin) => void,
  unregister: (capabilityId: string) => void,
  options: { logger?: StructuredLogger } = {},
): CapabilityPluginReloader {
  const records = new Map<string, PluginReloadRecord>();
  const owners = new Map<string, string>();
  let tail: Promise<CapabilityPluginManifestEntry[]> = Promise.resolve([]);
  let watcher: FSWatcher | undefined;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  const writeManifest = async (manifest: CapabilityPluginManifestEntry[]): Promise<void> => {
    try {
      await fs.mkdir(capabilitiesDir, { recursive: true });
      await fs.writeFile(pluginManifestPath(capabilitiesDir), JSON.stringify({ plugins: manifest }, null, 2), 'utf8');
    } catch (error) {
      options.logger?.warn('能力插件清单写入失败（面板将看不到插件，不影响运行）', { error: String((error as Error)?.message || error) });
    }
  };

  const reloadNow = async (): Promise<CapabilityPluginManifestEntry[]> => {
    if (closed) return manifestFromRecords(records);
    let files: string[];
    try {
      files = (await fs.readdir(capabilitiesDir)).filter((file) => file.endsWith('.mjs')).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        options.logger?.warn('能力插件目录读取失败', { error: String((error as Error)?.message || error) });
      }
      return manifestFromRecords(records);
    }
    const fileSet = new Set(files);
    for (const [source, record] of records) {
      if (fileSet.has(source)) continue;
      records.delete(source);
      if (owners.get(record.plugin.descriptor.id) === source) {
        owners.delete(record.plugin.descriptor.id);
        try { unregister(record.plugin.descriptor.id); } catch (error) {
          options.logger?.warn('能力插件注销失败', { id: record.plugin.descriptor.id, source, error: String((error as Error)?.message || error) });
        }
      }
      options.logger?.info('能力插件已移除', { id: record.plugin.descriptor.id, source });
    }

    for (const source of files) {
      const filePath = path.join(capabilitiesDir, source);
      let signature = '';
      try {
        const stat = await fs.stat(filePath);
        signature = `${stat.mtimeMs}:${stat.size}`;
      } catch (error) {
        options.logger?.warn('能力插件文件状态读取失败', { source, error: String((error as Error)?.message || error) });
        continue;
      }
      const previous = records.get(source);
      if (previous?.signature === signature) continue;
      try {
        const plugin = await importPluginFile(filePath, ctx, signature);
        const priorId = previous?.plugin.descriptor.id;
        if (priorId && priorId !== plugin.descriptor.id && owners.get(priorId) === source) {
          owners.delete(priorId);
          try { unregister(priorId); } catch { /* best effort */ }
        }
        register(plugin);
        owners.set(plugin.descriptor.id, source);
        records.set(source, { source, signature, plugin, loadedAt: new Date().toISOString() });
        options.logger?.info(previous ? '能力插件已热重载' : '能力插件已加载', { id: plugin.descriptor.id, source });
      } catch (error) {
        // A bad edit must not remove the last known-good handler.
        if (previous) {
          options.logger?.warn('能力插件热重载失败，继续使用上一版本', { source, id: previous.plugin.descriptor.id, error: String((error as Error)?.message || error) });
        } else {
          options.logger?.warn('能力插件加载失败，已跳过', { source, error: String((error as Error)?.message || error) });
        }
      }
    }

    // Re-register survivors in source order so duplicate ids have deterministic
    // ownership after one of the files is removed.
    const ordered = [...records.values()].sort((a, b) => a.source.localeCompare(b.source));
    for (const record of ordered) {
      try {
        register(record.plugin);
        owners.set(record.plugin.descriptor.id, record.source);
      } catch (error) {
        options.logger?.warn('能力插件重新装配失败', { id: record.plugin.descriptor.id, source: record.source, error: String((error as Error)?.message || error) });
      }
    }
    const manifest = manifestFromRecords(records);
    await writeManifest(manifest);
    return manifest;
  };

  const reload = (): Promise<CapabilityPluginManifestEntry[]> => {
    const run = tail.then(reloadNow, reloadNow);
    tail = run.then(() => manifestFromRecords(records), () => manifestFromRecords(records));
    return run;
  };

  const watch = (): (() => void) => {
    if (watcher || closed) return () => undefined;
    try {
      watcher = watchFs(capabilitiesDir, { persistent: false }, () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = undefined;
          void reload().catch((error) => options.logger?.warn('能力插件热重载异常', { error: String((error as Error)?.message || error) }));
        }, 250);
        debounceTimer.unref?.();
      });
      watcher.on('error', (error) => options.logger?.warn('能力插件目录监听异常', { error: String((error as Error)?.message || error) }));
    } catch (error) {
      options.logger?.warn('能力插件目录监听启动失败', { error: String((error as Error)?.message || error) });
    }
    return () => close();
  };

  const close = (): void => {
    closed = true;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = undefined;
    try { watcher?.close(); } catch { /* best effort */ }
    watcher = undefined;
  };

  return { reload, watch, close };
}

async function importPluginFile(filePath: string, ctx: CapabilityPluginContext, cacheBust: string): Promise<LoadedCapabilityPlugin> {
  const url = `${pathToFileURL(filePath).href}?v=${encodeURIComponent(cacheBust || String(Date.now()))}`;
  const mod = await import(url);
  const factory = (mod as { default?: unknown; plugin?: unknown }).default || (mod as { plugin?: unknown }).plugin;
  if (typeof factory !== 'function') throw new Error('缺少 default 导出工厂函数 (ctx) => ({ descriptor, handler })');
  const loaded = (factory as (ctx: CapabilityPluginContext) => { descriptor?: CapabilityDescriptor; handler?: CapabilityHandler })(ctx);
  if (!loaded?.descriptor?.id || typeof loaded?.handler?.execute !== 'function') {
    throw new Error('插件形态无效：需要 { descriptor: {id, ...}, handler: { execute } }');
  }
  const descriptor = {
    ...loaded.descriptor,
    // Keep tool prompt growth bounded even when a plugin author supplies a very
    // long display recommendation. The descriptor remains available in the
    // panel manifest; only the model-facing hint is compacted.
    presentationHint: String(loaded.descriptor.presentationHint || '').trim().slice(0, 600),
  };
  return { descriptor, handler: loaded.handler, source: path.basename(filePath) };
}

function manifestFromRecords(records: Map<string, PluginReloadRecord>): CapabilityPluginManifestEntry[] {
  return [...records.values()]
    .sort((a, b) => a.source.localeCompare(b.source))
    .map((record) => ({
      id: record.plugin.descriptor.id,
      name: String(record.plugin.descriptor.name || record.plugin.descriptor.id),
      version: String(record.plugin.descriptor.version || '-'),
      description: String(record.plugin.descriptor.description || ''),
      source: record.source,
      loadedAt: record.loadedAt,
      descriptor: record.plugin.descriptor,
    }));
}
