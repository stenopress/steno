export default {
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
