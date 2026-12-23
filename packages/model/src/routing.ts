import type { ModelOperation, ModelNode } from './ports.js';
import type { CapabilityRegistry } from './capability/registry.js';
import { canonicalModelId } from './model-identity.js';

/** A concrete model invocation target. The model string is the spelling
 * declared by that node, so a provider-specific casing or prefix is retained
 * when the target is eventually sent upstream. */
export interface ModelRouteTarget {
  nodeIndex: number;
  model: string;
}

export type ModelRouteGroupKind = 'same-model' | 'capability';

/** A derived route group. It is intentionally configuration-free and can be
 * rebuilt whenever the live node list or capability memory changes. */
export interface ModelRouteGroup {
  id: string;
  name: string;
  operation?: ModelOperation;
  kind: ModelRouteGroupKind;
  members: ModelRouteTarget[];
}

/** The model-node shape used by the route builder. kind is optional because
 * it is present in AppConfig but is deliberately not part of ModelNode yet. */
export interface ModelRouteNode extends ModelNode {
  kind?: string;
}

/** Structural subset of a dialect. Keeping this local avoids importing the
 * client (and therefore avoids a client -> routing -> client cycle). */
export interface ModelRouteDialect {
  supports(operation: ModelOperation): boolean;
}

export type ModelRouteDialectResolver = (
  node: ModelRouteNode,
  model: string,
) => ModelRouteDialect | undefined;

export interface BuildModelRouteCatalogOptions {
  /** Optional provider dialect resolver, normally the existing dialectFor. */
  dialectFor?: ModelRouteDialectResolver;
  /** Alias for callers that prefer a resolver name. */
  resolveDialect?: ModelRouteDialectResolver;
}

export interface ModelRouteCatalog {
  /** Groups are ordered by first declaration, then by capability group order. */
  groups: ModelRouteGroup[];
  /** Canonical model IDs declared by the eligible nodes, case-insensitive. */
  modelIds: string[];
  /** Find a derived group by its stable ID. */
  getGroup(id: string): ModelRouteGroup | undefined;
  /** Resolve a model, auto/model, or group/capability request. */
  resolveTargets(requested: string | undefined, options?: ResolveModelRouteTargetsOptions): ModelRouteTarget[];
  /** Check a concrete target against the live dialect and learned capability. */
  supportsTarget?(target: ModelRouteTarget, operation: ModelOperation): boolean;
}

export interface PreferredModelRouteTarget {
  nodeIndex?: number;
  model?: string;
}

export interface ResolveModelRouteTargetsOptions {
  /** Filter same-model groups by a concrete operation when supplied. */
  operation?: ModelOperation;
  /** Put an existing preferred node/model at the head of the result. */
  preferred?: PreferredModelRouteTarget;
  /** Convenience aliases for callers that already have routing fields. */
  preferredNodeIndex?: number;
  preferredModel?: string;
}

export const MODEL_CAPABILITY_GROUP_IDS = Object.freeze({
  image: 'group/image',
  imageEdit: 'group/image-edit',
  video: 'group/video',
});

const CAPABILITY_GROUPS: ReadonlyArray<{
  operation: ModelOperation;
  preferredId: string;
  name: string;
}> = [
  { operation: 'image.generate', preferredId: MODEL_CAPABILITY_GROUP_IDS.image, name: 'image' },
  { operation: 'image.edit', preferredId: MODEL_CAPABILITY_GROUP_IDS.imageEdit, name: 'image-edit' },
  { operation: 'video.generate', preferredId: MODEL_CAPABILITY_GROUP_IDS.video, name: 'video' },
];

/**
 * Build the derived routing catalog from the live model nodes.
 *
 * Same-model groups are based only on exact declared IDs (after trimming and
 * case folding). Media capability groups are stricter: an entry must be
 * positively known by CapabilityRegistry.can() and supported by its dialect.
 * Unknown models therefore remain absent from media groups even though the
 * execution layer may still allow a one-time request through shouldAttempt().
 */
export function buildModelRouteCatalog(
  nodes: readonly ModelRouteNode[],
  registry: CapabilityRegistry,
  options: BuildModelRouteCatalogOptions = {},
): ModelRouteCatalog {
  const eligible = collectEligibleModels(nodes);
  const modelIds = uniqueCanonicalModels(eligible);
  const reserved = new Set(collectAllDeclaredModelIds(nodes));
  const usedGroupIds = new Set<string>();
  const groups: ModelRouteGroup[] = [];
  const groupsById = new Map<string, ModelRouteGroup>();
  const sameModelGroups = new Map<string, ModelRouteGroup>();

  for (const entry of eligible) {
    let group = sameModelGroups.get(entry.modelKey);
    if (!group) {
      const id = allocateGroupId('auto/' + entry.model, reserved, usedGroupIds);
      group = {
        id,
        name: entry.model,
        kind: 'same-model',
        members: [],
      };
      sameModelGroups.set(entry.modelKey, group);
      groups.push(group);
      groupsById.set(id, group);
    }
    appendTarget(group.members, { nodeIndex: entry.nodeIndex, model: entry.model });
  }

  const dialectFor = options.dialectFor || options.resolveDialect;
  for (const definition of CAPABILITY_GROUPS) {
    const members: ModelRouteTarget[] = [];
    for (const entry of eligible) {
      if (!supportsRouteOperation(entry.node, entry.model, definition.operation, dialectFor)) continue;
      if (!registry.can(entry.model, definition.operation, entry.node)) continue;
      appendTarget(members, { nodeIndex: entry.nodeIndex, model: entry.model });
    }
    if (!members.length) continue;
    const id = allocateGroupId(definition.preferredId, reserved, usedGroupIds);
    const group: ModelRouteGroup = {
      id,
      name: definition.name,
      operation: definition.operation,
      kind: 'capability',
      members,
    };
    groups.push(group);
    groupsById.set(id, group);
  }

  const catalog: ModelRouteCatalog = {
    groups,
    modelIds,
    getGroup: (id) => groupsById.get(String(id || '').trim()),
    resolveTargets: (requested, resolveOptions) => resolveTargetsFromCatalog(catalog, requested, resolveOptions),
    supportsTarget: (target, operation) => {
      const entry = eligible.find((item) => item.nodeIndex === target.nodeIndex
        && item.modelKey === modelKeyOf(target.model));
      if (!entry) return false;
      return supportsRouteOperation(entry.node, entry.model, operation, dialectFor)
        && registry.shouldAttempt(entry.model, operation, entry.node);
    },
  };
  return catalog;
}

/** Alias with the shorter name useful at call sites that already say routing. */
export const createModelRouteCatalog = buildModelRouteCatalog;

/**
 * Resolve a raw model ID, auto/model, a capability group ID, or the special
 * auto selector. Actual declared model IDs are checked before group IDs so a
 * provider model named group/image or auto/foo keeps its normal meaning.
 */
export function resolveModelRouteTargets(
  catalog: ModelRouteCatalog,
  requested: string | undefined,
  options: ResolveModelRouteTargetsOptions = {},
): ModelRouteTarget[] {
  return resolveTargetsFromCatalog(catalog, requested, options);
}

function resolveTargetsFromCatalog(
  catalog: ModelRouteCatalog,
  requested: string | undefined,
  options: ResolveModelRouteTargetsOptions = {},
): ModelRouteTarget[] {
  const value = String(requested || '').trim();
  const modelKey = modelKeyOf(value);
  const groups = catalog.groups;
  const declaredModelGroup = groups.find((group) => group.kind === 'same-model'
    && group.members.some((member) => modelKeyOf(member.model) === modelKey));

  let group: ModelRouteGroup | undefined;
  if (value && declaredModelGroup) {
    // Model IDs take precedence over a group ID with the same spelling.
    group = declaredModelGroup;
  } else if (value) {
    group = groups.find((candidate) => normalizeId(candidate.id) === modelKey);
    if (!group && modelKey === 'auto') group = capabilityGroupForOperation(groups, options.operation);
    if (!group && modelKey.startsWith('auto/')) {
      const tail = modelKeyOf(modelKey.slice('auto/'.length));
      group = groups.find((candidate) => candidate.kind === 'same-model'
        && candidate.members.some((member) => modelKeyOf(member.model) === tail));
    }
  } else if (options.operation) {
    group = capabilityGroupForOperation(groups, options.operation);
  }

  if (!group) return [];
  // Capability aliases are operation-specific. Never let group/video become an
  // image request (or a missing group become a raw provider model) merely
  // because the caller supplied a different operation.
  if (group.kind === 'capability' && options.operation && group.operation !== options.operation) return [];
  let members = group.members.slice();
  if (options.operation && group.kind === 'same-model') {
    // Media operations require positive capability evidence, so reuse the
    // corresponding derived capability group. Text and vision operations do
    // not have a capability group: keep same-model members and filter them by
    // their own dialect/learned node capability instead of returning no route.
    const isMediaOperation = options.operation === 'image.generate'
      || options.operation === 'image.edit'
      || options.operation === 'video.generate';
    const matchingCapability = groups.find((candidate) => candidate.kind === 'capability'
      && candidate.operation === options.operation);
    if (isMediaOperation) {
      if (!matchingCapability) return [];
      const allowed = new Set(matchingCapability.members.map(targetKey));
      members = members.filter((member) => allowed.has(targetKey(member)));
    } else if (catalog.supportsTarget) {
      members = members.filter((member) => catalog.supportsTarget!(member, options.operation!));
    }
  }
  return orderPreferred(dedupeTargets(members), options);
}

function capabilityGroupForOperation(groups: readonly ModelRouteGroup[], operation: ModelOperation | undefined): ModelRouteGroup | undefined {
  if (!operation) return undefined;
  return groups.find((group) => group.kind === 'capability' && group.operation === operation);
}

function collectEligibleModels(nodes: readonly ModelRouteNode[]): Array<{
  node: ModelRouteNode;
  nodeIndex: number;
  model: string;
  modelKey: string;
}> {
  const entries: Array<{ node: ModelRouteNode; nodeIndex: number; model: string; modelKey: string }> = [];
  nodes.forEach((node, nodeIndex) => {
    if (!isEligibleNode(node)) return;
    const seen = new Set<string>();
    for (const rawModel of Array.isArray(node.models) ? node.models : []) {
      const model = String(rawModel || '').trim();
      const modelKey = modelKeyOf(model);
      if (!modelKey || seen.has(modelKey)) continue;
      seen.add(modelKey);
      entries.push({ node, nodeIndex, model, modelKey });
    }
  });
  return entries;
}

function collectAllDeclaredModelIds(nodes: readonly ModelRouteNode[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const node of nodes) {
    for (const rawModel of Array.isArray(node?.models) ? node.models : []) {
      const model = String(rawModel || '').trim();
      const key = modelKeyOf(model);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      ids.push(key);
    }
  }
  return ids;
}

function uniqueCanonicalModels(entries: readonly { model: string; modelKey: string }[]): string[] {
  const seen = new Set<string>();
  const models: string[] = [];
  for (const entry of entries) {
    if (seen.has(entry.modelKey)) continue;
    seen.add(entry.modelKey);
    models.push(entry.model);
  }
  return models;
}

function isEligibleNode(node: ModelRouteNode | undefined): boolean {
  if (!node || node.enabled === false) return false;
  if (String(node.kind || '').trim().toLowerCase() === 'comfyui') return false;
  return isValidHttpUrl(node.baseUrl);
}

function isValidHttpUrl(value: unknown): boolean {
  try {
    const url = new URL(String(value || '').trim());
    return (url.protocol === 'http:' || url.protocol === 'https:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function supportsRouteOperation(
  node: ModelRouteNode,
  model: string,
  operation: ModelOperation,
  resolver?: ModelRouteDialectResolver,
): boolean {
  const dialect = resolver?.(node, model);
  if (dialect) return dialect.supports(operation);
  return defaultDialectSupports(node.dialect, model, operation);
}

/** Keep the routing module usable without importing dialectFor from client.ts. */
function defaultDialectSupports(dialect: string | undefined, model: string, operation: ModelOperation): boolean {
  const value = String(dialect || '').trim().toLowerCase();
  if (!value) return true;
  const supported: Record<string, readonly ModelOperation[]> = {
    openai: ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit', 'video.generate'],
    fal: ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit', 'video.generate'],
    gemini: ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit'],
    cloudbase: ['image.generate', 'image.edit'],
    custom: ['chat', 'vision', 'interrogate', 'image.generate', 'image.edit'],
    anthropic: ['chat', 'vision', 'interrogate'],
    huggingface: ['chat', 'vision', 'interrogate'],
    responses: ['chat', 'vision', 'interrogate'],
  };
  // Gemini's image builder is a native image-generation adapter. A node that
  // merely lists an OpenAI image model must not be placed in the Gemini image
  // group because that would send the wrong model family to generateContent.
  if (value === 'gemini' && (operation === 'image.generate' || operation === 'image.edit')) {
    return /gemini[-_.\/].*(?:image|imagen)|(?:^|[-_.\/])imagen(?:[-_.\/]|$)|nano[-_]?banana/i.test(model)
      && supported.gemini.includes(operation);
  }
  const operations = supported[value];
  return operations ? operations.includes(operation) : true;
}

function allocateGroupId(preferred: string, reservedModelIds: ReadonlySet<string>, usedGroupIds: Set<string>): string {
  const base = String(preferred || '').trim() || 'auto/route';
  let candidate = base;
  let suffix = 2;
  while (reservedModelIds.has(normalizeId(candidate)) || usedGroupIds.has(normalizeId(candidate))) {
    candidate = base + '#' + suffix;
    suffix += 1;
  }
  usedGroupIds.add(normalizeId(candidate));
  return candidate;
}

function appendTarget(targets: ModelRouteTarget[], target: ModelRouteTarget): void {
  if (!targets.some((item) => item.nodeIndex === target.nodeIndex && modelKeyOf(item.model) === modelKeyOf(target.model))) {
    targets.push(target);
  }
}

function dedupeTargets(targets: readonly ModelRouteTarget[]): ModelRouteTarget[] {
  const out: ModelRouteTarget[] = [];
  for (const target of targets) appendTarget(out, target);
  return out;
}

function targetKey(target: ModelRouteTarget): string {
  return target.nodeIndex + ':' + modelKeyOf(target.model);
}

function orderPreferred(targets: ModelRouteTarget[], options: ResolveModelRouteTargetsOptions): ModelRouteTarget[] {
  const preferred = options.preferred || {};
  const preferredNodeIndex = options.preferredNodeIndex ?? preferred.nodeIndex;
  const preferredModel = modelKeyOf(options.preferredModel ?? preferred.model);
  if (preferredNodeIndex === undefined && !preferredModel) return targets;
  const rank = (target: ModelRouteTarget): number => {
    const nodeMatch = preferredNodeIndex !== undefined && target.nodeIndex === preferredNodeIndex;
    const modelMatch = Boolean(preferredModel) && modelKeyOf(target.model) === preferredModel;
    if (nodeMatch && modelMatch) return 0;
    if (nodeMatch) return 1;
    if (modelMatch) return 2;
    return 3;
  };
  return targets
    .map((target, index) => ({ target, index, rank: rank(target) }))
    .sort((left, right) => left.rank - right.rank || left.index - right.index)
    .map((entry) => entry.target);
}

function normalizeId(value: unknown): string {
  return String(value || '').trim().toLowerCase();
}

function modelKeyOf(value: unknown): string {
  return canonicalModelId(String(value || ''));
}
