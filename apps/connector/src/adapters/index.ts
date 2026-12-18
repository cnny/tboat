import type { AgentKind, InstalledAgentInfo } from '@tboat/protocol';
import { AgyAdapter, type AgyAdapterOptions } from './agy-adapter.js';
import { CodexAdapter, type CodexAdapterOptions } from './codex-adapter.js';
import type { AgentAdapter } from './types.js';

export * from './env.js';
export * from './isolation.js';
export * from './types.js';
export * from './codex-adapter.js';
export * from './agy-adapter.js';
export * from './agy-mcp-tool.js';

export interface AdapterRegistry {
  codex: AgentAdapter;
  antigravity: AgentAdapter;
  get(kind: AgentKind): AgentAdapter;
  detectAll(): Promise<InstalledAgentInfo[]>;
  pickAvailable(preferred?: AgentKind): Promise<AgentAdapter | null>;
}

export function createAdapterRegistry(options?: {
  codex?: CodexAdapterOptions;
  antigravity?: AgyAdapterOptions;
}): AdapterRegistry {
  const codex = new CodexAdapter(options?.codex);
  const antigravity = new AgyAdapter(options?.antigravity);

  return {
    codex,
    antigravity,
    get(kind: AgentKind): AgentAdapter {
      if (kind === 'codex') return codex;
      if (kind === 'antigravity') return antigravity;
      throw new Error(`Agent ${kind} requires the TBoat desktop app`);
    },
    async detectAll(): Promise<InstalledAgentInfo[]> {
      return Promise.all([codex.detectInstalled(), antigravity.detectInstalled()]);
    },
    async pickAvailable(preferred?: AgentKind): Promise<AgentAdapter | null> {
      const order: AgentKind[] =
        preferred === 'antigravity'
          ? ['antigravity', 'codex']
          : ['codex', 'antigravity'];
      for (const kind of order) {
        const adapter = kind === 'codex' ? codex : antigravity;
        const info = await adapter.detectInstalled();
        if (info.available) {
          return adapter;
        }
      }
      return null;
    },
  };
}

export async function detectInstalledAgents(options?: {
  codex?: CodexAdapterOptions;
  antigravity?: AgyAdapterOptions;
}): Promise<InstalledAgentInfo[]> {
  return createAdapterRegistry(options).detectAll();
}
