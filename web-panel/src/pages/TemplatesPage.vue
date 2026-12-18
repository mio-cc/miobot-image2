<script setup lang="ts">
import { computed, ref } from 'vue';
import client, { errorMessage } from '../api/client';
import { useConfigStore } from '../stores/config';
import SectionCard from '../components/SectionCard.vue';
import AppIcon from '../components/AppIcon.vue';

const configStore = useConfigStore();
const config = computed(() => configStore.config);

const convertSource = ref('');
const convertLoading = ref(false);
const convertStatus = ref('');
const titleLoading = ref<Record<string, boolean>>({});
const collapsed = ref<Record<string, boolean>>({});
const search = ref('');

const templates = computed(() => config.value?.bot?.promptTemplates || []);
const filteredTemplates = computed(() => {
    const keyword = search.value.trim().toLowerCase();
    const all = templates.value.map((tpl: any, idx: number) => ({ tpl, idx }));
    if (!keyword) return all;
    return all.filter(({ tpl }: any) =>
        String(tpl.title || '').toLowerCase().includes(keyword)
        || String(tpl.prompt || '').toLowerCase().includes(keyword));
});

function templateKey(tpl: any, idx: number): string {
    return String(tpl?.id || `mb_${idx + 1}`);
}

function recordFlag(record: Record<string, boolean>, key: string): boolean {
    return Object.prototype.hasOwnProperty.call(record, key) && record[key] === true;
}

function isTitleLoading(key: string): boolean {
    return recordFlag(titleLoading.value, key);
}

function isCollapsed(key: string): boolean {
    return recordFlag(collapsed.value, key);
}

function toggleCollapsed(key: string) {
    collapsed.value = { ...collapsed.value, [key]: !isCollapsed(key) };
}

function addTemplate() {
    templates.value.push({
        id: `mb_${templates.value.length + 1}`,
        title: `模板 ${templates.value.length + 1}`,
        prompt: '{{prompt}}',
    });
}

function removeTemplate(idx: number) {
    if (!window.confirm('删除这个模板？删除后其它模板的编号会顺移，历史消息里的 mb_n! 可能指向别的模板。')) return;
    templates.value.splice(idx, 1);
    normalizeIds();
}

/** 编号是用户在 QQ 里唯一的引用方式（mb_3!），必须始终连续。 */
function normalizeIds() {
    templates.value.forEach((item: any, idx: number) => {
        item.id = `mb_${idx + 1}`;
        if (!item.title) item.title = `模板 ${idx + 1}`;
    });
}

async function convertToTemplate() {
    const rawPrompt = convertSource.value.trim();
    if (!rawPrompt) { convertStatus.value = '请先粘贴要转化的提示词'; return; }
    convertLoading.value = true;
    convertStatus.value = '正在转化模板...';
    try {
        const res = await client.post('/templates/convert', { rawPrompt });
        // 只把新模板并进本地列表，**不要**用服务端配置整体覆盖：
        // 那样会把用户在别的页面还没保存的改动无声吃掉，
        // 顶栏的「未保存」还会变成绿色的「已保存」，用户完全收不到提示。
        if (res.data.template) {
            templates.value.push(res.data.template);
            normalizeIds();
        }
        convertSource.value = '';
        convertStatus.value = `已新增模板 ${res.data.template?.id || ''} ${res.data.template?.title || ''}`.trim();
    } catch (error: any) {
        convertStatus.value = `转化失败：${errorMessage(error)}`;
    } finally {
        convertLoading.value = false;
    }
}

async function generateTitle(tpl: any, idx: number) {
    if (!tpl?.prompt?.trim()) { convertStatus.value = '模板内容为空，无法命名'; return; }
    const key = templateKey(tpl, idx);
    if (isTitleLoading(key)) return;
    titleLoading.value = { ...titleLoading.value, [key]: true };
    try {
        const res = await client.post('/templates/title', { templatePrompt: tpl.prompt });
        tpl.title = res.data.title || tpl.title;
    } catch (error: any) {
        convertStatus.value = `命名失败：${errorMessage(error)}`;
    } finally {
        titleLoading.value = { ...titleLoading.value, [key]: false };
    }
}

const statusIsError = computed(() => /失败|为空|请先/.test(convertStatus.value));
</script>

<template>
  <div v-if="config">
    <header class="mb-4">
      <h1 class="page-title mb-0.5">提示词模板</h1>
      <p class="text-[color:var(--ink-3)] text-xs">本地模板与 AI 转模板。模型分工在「能力分工」页配置。</p>
    </header>

    <SectionCard title="本地提示词模板" :hint="`共 ${templates.length} 个。用户在 QQ 里用 mb_1! 这样的编号套用`" class="mb-4">
      <template #actions>
        <input v-model="search" class="input-field !w-44" placeholder="搜索模板..." />
        <button class="btn-outline text-xs flex items-center gap-1" @click="addTemplate">
          <AppIcon name="plus" :size="12" />添加
        </button>
      </template>

      <div v-if="filteredTemplates.length" class="space-y-3 max-h-[620px] overflow-y-auto pr-1">
        <div v-for="{ tpl, idx } in filteredTemplates" :key="tpl.id || idx"
          class="rounded-lg border border-[color:var(--hairline-2)] p-3">
          <div class="flex flex-wrap items-center gap-2 mb-2">
            <span class="tag">{{ tpl.id || `mb_${idx + 1}` }}</span>
            <input v-model="tpl.title" @blur="normalizeIds" class="input-field !w-auto md:!w-64" placeholder="模板标题" />
            <button class="btn-outline text-xs" :disabled="isTitleLoading(templateKey(tpl, idx))" @click="generateTitle(tpl, idx)">
              {{ isTitleLoading(templateKey(tpl, idx)) ? '命名中...' : 'AI 命名' }}
            </button>
            <span class="flex-1"></span>
            <button class="btn-outline text-xs" @click="toggleCollapsed(templateKey(tpl, idx))">
              {{ isCollapsed(templateKey(tpl, idx)) ? '展开' : '折叠' }}
            </button>
            <button class="btn-danger text-xs" @click="removeTemplate(idx)">删除</button>
          </div>
          <textarea v-if="!isCollapsed(templateKey(tpl, idx))" v-model="tpl.prompt" @blur="normalizeIds" rows="5"
            class="input-field font-mono text-xs"
            placeholder="支持 {{prompt}} 占位用户描述；不写占位符时会把用户描述追加到模板后"></textarea>
          <div v-else class="rounded-lg border border-[color:var(--hairline-2)] px-3 py-2 text-xs text-[color:var(--ink-3)] max-h-12 overflow-hidden whitespace-pre-wrap">
            {{ tpl.prompt }}
          </div>
        </div>
      </div>
      <p v-else class="text-[color:var(--ink-3)] text-sm py-6 text-center">
        {{ search ? '没有匹配的模板' : '暂无模板，添加后用户就能用 mb_1! 调用' }}
      </p>
    </SectionCard>

    <SectionCard title="提示词转模板" hint="把现成提示词粘进来，抽象成可复用模板并存入模板库" class="mb-4">
      <template #actions>
        <button class="btn-primary text-xs" :disabled="convertLoading" @click="convertToTemplate">
          {{ convertLoading ? '转化中...' : '转化并存入' }}
        </button>
      </template>
      <textarea v-model="convertSource" rows="5" class="input-field font-mono text-xs mb-3"
        placeholder="粘贴一段完整提示词，一次性的主体、场景会被抽象成含 {{prompt}} 的模板"></textarea>
      <p v-if="convertStatus" class="text-xs mt-3" :class="statusIsError ? 'status-crit' : 'status-good'">
        {{ convertStatus }}
      </p>
    </SectionCard>
  </div>
</template>
