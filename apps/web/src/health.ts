export interface Health {
  build: string;
}

/** What the interface server says of itself; null when it gives no proper answer. */
export async function readHealth(): Promise<Health | null> {
  try {
    const response = await fetch('/api/healthz');
    if (!response.ok) return null;
    const { status, build } = (await response.json()) as { status?: unknown; build?: unknown };
    return status === 'ok' && typeof build === 'string' ? { build } : null;
  } catch {
    return null;
  }
}
