<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import client, { errorMessage } from '../api/client';
import SectionCard from '../components/SectionCard.vue';
import FormField from '../components/FormField.vue';
import ToggleField from '../components/ToggleField.vue';
import AppSelect from '../components/AppSelect.vue';
import { useConfigStore } from '../stores/config';

const route = useRoute();
const toolId = computed(() => String(route.params.id || ''));
const configStore = useConfigStore();

interface CapabilityItem {
    id: string;
    name: string;
    description: string;
    category?: string;
    effect?: string;
    riskLevel?: string;
    enabled?: boolean;
    approvalRequired?: boolean;
    aliases?: string[];
    inputSchema?: Record<string, unknown>;
    outputKinds?: string[];
    sideEffects?: string[];
    mode?: string;
    health?: { ok?: boolean; reason?: string };
}

const capability = ref<CapabilityItem | null>(null);
const exposure = computed<Record<string, string>>(() => configStore.config?.toolRegistry?.exposure || {});

/* P1 最后一批·下拉收尾：暴露级别选项（与原 <option> 一一对应，文案零变更）。
   非 v-model 受控形态：@change 单一 handler → saveExposure 只发一次保存请求；
   保存失败时 exposure ref 不变，触发器显示随 modelValue 自动回滚。 */
const exposureOptions = [
    { value: '', label: '跟随推导（默认）' },
    { value: 'core', label: 'core（核心）' },
    { value: 'domain', label: 'domain（领域）' },
    { value: 'searchable', label: 'searchable（可检索）' },
    { value: 'hidden', label: 'hidden（隐藏）' },
];
const loading = ref(false);
const error = ref('');
const saved = ref(false);
const saving = ref(false);
let loadSeq = 0;

function isCurrentLoad(seq: number, id: string): boolean {
    return seq === loadSeq && id === toolId.value;
}

function ownExposure(id: string): string {
    const map = exposure.value;
    if (!Object.prototype.hasOwnProperty.call(map, id)) return '';
    const value = map[id];
    return typeof value === 'string' ? value : '';
}

function withExposure(map: Record<string, string>, id: string, value: string | undefined): Record<string, string> {
    const next = { ...map };
    if (value) return { ...next, [id]: value };
    delete next[id];
    return next;
}

async function loadTool(seq: number, id: string) {
    loading.value = true;
    try {
        const res = await client.get('/orchestration/capabilities');
        const list: CapabilityItem[] = res.data.capabilities || [];
        if (!isCurrentLoad(seq, id)) return;
        capability.value = list.find((item) => item.id === id) || null;
        if (!capability.value) error.value = '未找到工具 ' + id;
    } catch (e: any) {
        if (isCurrentLoad(seq, id)) error.value = errorMessage(e, '读取工具详情失败');
    } finally {
        if (isCurrentLoad(seq, id)) loading.value = false;
    }
}

async function loadExposure(seq: number, id: string) {
    try {
        if (!configStore.loaded) await configStore.fetchConfig();
    } catch (e: any) {
        if (isCurrentLoad(seq, id)) error.value = errorMessage(e, '读取暴露级别失败');
    }
}

async function saveExposure(value: string | undefined) {
    if (saving.value) return;
    const id = toolId.value;
    const seq = loadSeq;
    saved.value = false;
    error.value = '';
    if (!configStore.config) {
        error.value = '配置尚未加载，请稍后重试';
        return;
    }
    const config = configStore.config;
    config.toolRegistry ||= {};
    config.toolRegistry.exposure ||= {};
    const exposures = config.toolRegistry.exposure as Record<string, string>;
    const hadPrevious = Object.prototype.hasOwnProperty.call(exposures, id);
    const previous = hadPrevious ? exposures[id] : undefined;
    config.toolRegistry.exposure = withExposure(exposures, id, value);
    saving.value = true;
    try {
        const result = await configStore.save();
        if (!result.ok) {
            const current = config.toolRegistry.exposure as Record<string, string>;
            config.toolRegistry.exposure = hadPrevious
                ? withExposure(current, id, previous)
                : withExposure(current, id, undefined);
            if (isCurrentLoad(seq, id)) error.value = configStore.saveStatus || '保存暴露级别失败';
            return;
        }
        if (isCurrentLoad(seq, id)) saved.value = true;
    } catch (e: any) {
        const current = config.toolRegistry.exposure as Record<string, string>;
        config.toolRegistry.exposure = hadPrevious
            ? withExposure(current, id, previous)
            : withExposure(current, id, undefined);
        if (isCurrentLoad(seq, id)) error.value = errorMessage(e, '保存暴露级别失败');
    } finally {
        saving.value = false;
    }
}

const schemaText = computed(() => {
    const schema = capability.value?.inputSchema;
    return schema ? JSON.stringify(schema, null, 2) : '（未声明 schema）';
});

watch(toolId, (id) => {
    const seq = ++loadSeq;
    error.value = '';
    saved.value = false;
    capability.value = null;
    void loadTool(seq, id);
    void loadExposure(seq, id);
}, { immediate: true });
</script>

<template>
  <div>
    <header class="mb-4">
      <h1 class="page-title mb-0.5 font-mono">{{ toolId }}</h1>
      <p class="text-[color:var(--ink-3)] text-xs">工具详情：参数 schema、暴露级别、副作用与健康状态。</p>
    </header>

    <p v-if="error" class="text-xs status-crit mb-3">{{ error }}</p>
    <p v-if="loading" class="text-xs text-[color:var(--ink-3)]">读取中…</p>

    <template v-if="capability">
      <SectionCard title="基本信息" class="mb-4">
        <div class="grid grid-cols-1 md:grid-cols-3 xl:grid-cols-4 gap-4">
          <FormField label="名称"><span class="text-xs">{{ capability.name }}</span></FormField>
          <FormField label="效果类型"><span class="tag">{{ capability.effect || '—' }}</span></FormField>
          <FormField label="风险级别"><span class="tag">{{ capability.riskLevel || 'low' }}</span></FormField>
          <FormField label="执行模式"><span class="tag">{{ capability.mode || 'sync' }}</span></FormField>
          <FormField label="需要审批" class="self-end"><ToggleField :model-value="Boolean(capability.approvalRequired)" label="该工具执行前需管理员审批" disabled /></FormField>
          <div class="md:col-span-3 xl:col-span-4 text-xs text-[color:var(--ink-3)]">{{ capability.description }}</div>
          <div v-if="capability.aliases?.length" class="md:col-span-3 xl:col-span-4 flex flex-wrap gap-2">
            <span v-for="alias in capability.aliases" :key="alias" class="tag font-mono">{{ alias }}</span>
          </div>
        </div>
      </SectionCard>

      <SectionCard title="暴露级别（toolRegistry.exposure）" hint="后台覆盖优先于推导；hidden 不进入 Agent loadout" class="mb-4">
        <div class="flex flex-wrap gap-3 items-center">
          <AppSelect
            trigger-class="!w-auto"
            :model-value="ownExposure(toolId)"
            :options="exposureOptions"
            :disabled="saving"
            @change="(value: string | number) => saveExposure(String(value) || undefined)"
          />
          <span v-if="saved" class="tag status-good">已保存</span>
        </div>
      </SectionCard>

      <SectionCard title="参数 Schema" class="mb-4">
        <pre class="font-mono text-[11px] leading-relaxed overflow-auto max-h-72 p-3 rounded bg-[color:var(--surface-2)]">{{ schemaText }}</pre>
      </SectionCard>

      <SectionCard title="输出与副作用" class="mb-4">
        <div class="flex flex-wrap gap-2">
          <span v-for="kind in capability.outputKinds || []" :key="kind" class="tag">{{ kind }}</span>
          <span v-if="!capability.outputKinds?.length" class="text-xs text-[color:var(--ink-3)]">（未声明输出类型）</span>
        </div>
        <div class="flex flex-wrap gap-2 mt-3">
          <span v-for="effect in capability.sideEffects || []" :key="effect" class="tag status-warn">{{ effect }}</span>
          <span v-if="!capability.sideEffects?.length" class="text-xs text-[color:var(--ink-3)]">无副作用（只读）</span>
        </div>
      </SectionCard>

      <SectionCard title="健康状态" class="mb-4">
        <div class="flex items-center gap-2">
          <span :class="['tag', capability.health?.ok ? 'status-good' : 'status-crit']">
            {{ capability.health?.ok ? '健康' : '异常' }}
          </span>
          <span class="text-xs text-[color:var(--ink-2)]">{{ capability.health?.reason || '（未体检）' }}</span>
        </div>
      </SectionCard>
    </template>
  </div>
</template>
