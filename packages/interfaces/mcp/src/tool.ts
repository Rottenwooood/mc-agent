// MCP tool surface primitives (spec §9.1–9.2). The resident owns ToolContext; this
// package stays dependency-free so the wire bridge and the v2 runtime can share it.

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  inputSchema: Record<string, unknown>;
  handler(args: Record<string, unknown>): Promise<unknown>;
}

/** In-memory registry supporting runtime add/remove and tools/list_changed. */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDef>();

  register(def: ToolDef): void {
    this.tools.set(def.name, def);
  }

  unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  get(name: string): ToolDef | undefined {
    return this.tools.get(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  list(): ToolDef[] {
    return [...this.tools.values()];
  }
}

/** Internal names use dots; MCP names use the single reversible dot ↔ double underscore map. */
export function toMcpName(name: string): string {
  return name.replaceAll('.', '__');
}

export function fromMcpName(name: string): string {
  return name.replaceAll('__', '.');
}
