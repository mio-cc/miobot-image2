import path from 'node:path';
import { loadCapabilityEntries } from '../../model/src/capability/load-memory.js';
import type { AppConfig } from '../../config/src/index.js';
import { toCapabilityOverrides, toModelNodes } from '../../model/src/config-nodes.js';
import {
  ALL_OPERATIONS, buildModelRouteCatalog, canonicalModelId, createCapabilityRegistry, createInMemoryCapabilityMemory, dialectFor,
  type CapabilityRegistry, type ModelNode, type ModelOperation, type ModelRouteCatalog,
} from '../../model/src/index.js';

// 批量列目录时按成员计算，避免为每个模型的每项操作重新扫描整个目录。
function memberOperations(node: ModelNode, model: string, registry: CapabilityRegistry) {
  const dialect = dialectFor(node, model);
  return ALL_OPERATIONS.filter((operation) => {
    if (!dialect.supports(operation)) return false;
    // 与 resolveTargets 一致：媒体操作需要明确支持，文本和视觉允许尝试未知模型。
    if (operation === 'chat' || operation === 'vision' || operation === 'interrogate') {
      return registry.shouldAttempt(model, operation, node);
    }
    return registry.can(model, operation, node);
  });
}

function readCapabilityMemory() {
  const dataDir = process.env.MIOBOT_DATA_DIR || process.env.MIOBOT_RUNTIME_DIR;
  if (!dataDir) return undefined;
  try {
    return createInMemoryCapabilityMemory(loadCapabilityEntries(path.join(dataDir, 'model-capabilities.json')));
  } catch { return undefined; } // 与 bot 一致，损坏时退回用户覆盖和内置档案。
}

/** 每次请求使用同一份配置快照。只绑定具体模型时无需构建路由目录。 */
export function createAdminModelRoutes(config: unknown) {
  const cfg = config as AppConfig | undefined;
  const registry = createCapabilityRegistry({ overrides: toCapabilityOverrides(cfg?.llm?.capabilityOverrides), memory: readCapabilityMemory() });
  const nodes = Array.isArray(cfg?.llm?.apiKeys) ? toModelNodes(cfg) : [];
  let snapshot: ModelRouteCatalog | undefined;

  function routes() {
    return snapshot ??= buildModelRouteCatalog(nodes, registry, { dialectFor });
  }

  function listGroups() {
    const catalog = routes();
    return catalog.groups.map(({ id, name, kind, operation, members }) => {
      // 显式投影，节点的地址、请求头、密钥和凭据指纹都不进入响应。
      const targets = members.map(({ nodeIndex, model }) => ({
        nodeIndex,
        model,
        operations: operation ? [operation] : memberOperations(nodes[nodeIndex], model, registry),
      }));
      const operations = ALL_OPERATIONS.filter((op) => targets.some((target) => target.operations.includes(op)));
      return { id, name, kind, operation, members: targets, operations };
    });
  }

  function resolveRoute(model: string, preferredNodeIndex: number, operation?: ModelOperation) {
    const requested = model.trim();
    if (!/^(?:auto(?:\/|$)|group\/)/i.test(requested)) return undefined;
    const catalog = routes();
    // 同名的真实模型优先，派生组由目录自动分配带后缀的 ID。
    const key = canonicalModelId(requested);
    if (catalog.modelIds.some((id) => canonicalModelId(id) === key)) return undefined;

    const operations = ALL_OPERATIONS.filter((op) => catalog.resolveTargets(requested, { operation: op }).length > 0);
    const [target] = catalog.resolveTargets(requested, { operation, preferredNodeIndex });
    const exists = operations.length > 0 || catalog.resolveTargets(requested).length > 0;
    return { exists, operations, target };
  }

  return { registry, nodes, listGroups, resolveRoute };
}
