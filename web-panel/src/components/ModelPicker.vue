<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { routeNodes, routeTitle, type RouteGroup } from '../shared/model-routes';
import { useConfigStore } from '../stores/config';
import { useCapabilityStore } from '../stores/capabilities';
import AppSelect, { type AppSelectOption } from './AppSelect.vue';

/**
 * 「节点 + 模型」或「自动路由组 + 组名」。
 *
 * 这段组合在配置里出现十几次，而且下拉列表对生图和对话返回同一份模型——
 * 用户完全可以把 gpt-image-2 填进「日常对话」，然后收获一个看不懂的 400。
 * 这里支持按能力过滤，并把识别到的能力以徽标展示出来。
 *
 * 内部实现（P1 UI 组件化）：节点/模型两个下拉统一换成 AppSelect——
 * 触发器与 .input-field 同形态，面板 portal 挂 body，内置 §3.3 模糊搜索
 * （子序列 / 词首 / 拼音首字母），移动端自动切底部抽屉。
 * 用途分配用 bind 一次写入两个字段，其他页面保留原有双向绑定。
 */

const props = defineProps<{
    nodeIndex: number;
    model: string;
    /** 只列出具备该能力的模型（ModelOperation，如 chat / image.generate）；不传则不过滤。 */
    capability?: string;
    /** 追加到下拉里的特殊值，例如 none 表示关闭该能力。 */
    extraModels?: string[];
    disabled?: boolean;
    placeholder?: string;
}>();

const emit = defineEmits<{
    bind: [nodeIndex: number, model: string];
    'update:nodeIndex': [value: number];
    'update:model': [value: string];
}>();

const configStore = useConfigStore();
const capabilityStore = useCapabilityStore();

onMounted(() => { if (props.capability) void configStore.refreshModelRoutes(); });

// 左侧只切换候选列表，不把临时选项写进配置。选定右侧组名后才保存。
const ROUTES = 'routes';
const pending = ref<number | typeof ROUTES>();
const groups = computed(() => configStore.routesByPurpose.get(props.capability || '') || []);
const selectedGroup = computed(() => groups.value.find(g => g.id.toLowerCase() === props.model.toLowerCase()));
const isRoute = computed(() => {
    if (!props.capability || !/^(auto|group)\//i.test(props.model)) return false;
    // 真实模型可能也叫 group/image。与运行时一致，已声明的模型优先。
    return !!selectedGroup.value || !configStore.config.llm.apiKeys.some((node: any) =>
        node.models?.some((id: string) => id.toLowerCase() === props.model.toLowerCase()));
});
const source = computed(() => pending.value ?? (isRoute.value ? ROUTES : props.nodeIndex));
const routing = computed(() => source.value === ROUTES);
const selectedNodes = computed(() => selectedGroup.value ? routeNodes(selectedGroup.value) : []);
const preferredNode = computed(() => selectedNodes.value.includes(props.nodeIndex) ? props.nodeIndex : selectedNodes.value[0]);
function nodeName(index: number) {
    return configStore.config.llm.apiKeys[index]?.name || '节点 ' + (index + 1);
}
const preferredOptions = computed(() => selectedNodes.value.map(idx => ({ value: idx, label: nodeName(idx) })));

function bind(index: number, model: string) {
    pending.value = undefined;
    emit('bind', index, model);
    if (props.nodeIndex !== index) emit('update:nodeIndex', index);
    if (props.model !== model) emit('update:model', model);
}
function chooseSource(value: string | number) {
    pending.value = undefined;
    if (value === ROUTES) {
        if (!isRoute.value) pending.value = ROUTES;
    } else if (isRoute.value) {
        pending.value = Number(value);
    } else {
        bind(Number(value), props.model);
    }
}
function chooseModel(value: string | number) {
    const group = groups.value.find(g => g.id === value);
    if (group) {
        const nodes = routeNodes(group);
        bind(nodes.includes(props.nodeIndex) ? props.nodeIndex : nodes[0], group.id);
    } else if (typeof source.value === 'number') {
        bind(source.value, String(value));
    }
}
watch(() => [props.model, props.nodeIndex], () => { pending.value = undefined; });

/** 节点下拉：启用中的节点；当前指向的节点若被停用也保留（否则触发器会显示成空）。 */
const nodeOptions = computed<AppSelectOption[]>(() => {
    const list: AppSelectOption[] = configStore.nodeOptions.map(({ node, idx }: any) => ({
        value: idx,
        label: node.name || `节点 ${idx + 1}`,
        alias: String(node.baseUrl || ''),
    }));
    if (!list.some(o => String(o.value) === String(props.nodeIndex))) {
        const node = configStore.config?.llm?.apiKeys?.[Number(props.nodeIndex) || 0];
        const idx = Number(props.nodeIndex) || 0;
        list.unshift({ value: idx, label: node?.name || `节点 ${idx + 1}` });
    }
    if (props.capability) list.unshift({ value: ROUTES, label: '自动路由组', alias: 'auto group', hint: groups.value.length + ' 组' });
    return list;
});

const models = computed(() => {
    const all = configStore.modelsForNode(source.value, isRoute.value ? '' : props.model, props.extraModels || []);
    if (!props.capability) return all;
    // 过滤是"尽力而为"：识别不出能力的模型一律保留，
    // 否则中转上那些名字看不出门道的模型会被误伤到一个都选不了。
    return all.filter(id => {
        if (props.extraModels?.includes(id) || id === props.model) return true;
        const caps = capabilityStore.capabilitiesOf(id);
        return !caps.length || caps.includes(props.capability as string);
    });
});

function routeOption(g: RouteGroup): AppSelectOption {
    const nodes = routeNodes(g);
    return {
        value: g.id, label: routeTitle(g), alias: [g.name, ...nodes.map(nodeName)].join(' '),
        group: g.kind === 'capability' ? '按能力路由' : '同名模型路由',
        badges: [nodes.length + ' 个节点'],
    };
}
const modelOptions = computed<AppSelectOption[]>(() => {
    if (routing.value) return groups.value.map(routeOption);
    // 在普通模型列表也提供本用途的能力组和当前模型的同名组快捷入口。
    const shortcuts = groups.value.filter(g => g.kind === 'capability' || g.members.some(m =>
        m.nodeIndex === source.value && m.model === props.model));
    return [
        ...shortcuts.map(g => ({ ...routeOption(g), group: '自动路由组' })),
        ...models.value.map(m => ({ value: m, label: m, group: shortcuts.length ? '节点模型' : undefined })),
    ];
});
const detected = computed(() => isRoute.value ? selectedGroup.value?.operations || [] : capabilityStore.capabilitiesOf(props.model));

// 体检表里没有的模型（用户刚敲进去的）单独问一次后端，徽标才不会一直空着。
// 必须防抖：手输模型名时每敲一个字符都会触发 watch，
// 「gpt-4o-mini」十一个字符就是十一次 POST /api/capabilities/resolve，
// 而中间那十次查的都是不存在的模型前缀。
let resolveTimer: number | undefined;
watch(() => props.model, value => {
    if (resolveTimer) window.clearTimeout(resolveTimer);
    const key = String(value || '').trim();
    if (!key || key === 'none' || isRoute.value || capabilityStore.capabilitiesOf(key).length) return;
    const nodeIndex = Number(props.nodeIndex) || 0;
    resolveTimer = window.setTimeout(() => {
        resolveTimer = undefined;
        capabilityStore.resolve(nodeIndex, key);
    }, 400);
}, { immediate: true });

onBeforeUnmount(() => { if (resolveTimer) window.clearTimeout(resolveTimer); });
</script>

<template>
  <div class="min-w-0 max-w-full grid grid-cols-1 sm:grid-cols-[minmax(0,150px)_minmax(0,1fr)] gap-2">
    <AppSelect
      :model-value="source"
      :options="nodeOptions"
      :disabled="disabled"
      @update:model-value="chooseSource" />
    <div class="min-w-0">
      <!-- allowCustom：保留旧 input+datalist 的自由输入能力（ComfyUI profile id、中转自定义模型名） -->
      <AppSelect
        :model-value="pending != null ? '' : selectedGroup?.id || model"
        :options="modelOptions"
        :disabled="disabled"
        searchable
        :allow-custom="!routing"
        mono
        :placeholder="routing ? '选择路由组' : placeholder || '选择或输入模型'"
        @update:model-value="chooseModel" />
      <div v-if="pending != null" class="flex gap-2 mt-1.5 text-xs text-[color:var(--ink-3)]">
        <span class="truncate">选择后生效 · 当前：{{ model || '未设置' }}</span>
        <button type="button" class="text-[color:var(--accent)] shrink-0" @click="pending = undefined">取消</button>
      </div>
      <div v-if="pending == null && detected.length" class="flex flex-wrap gap-1 mt-1.5">
        <span v-for="cap in detected" :key="cap" class="tag">
          {{ capabilityStore.labels[cap] || cap }}
        </span>
      </div>
    </div>
    <div v-if="routing" class="col-span-full min-w-0 text-xs text-[color:var(--ink-3)]">
      <span v-if="configStore.modelRoutesLoading">正在读取路由组…</span>
      <button v-else-if="configStore.modelRoutesError" type="button" class="status-crit" @click="configStore.refreshModelRoutes(true)">路由组加载失败 · 重试</button>
      <span v-else-if="!groups.length">暂无匹配的路由组，请在节点池拉取模型并保存，或指定模型能力。</span>
      <span v-else-if="!selectedGroup && pending == null" class="status-crit">此组已不可用或不支持当前用途，请重新选择。</span>
      <div v-else-if="selectedGroup" class="flex items-center flex-wrap gap-2">
        <span>{{ selectedNodes.length }} 个节点 · {{ selectedGroup.members.length }} 个成员</span>
        <span>优先节点</span>
        <AppSelect v-if="selectedNodes.length > 1" class="min-w-0 max-w-full flex-1" :model-value="preferredNode" :options="preferredOptions"
          :disabled="disabled" @update:model-value="v => bind(Number(v), model)" />
        <span v-else class="truncate">{{ nodeName(preferredNode) }}</span>
      </div>
    </div>
  </div>
</template>
