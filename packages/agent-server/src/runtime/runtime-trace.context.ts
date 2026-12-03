import { AsyncLocalStorage } from 'node:async_hooks';

export interface RuntimeTraceStore {
  turnId: string;
  platformId: string;
  seq: number;
}

export const runtimeTraceAls = new AsyncLocalStorage<RuntimeTraceStore>();

export function getRuntimeTraceStore(): RuntimeTraceStore | undefined {
  return runtimeTraceAls.getStore();
}
