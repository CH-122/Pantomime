/** 顶层：系统列表；进入某系统后才有子模块 */
export type SystemSection =
  | 'overview'
  | 'requirements'
  | 'code'
  | 'graph'
  | 'manifest'
  | 'advanced'
  | 'traces';

export interface SystemSectionNav {
  id: SystemSection;
  label: string;
  description: string;
  soon?: boolean;
}

export interface SystemNavGroup {
  id: string;
  label: string;
  items: SystemSectionNav[];
}

/** 侧栏分组：知识生产 → 治理剧本 → 预留 */
export const SYSTEM_NAV_GROUPS: SystemNavGroup[] = [
  {
    id: 'home',
    label: '总览',
    items: [
      {
        id: 'overview',
        label: '概览',
        description: '本系统知识资产与入口一览',
      },
    ],
  },
  {
    id: 'knowledge',
    label: '知识库',
    items: [
      {
        id: 'requirements',
        label: '文档',
        description: '上传文档、审阅功能并发布知识包',
      },
      {
        id: 'graph',
        label: '图谱',
        description: '可视化功能拓扑与焦点相关边',
      },
    ],
  },
  {
    id: 'governance',
    label: '治理',
    items: [
      {
        id: 'manifest',
        label: '能力剧本',
        description: '可选加速剧本（非通用主路径）',
      },
    ],
  },
  {
    id: 'ops',
    label: '运维',
    items: [
      {
        id: 'traces',
        label: '运行日志',
        description: 'Chat 轨迹：问题、决策依据、模型调用与快照',
      },
      {
        id: 'advanced',
        label: '高级',
        description: '合并节点、清理失效来源、整理近重复',
      },
    ],
  },
  {
    id: 'later',
    label: '后续',
    items: [
      {
        id: 'code',
        label: '代码',
        description: '代码索引（即将推出）',
        soon: true,
      },
    ],
  },
];

export const SYSTEM_SECTION_NAV: SystemSectionNav[] =
  SYSTEM_NAV_GROUPS.flatMap((g) => g.items);

export const SYSTEM_SECTIONS = new Set(
  SYSTEM_SECTION_NAV.map((s) => s.id),
);

export function isSystemSection(value: string): value is SystemSection {
  return SYSTEM_SECTIONS.has(value as SystemSection);
}

export function systemsPath(): string {
  return '/';
}

export function systemPath(systemId: string, section: SystemSection = 'overview') {
  return `/systems/${encodeURIComponent(systemId)}/${section}`;
}

export function documentPreviewPath(systemId: string, documentId: string) {
  return `/systems/${encodeURIComponent(systemId)}/requirements/documents/${encodeURIComponent(documentId)}`;
}

export function sectionLabel(section: SystemSection): string {
  return SYSTEM_SECTION_NAV.find((s) => s.id === section)?.label ?? section;
}
