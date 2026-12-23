import type { CapabilityDescriptor, CapabilityHandler, ExecutionResult } from '../../../packages/orchestration/src/index.js';
import { createModelProbeHandler, modelProbeResultText, type ModelProbeOptions, type ModelProbeRequest } from './model-probe.js';

/** Descriptor is exported so start.ts can register it without changing builtin-capabilities.ts. */
export const MODEL_PROBE_CAPABILITY_DESCRIPTOR: CapabilityDescriptor = {
  id: 'model.probe',
  version: '1.0.0',
  name: '模型探针',
  description: '查看模型路由组和节点状态，或对指定节点做一次受控健康探测。routes/status 只读；test 默认只做最小文本探测。图片/视频只有在 action=test、allowGeneration=true 且提供 prompt 时才会真正提交一次任务；探针不会把生成的 URL、图片、视频、请求头或密钥返回给模型。可传 model、operation、group/groupId、nodeIndex 或 preferredNodeIndex。',
  provider: 'model',
  enabled: true,
  // Internal means model-visible through the Agent tool loadout, while the
  // user-facing capability catalog/help path filters it out.
  internal: true,
  effect: 'retrieve',
  riskLevel: 'low',
  mode: 'sync',
  mergeable: true,
  outputKinds: ['text'],
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['routes', 'status', 'test'], description: 'routes=查看路由组；status=查看配置状态；test=真实探测。默认 status。' },
      model: { type: 'string', description: '模型名；精确筛选同名模型的所有路由节点。' },
      operation: { type: 'string', enum: ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit', 'video.generate', 'any'], description: '要查看或测试的操作。test 必须是具体操作。' },
      group: { type: 'string', description: '路由组 id 或名称。' },
      groupId: { type: 'string', description: 'group 的兼容别名。' },
      nodeIndex: { type: 'integer', minimum: 0, description: '只检查指定节点下标。' },
      preferredNodeIndex: { type: 'integer', minimum: 0, description: '把指定节点排在候选首位，但不排除同组其他节点。' },
      allowGeneration: { type: 'boolean', description: '媒体真实测试的显式开关；默认 false。' },
      prompt: { type: 'string', description: '媒体真实测试提示词；与 allowGeneration=true 同时提供才会提交一次任务。' },
      timeoutMs: { type: 'integer', minimum: 1000, maximum: 15000, description: '单节点探测超时，服务端仍会强制限制在 1–15 秒。' },
      maxTargets: { type: 'integer', minimum: 1, maximum: 6, description: '最多检查的节点数，服务端强制不超过 6。' },
    },
    additionalProperties: false,
  },
  outputSchema: { type: 'object', additionalProperties: true },
};

export function createModelProbeCapabilityHandler(options: ModelProbeOptions): CapabilityHandler {
  const probe = createModelProbeHandler(options);
  return {
    async execute(invocation): Promise<ExecutionResult> {
      const args = (invocation.step.args || {}) as ModelProbeRequest;
      const result = await probe.probe(args, invocation.signal);
      return {
        jobId: invocation.plan.planId,
        stepId: invocation.step.id,
        status: result.ok ? 'success' : 'failed',
        outputs: [{ kind: 'text', text: modelProbeResultText(result), priority: 10, mergeable: true, meta: { skipTts: true, modelProbe: true } }],
        ...(result.error ? { error: result.error } : {}),
        diagnostics: { action: result.action, operation: result.operation, selected: result.summary?.selected || 0, tested: result.summary?.tested || 0 },
      };
    },
  };
}

/** Register the model-visible probe handler in the same map used by start.ts. */
export function registerModelProbeCapability(
  handlers: Map<string, CapabilityHandler>,
  options: ModelProbeOptions,
): CapabilityHandler {
  const handler = createModelProbeCapabilityHandler(options);
  handlers.set(MODEL_PROBE_CAPABILITY_DESCRIPTOR.id, handler);
  return handler;
}
