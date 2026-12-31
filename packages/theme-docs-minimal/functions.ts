import type { NavigationNode } from "@steno/steno";

type NavigationRow = { item: NavigationNode; depth: number } | { closing: true };

export default {
  // Tau rejects recursive components. Emit closing rows so the layout can nest lists.
  navigationRows(navigation: unknown): NavigationRow[] {
    const rows: NavigationRow[] = [];
    function append(items: NavigationNode[], depth: number) {
      for (const item of items) {
        rows.push({ item, depth });
        if (item.children?.length) {
          append(item.children, depth + 1);
          rows.push({ closing: true });
        }
      }
    }
    if (Array.isArray(navigation)) append(navigation, 0);
    return rows;
  },
};
