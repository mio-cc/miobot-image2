/** /model-routes 只传目录元数据；能力和成员均由服务端按实际协议判定。 */
export interface RouteGroup {
    id: string;
    name: string;
    kind: 'same-model' | 'capability';
    operation?: string;
    operations: string[];
    members: { nodeIndex: number; model: string; operations?: string[] }[];
}

const titles: Record<string, string> = {
    'image.generate': '生图组',
    'image.edit': '改图组',
    'video.generate': '视频组',
};

export function routeTitle(group: RouteGroup) {
    return group.kind === 'capability' ? (titles[group.operation || ''] || group.name) + ' · ' + group.id : group.id;
}

export function forPurpose(groups: RouteGroup[], operation: string) {
    return groups.filter(g => g.operations.includes(operation)).map(g => ({
        ...g,
        members: g.members.filter(m => !m.operations || m.operations.includes(operation)),
    })).filter(g => g.members.length).sort((a, b) => {
        // 能力组和可切换的同名组在前，单节点组仍可选，日后新增节点会自动加入。
        const rank = (g: RouteGroup) => g.kind === 'capability' ? 0 : g.members.length > 1 ? 1 : 2;
        return rank(a) - rank(b);
    });
}

export function routeNodes(group: RouteGroup) {
    return [...new Set(group.members.map(m => m.nodeIndex))];
}
