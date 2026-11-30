/** 对接系统台账（前端 mock；后续接服务端） */
export interface ConnectedSystem {
  id: string;
  name: string;
  baseUrl?: string;
  description: string;
}

export const MOCK_SYSTEMS: ConnectedSystem[] = [
  {
    id: 'pantomime',
    name: 'Pantomime Demo',
    baseUrl: 'http://127.0.0.1:8790',
    description: '本地 SDK 演示与冒烟用宿主，platformId 与已发布 Manifest 对齐。',
  },
  {
    id: 'athena-web',
    name: 'Athena Web',
    description: '业务宿主示例占位；切换后能力剧本将按此 platformId 读写。',
  },
];
