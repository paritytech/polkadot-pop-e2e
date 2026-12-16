// What the phone's WebView gives the app beside the host, which a host script lacks: page
// storage and the page's location, held in memory for the one page a bot's app runs.

class MemoryStorage {
  private readonly entries = new Map<string, string>();
  get length(): number {
    return this.entries.size;
  }
  key(index: number): string | null {
    return [...this.entries.keys()][index] ?? null;
  }
  getItem(key: string): string | null {
    return this.entries.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.entries.set(key, String(value));
  }
  removeItem(key: string): void {
    this.entries.delete(key);
  }
  clear(): void {
    this.entries.clear();
  }
}

/** Gives the app `localStorage`, `sessionStorage` and, on the host's `window`, a `location`, where the host has none. */
export function installBrowser(): void {
  const page = globalThis as Record<string, unknown>;
  page.localStorage ??= new MemoryStorage();
  page.sessionStorage ??= new MemoryStorage();
  const window = page.window as Record<string, unknown> | undefined;
  if (window) window.location ??= { search: "", pathname: "/", href: "" };
}
