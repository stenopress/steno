export * from "@steno/core/fs";

export function isOutputSibling(name: string, outputName: string): boolean {
  return (
    name.startsWith(`.${outputName}.steno-stage-`) ||
    name === `.${outputName}.steno-backup` ||
    name.startsWith(`.${outputName}.steno-backup.retired-`)
  );
}
