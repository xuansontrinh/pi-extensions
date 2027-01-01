export function setScopedEnv(key: string, value: string, onCleanup: (restore: () => void) => void): void {
  const previous = process.env[key];
  onCleanup(() => {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  });
  process.env[key] = value;
}
