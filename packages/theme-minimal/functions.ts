import type { NavigationNode } from "@steno/steno";

type NavigationRow = { item: NavigationNode } | { closing: true };

export default {
  // Tau rejects recursive components. Emit closing rows so the layout can nest lists.
  navigationRows(navigation: unknown): NavigationRow[] {
    const rows: NavigationRow[] = [];
    function append(items: NavigationNode[]) {
      for (const item of items) {
        rows.push({ item });
        if (item.children?.length) {
          append(item.children);
          rows.push({ closing: true });
        }
      }
    }
    if (Array.isArray(navigation)) append(navigation);
    return rows;
  },
  formatDate(value: unknown): string {
    return value instanceof Date && !isNaN(value.getTime())
      ? value.toLocaleDateString("en-US", {
          timeZone: "UTC",
          year: "numeric",
          month: "long",
          day: "numeric",
        })
      : String(value ?? "");
  },
};
