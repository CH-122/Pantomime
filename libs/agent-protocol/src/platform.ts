/** 对接宿主平台台账（Console 管理） */
export interface ConnectedPlatform {
  /** 即 platformId，创建后不可改 */
  id: string;
  name: string;
  baseUrl?: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
}

export interface CreatePlatformInput {
  id: string;
  name: string;
  baseUrl?: string;
  description?: string;
}

export interface UpdatePlatformInput {
  name?: string;
  baseUrl?: string | null;
  description?: string | null;
}
