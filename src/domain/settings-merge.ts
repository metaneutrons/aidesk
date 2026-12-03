// Merge scalar form fields against the snapshot from which the user began editing.
// Independent edits survive a reload. The caller must resolve divergent edits before saving.
export function mergeFields<T extends object>(
  base: T,
  local: T,
  current: T,
  keys: readonly (keyof T)[] = Object.keys(base) as (keyof T)[],
): { value: T; conflicts: (keyof T)[] } {
  const value = { ...current };
  const conflicts: (keyof T)[] = [];
  for (const key of keys) {
    if (Object.is(local[key], base[key])) continue;
    value[key] = local[key];
    if (!Object.is(current[key], base[key]) && !Object.is(current[key], local[key]))
      conflicts.push(key);
  }
  return { value, conflicts };
}
