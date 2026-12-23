<script setup lang="ts">
import { computed, ref } from 'vue';
import AppSelect from './AppSelect.vue';
import { useConfigStore } from '../stores/config';
import { useCapabilityStore } from '../stores/capabilities';
import { routeNodes, routeTitle } from '../shared/model-routes';
import { getRoleFallback, getRoleModel, ROLES } from '../shared/roles';

defineEmits<{ nodes: []; roles: [] }>();
const store = useConfigStore();
const capabilities = useCapabilityStore();
const selection = ref('');
function nodeName(index: number) {
    return store.config.llm.apiKeys[index]?.name || '节点 ' + (index + 1);
}
const options = computed(() => store.modelRouteGroups.map(g => {
    const nodes = routeNodes(g);
    return {
        value: g.id, label: routeTitle(g), alias: nodes.map(nodeName).join(' '),
        group: g.kind === 'capability' ? '按能力路由' : nodes.length > 1 ? '跨节点同名模型' : '单节点模型',
        hint: nodes.length + ' 个节点', rank: g.kind === 'capability' ? 0 : nodes.length > 1 ? 1 : 2,
    };
}).sort((a, b) => a.rank - b.rank));
const selected = computed(() => store.modelRouteGroups.find(g => g.id === selection.value)
    || store.modelRouteGroups.find(g => g.id === options.value[0]?.value));
const usages = computed(() => {
    const id = selected.value?.id.toLowerCase();
    const labels: string[] = [];
    for (const role of ROLES) {
        if (getRoleModel(store.config, role).toLowerCase() === id) labels.push(role.title);
        if (getRoleFallback(store.config, role).model.toLowerCase() === id) labels.push(role.title + '（备用）');
    }
    return labels;
});
</script>

<template>
  <section class="rounded-xl border border-[color:var(--hairline-2)] bg-[color:var(--surface)] p-4 space-y-4">
    <div class="flex items-center gap-2 flex-wrap">
      <strong class="text-sm mr-auto">自动路由组</strong>
      <button class="btn-outline text-xs" type="button" :disabled="store.modelRoutesLoading" @click="store.refreshModelRoutes(true)">刷新目录</button>
      <button class="btn-outline text-xs" type="button" @click="$emit('nodes')">管理节点</button>
      <button class="btn-primary text-xs" type="button" @click="$emit('roles')">分配用途</button>
    </div>
    <p class="text-xs text-[color:var(--ink-3)] leading-relaxed">
      同名模型自动合组，生图、改图和视频还会按能力跨模型合组。节点池保存后更新成员。在「用途分配」中为各用途选择组和优先节点。
    </p>
    <p v-if="store.modelRoutesError" class="text-xs status-crit">{{ store.modelRoutesError }}</p>
    <p v-else-if="store.modelRoutesLoading" class="text-xs" role="status">正在读取路由组…</p>
    <template v-else-if="selected">
      <AppSelect :model-value="selected.id" :options="options" searchable placeholder="搜索组名、模型或节点" @update:model-value="value => selection = String(value)" />
      <div class="flex flex-wrap items-center gap-2 text-xs">
        <strong>{{ routeNodes(selected).length }} 个节点 · {{ selected.members.length }} 个成员</strong>
        <span v-for="op in selected.operations" :key="op" class="tag">{{ capabilities.labels[op] || op }}</span>
        <span class="text-[color:var(--ink-3)]">{{ usages.length ? '当前用于：' + usages.join('、') : '尚未分配用途' }}</span>
      </div>
      <div class="divide-y divide-[color:var(--hairline)]">
        <div v-for="member in selected.members" :key="member.nodeIndex + ':' + member.model"
          class="grid grid-cols-1 sm:grid-cols-[minmax(0,1fr)_minmax(0,2fr)] gap-2 py-2.5 text-xs break-all">
          <span>{{ nodeName(member.nodeIndex) }}</span>
          <span class="font-mono">{{ member.model }}</span>
        </div>
      </div>
    </template>
    <p v-else class="text-xs">暂无路由组。请在节点池启用节点、获取模型后保存。</p>
  </section>
</template>
