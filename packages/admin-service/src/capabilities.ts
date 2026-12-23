import { describeLearned, healingKey, type ModelOperation } from '../../model/src/index.js';
import { createAdminModelRoutes } from './model-routes.js';

/**
 * 能力体检：逐项检查「这项能力配的模型能不能干这活」。
 *
 * 用户在真正发消息之前就能看到问题，而不是等群里收到一句看不懂的 400。
 * 具体模型使用用户覆盖或模型档案，路由组按用途检查可用成员。
 */

export interface CapabilityBinding {
  key: string;
  label: string;
  /** 触发方式，展示用。 */
  trigger: string;
  operation: ModelOperation;
  nodeIndex: number;
  nodeName: string;
  model: string;
  enabled: boolean;
  /** 具体模型或路由组可用的全部能力。 */
  operations: ModelOperation[];
  /** 能力来自用户覆盖还是自动推断。 */
  source: 'override' | 'inferred';
  ok: boolean;
  reason?: string;
  /** 运行期参数自愈学到的东西，用于排障展示。 */
  learned?: { dropped: string[]; renamed: Record<string, string> };
}

export const OPERATION_LABELS: Record<string, string> = {
  chat: '对话',
  vision: '视觉',
  interrogate: '反推',
  'image.generate': '生图',
  'image.edit': '改图',
  'video.generate': '视频',
};

interface BindingSpec {
  key: string;
  label: string;
  trigger: string;
  operation: ModelOperation;
  nodePath: string;
  modelPath: string;
  enabledPath?: string;
  /** enabled 取反（例如没有开关就恒为 true）。 */
  alwaysEnabled?: boolean;
}

const SPECS: BindingSpec[] = [
  { key: 'chat', label: '日常对话', trigger: '@bot / 私聊', operation: 'chat', nodePath: 'llm.chatNodeIndex', modelPath: 'llm.chatModel', enabledPath: 'llm.chatEnabled' },
  { key: 'image', label: '文生图', trigger: '画 / 生图 / draw', operation: 'image.generate', nodePath: 'llm.imageNodeIndex', modelPath: 'llm.imageModel', enabledPath: 'llm.imageEnabled' },
  { key: 'edit', label: '改图 / 图生图', trigger: '改图 / i2i', operation: 'image.edit', nodePath: 'llm.editNodeIndex', modelPath: 'llm.editModel', alwaysEnabled: true },
  { key: 'video', label: '视频生成', trigger: '视频 / video', operation: 'video.generate', nodePath: 'llm.videoNodeIndex', modelPath: 'llm.videoModel', enabledPath: 'llm.videoEnabled' },
  { key: 'interrogate', label: '图片反推', trigger: '反推 / 看图', operation: 'interrogate', nodePath: 'llm.interrogateNodeIndex', modelPath: 'llm.interrogateModel', alwaysEnabled: true },
  { key: 'enhance', label: '提示词润色', trigger: '画 润色 …', operation: 'chat', nodePath: 'llm.enhanceNodeIndex', modelPath: 'llm.enhanceModel', enabledPath: 'llm.enhanceEnabled' },
  { key: 'freeMode', label: '自由模式规划', trigger: '@bot 直接说话', operation: 'chat', nodePath: 'freeMode.nodeIndex', modelPath: 'freeMode.model', enabledPath: 'freeMode.enabled' },
  { key: 'intentRecognition', label: '自然语言意图识别', trigger: '自然语言 → 命令 / 功能', operation: 'chat', nodePath: 'intentRecognition.nodeIndex', modelPath: 'intentRecognition.model', enabledPath: 'intentRecognition.enabled' },
  { key: 'codeRender', label: '代码画图', trigger: 'HTML / SVG / Canvas / Three.js', operation: 'chat', nodePath: 'codeRender.nodeIndex', modelPath: 'codeRender.model', enabledPath: 'codeRender.enabled' },
  { key: 'comfyuiTransform', label: 'ComfyUI 参数转化', trigger: '自然语言 → prompt + 参数', operation: 'chat', nodePath: 'comfyuiTransform.nodeIndex', modelPath: 'comfyuiTransform.model', enabledPath: 'comfyuiTransform.enabled' },
  { key: 'canvasImage', label: '画布文生图', trigger: '画布前台', operation: 'image.generate', nodePath: 'canvas.imageNodeIndex', modelPath: 'canvas.imageModel', enabledPath: 'canvas.enabled' },
  { key: 'canvasEdit', label: '画布改图', trigger: '画布前台', operation: 'image.edit', nodePath: 'canvas.editNodeIndex', modelPath: 'canvas.editModel', enabledPath: 'canvas.enabled' },
  { key: 'canvasInterrogate', label: '画布反推', trigger: '画布前台', operation: 'interrogate', nodePath: 'canvas.interrogateNodeIndex', modelPath: 'canvas.interrogateModel', enabledPath: 'canvas.enabled' },
  // 绑的是朗读前的文本改写模型，不是语音合成本身（合成走 bot.tts 的第三方服务，不是节点里的模型）。
  { key: 'tts', label: '语音文本前处理', trigger: '自动朗读前改写', operation: 'chat', nodePath: 'bot.tts.preprocess.nodeIndex', modelPath: 'bot.tts.preprocess.model', enabledPath: 'bot.tts.enabled' },
];

function getPath(target: unknown, dotted: string): unknown {
  return dotted.split('.').reduce<any>((acc, key) => (acc == null ? acc : acc[key]), target);
}

/** 逐项体检。config 是当前生效的配置（真实值，不是打码版）。 */
export function checkCapabilityBindings(config: unknown): CapabilityBinding[] {
  const { registry, nodes, resolveRoute } = createAdminModelRoutes(config);

  return SPECS.map((spec) => {
    const preferredNodeIndex = Number(getPath(config, spec.nodePath) ?? 0) || 0;
    const model = String(getPath(config, spec.modelPath) ?? '').trim();
    const enabled = spec.alwaysEnabled ? true : getPath(config, spec.enabledPath || '') !== false;
    const route = resolveRoute(model, preferredNodeIndex, spec.operation);
    const nodeIndex = route?.target?.nodeIndex ?? preferredNodeIndex;
    const node = nodes[nodeIndex];
    const nodeName = node?.name || `节点 ${nodeIndex + 1}`;
    const operationLabel = OPERATION_LABELS[spec.operation] || spec.operation;

    // 保留配置中的选择器，能力来源和自愈记录按实际命中的成员查询。
    const memberModel = route ? route.target?.model : model;
    const resolved = memberModel ? registry.resolve(memberModel, node) : undefined;
    const base: Omit<CapabilityBinding, 'ok' | 'reason'> = {
      key: spec.key,
      label: spec.label,
      trigger: spec.trigger,
      operation: spec.operation,
      nodeIndex,
      nodeName,
      model,
      enabled,
      operations: route?.operations ?? resolved?.operations ?? [],
      source: resolved?.source === 'user-override' ? 'override' : 'inferred',
      learned: memberModel === undefined ? undefined : describeLearned(healingKey(node, memberModel)),
    };

    if (!model || model === 'none') {
      return { ...base, ok: !enabled, reason: enabled ? '未配置模型' : '未启用' };
    }

    // 组由路由目录选择可用成员，首选节点失效时仍可命中其他节点。
    if (route) {
      if (!route.exists) {
        return { ...base, ok: false, reason: `路由组「${model}」不存在或没有可用成员` };
      }
      if (!route.target) {
        return { ...base, ok: false, reason: `路由组「${model}」没有支持「${operationLabel}」的可用成员` };
      }
      return { ...base, ok: true };
    }

    if (!node) return { ...base, ok: false, reason: `节点 ${nodeIndex + 1} 不存在` };
    if (node.enabled === false) return { ...base, ok: false, reason: `节点「${nodeName}」已停用` };
    if (!String(node.baseUrl || '').trim()) return { ...base, ok: false, reason: `节点「${nodeName}」没有填 Base URL` };

    if (!base.operations.includes(spec.operation)) {
      return {
        ...base,
        ok: false,
        reason: `${model} 看起来不具备「${operationLabel}」能力。`
          + '如果这是中转/反代且实际支持，可在能力覆盖里手动指定。',
      };
    }

    return { ...base, ok: true };
  });
}

/** 查任意「节点 + 模型」组合或模型组的能力，面板改模型时实时展示徽标。 */
export function resolveModelCapabilities(config: unknown, nodeIndex: number, model: string) {
  const { registry, nodes, resolveRoute } = createAdminModelRoutes(config);
  const route = resolveRoute(model, nodeIndex);
  const effectiveNodeIndex = route?.target?.nodeIndex ?? nodeIndex;
  const memberModel = route ? route.target?.model : model;
  const node = nodes[effectiveNodeIndex];

  return {
    nodeIndex: effectiveNodeIndex,
    model,
    operations: route?.operations ?? (model ? registry.operationsOf(model, node) : []),
    learned: memberModel === undefined ? undefined : describeLearned(healingKey(node, memberModel)),
  };
}
