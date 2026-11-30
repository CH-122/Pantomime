/** 顶层：系统列表；进入某系统后才有子模块 */
export type SystemSection =
  | 'overview'
  | 'requirements'
  | 'code'
  | 'relations'
  | 'graph'
  | 'manifest';

export type ConsoleView =
  | { kind: 'systems' }
  | { kind: 'system'; systemId: string; section: SystemSection };

export interface SystemSectionNav {
  id: SystemSection;
  label: string;
  soon?: boolean;
}

export const SYSTEM_SECTION_NAV: SystemSectionNav[] = [
  { id: 'overview', label: '概览' },
  { id: 'requirements', label: '需求文档', soon: true },
  { id: 'code', label: '代码', soon: true },
  { id: 'relations', label: '关系', soon: true },
  { id: 'graph', label: '图谱', soon: true },
  { id: 'manifest', label: '能力剧本' },
];
