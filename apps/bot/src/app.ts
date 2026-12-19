import { ExplicitExecutor, type ExplicitExecutorOptions } from './explicit-executor.js';
import { createModelClient, createReloadableRegistry, type CapabilityRegistry, type ModelClient, type ModelClientLogger } from '../../../packages/model/src/index.js';
import { createSessionStore, type SessionStore } from '../../../packages/core/src/index.js';
import type { WebSearchService } from '../../../packages/search/src/index.js';
import type { AppConfig } from '../../../packages/config/src/index.js';
import { toBotRouting, toModelNodes, toCapabilityOverrides } from './config-bridge.js';
import { createModelBackedDeps } from './deps.js';
import type { RuntimeInput, RuntimeResult, RuntimeExplicitEngine } from './runtime-types.js';
import { createImagePromptPipeline, type ImagePromptPipeline } from './image-pipeline.js';
import type { ModelFallbackController } from './model-fallback.js';
import { resolveBotPersona } from './persona.js';

export const DEFAULT_CHAT_SYSTEM_PROMPT = '你是 Miobot，一个运行在 QQ/Napcat 上的中文机器人。回答要简洁、直接、有帮助。';

export interface BotAppOptions {
  /** 返回当前 normalized 配置；每次请求读取以支持热重载（模型/开关/节点索引即时生效）。 */
  getConfig: () => AppConfig;
  /** 可注入自定义 ModelClient（测试用 fake）；不传则按当前配置节点表自动构造。 */
  client?: ModelClient;
  /**
   * 能力注册表。**传实例等于关掉能力覆盖的热重载**——一旦收到实例，下面就退化成
   * `() => 该实例`，把可热重载那条分支整个绕过去，于是用户在面板上加了能力覆盖、
   * 提示热重载成功，bot 那边照旧回「当前模型不支持」。所以这里也接受一个解析器，
   * 调用方想复用自己那份 createReloadableRegistry 时传函数即可。
   */
  registry?: CapabilityRegistry | (() => CapabilityRegistry);
  /** 会话记忆；不传则按 config.llm.maxConversationRounds/Chars 自动创建。 */
  sessions?: SessionStore;
  /** P2(方案 6-P2)：用途级备用状态机；不传则管线保持无备用直调（测试兼容）。 */
  fallback?: ModelFallbackController;
  /** chat 系统提示词。 */
  chatSystemPrompt?: string;
  /** 生图提示词流水线；不传则用 ModelClient 后端(模板渲染+润色+安全改写)。 */
  pipeline?: ImagePromptPipeline;
  /** 动作执行前的功能限额/并发钩子。 */
  beforeDispatch?: ExplicitExecutorOptions['beforeDispatch'];
  /** 联网搜索服务；不传则关闭搜索注入。 */
  search?: WebSearchService;
  /** 可选日志器（透传给 BotEngine，用于诊断意图路由的 gate/caps 决策）。 */
  log?: { info(message: string, data?: Record<string, unknown>): void; warn(message: string, data?: Record<string, unknown>): void; error(message: string, data?: Record<string, unknown>): void };
}

export interface BotApp {
  engine: RuntimeExplicitEngine;
  client: ModelClient;
  sessions: SessionStore;
  /** 搜索服务；web.search 批量查询直接复用，避免每个 query 重新走一遍模型意图链。 */
  search?: WebSearchService;
  /** 现读的能力注册表。每次调用返回当前配置对应的实例——能力覆盖改了不必重启。 */
  registry: () => CapabilityRegistry;
  /** 处理一条入站消息（自动意图路由 + 能力门控分发）。 */
  handle(input: RuntimeInput): Promise<RuntimeResult>;
}

/**
 * 组装 bot 应用：ExplicitExecutor(显式操作) + model(统一模型层) + 会话记忆 + 配置桥接。
 * 这是 bot-runtime.mjs 里"failover/能力/分发/会话"内联逻辑的去向——现在全在可测的包里。
 *
 * 热重载说明：路由(nodeIndex)、引擎配置、节点表、能力注册表**全部**每次现读，
 * 面板保存后即时生效，不需要重建 app，也不需要重启进程。
 */
export function createBotApp(options: BotAppOptions): BotApp {
  // 节点表、能力注册表、并发上限全部现读：面板保存后立刻生效，不需要重启。
  // 传快照的话，换 key / 改 baseUrl / 加节点全都不会被这个客户端看到，
  // 而面板还会明确告诉用户「配置已热重载生效」。
  const injected = options.registry;
  const getRegistry = typeof injected === 'function' ? injected
    : injected ? () => injected
    : createReloadableRegistry(() => toCapabilityOverrides(options.getConfig().llm.capabilityOverrides));
  const client = options.client || createModelClient({
    nodes: () => toModelNodes(options.getConfig()),
    registry: getRegistry,
    ...(options.log ? { logger: options.log as ModelClientLogger } : {}),
    getNodeConcurrency: (i) => options.getConfig().llm.apiKeys?.[i]?.concurrency,
  });
  // 上限传函数而不是数字：这一段里其余依赖（节点表、注册表、并发、路由）全是现读的，
  // 只有会话上限是开机快照，属实现不一致——面板上改了轮数/TTL 却要重启才认。
  const sessions = options.sessions || createSessionStore({
    maxRounds: () => options.getConfig().llm.maxConversationRounds,
    maxChars: () => options.getConfig().llm.maxConversationChars,
    ttlMs: () => Math.max(0, (options.getConfig().llm.sessionTtlMinutes ?? 0) * 60_000),
  });
  const pipeline = options.pipeline || createImagePromptPipeline(client, options.getConfig, options.fallback);
  // 人格系统提示词：面板配置的 bot.persona 优先于硬编码默认值（每次请求现读支持热重载）。
  const effectiveChatSystemPrompt = (groupId?: string | number): string => {
    const persona = resolveBotPersona(options.getConfig(), groupId);
    if (persona) {
      return [persona.name ? `你的名字是${persona.name}。` : '', persona.systemPrompt || ''].filter(Boolean).join('\n');
    }
    return options.chatSystemPrompt ?? DEFAULT_CHAT_SYSTEM_PROMPT;
  };
  const deps = createModelBackedDeps({
    client,
    // ComfyUI 生图分支需要完整 AppConfig 读取节点 kind/profile；漏传会退回普通模型请求。
    getConfig: options.getConfig,
    getRouting: () => toBotRouting(options.getConfig()),
    sessions,
    chatSystemPrompt: effectiveChatSystemPrompt,
    pipeline,
    fallback: options.fallback,
    search: options.search,
    logger: options.log,
  });
  const engine = new ExplicitExecutor({
    deps,
    getConfig: options.getConfig,
    registry: getRegistry,
    beforeDispatch: options.beforeDispatch,
    log: options.log,
  });
  return {
    engine,
    client,
    sessions,
    ...(options.search ? { search: options.search } : {}),
    registry: getRegistry,
    handle: (input) => engine.handleExplicit('chat', input, { prompt: input.text }),
  };
}
