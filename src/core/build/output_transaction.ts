import { basename, dirname, isAbsolute, join, relative, resolve, SEPARATOR } from "@std/path";
import { errorMessage } from "../../utils/text.ts";
import { ensureParentDirSync } from "../../utils/fs.ts";

export interface OutputTransaction {
  outputDir: string;
  stagingDir: string;
  backupDir: string;
  recovered?: boolean;
  fs: OutputTransactionFileSystem;
}

/** Filesystem operations used by output transactions. */
export interface OutputTransactionFileSystem {
  lstatSync(path: string): Deno.FileInfo;
  makeTempDirSync(options: Deno.MakeTempOptions): string;
  removeSync(path: string, options?: Deno.RemoveOptions): void;
  renameSync(oldpath: string, newpath: string): void;
}

const defaultFileSystem: OutputTransactionFileSystem = {
  lstatSync: (path) => Deno.lstatSync(path),
  makeTempDirSync: (options) => Deno.makeTempDirSync(options),
  removeSync: (path, options) => Deno.removeSync(path, options),
  renameSync: (oldpath, newpath) => Deno.renameSync(oldpath, newpath),
};

function pathExists(path: string, fs: OutputTransactionFileSystem): boolean {
  try {
    fs.lstatSync(path);
    return true;
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return false;
    throw error;
  }
}

function removeTree(path: string, fs: OutputTransactionFileSystem): void {
  if (pathExists(path, fs)) fs.removeSync(path, { recursive: true });
}

// A new output or a missing source can still have a symlinked ancestor.
function resolveSafetyPath(path: string): string {
  try {
    return Deno.realPathSync(path);
  } catch (error) {
    const parent = dirname(path);
    if (!(error instanceof Deno.errors.NotFound) || parent === path) throw error;
    return join(resolveSafetyPath(parent), basename(path));
  }
}

function isInside(path: string, directory: string): boolean {
  const rel = relative(directory, path);
  return rel !== ".." && !rel.startsWith(`..${SEPARATOR}`) && !isAbsolute(rel);
}

function validateOutputPaths(
  outputDir: string,
  backupDir: string,
  inputs: Record<string, string | null | undefined>,
): void {
  const parent = dirname(outputDir);
  const realParent = resolveSafetyPath(parent);
  const transactionPaths = [outputDir, backupDir].flatMap((path) => [
    path,
    join(realParent, basename(path)),
    resolveSafetyPath(path),
  ]);

  for (const [label, input] of Object.entries({
    "project working directory": Deno.cwd(),
    ...inputs,
  })) {
    if (!input) continue;

    // Renaming an input's symlink or one of its parent directories can also
    // break access to that input when the link target is outside the output.
    let path = input;
    while (true) {
      const absolutePath = resolve(path);
      const realPath = resolveSafetyPath(path);
      if (transactionPaths.some((dir) => isInside(absolutePath, dir) || isInside(realPath, dir))) {
        throw new Error(
          `Unsafe Steno output "${outputDir}": the output or its transaction backup overlaps the ${label} "${resolve(input)}". Choose a separate directory for generated files.`,
        );
      }
      const inputParent = dirname(path);
      if (
        inputParent === path ||
        (isInside(outputDir, absolutePath) && isInside(realParent, realPath))
      )
        break;
      path = inputParent;
    }
  }
}

export function beginOutputTransaction(
  outputDir: string,
  {
    inputs = {},
    fs = defaultFileSystem,
  }: {
    inputs?: Record<string, string | null | undefined>;
    fs?: OutputTransactionFileSystem;
  } = {},
): OutputTransaction {
  const absoluteOutput = resolve(outputDir);
  const parent = dirname(absoluteOutput);
  if (absoluteOutput === parent) {
    throw new Error("The filesystem root cannot be used as a Steno output.");
  }
  const name = basename(absoluteOutput);
  const backupDir = join(parent, `.${name}.steno-backup`);
  validateOutputPaths(absoluteOutput, backupDir, inputs);
  ensureParentDirSync(absoluteOutput);

  // Recover a prior promotion interrupted after output was moved to backup.
  const recovered = !pathExists(absoluteOutput, fs) && pathExists(backupDir, fs);
  if (recovered) {
    fs.renameSync(backupDir, absoluteOutput);
  }

  const stagingDir = fs.makeTempDirSync({
    dir: parent,
    prefix: `.${name}.steno-stage-`,
  });
  return { outputDir: absoluteOutput, stagingDir, backupDir, recovered, fs };
}

export function commitOutputTransaction(transaction: OutputTransaction): void {
  const { outputDir, stagingDir, backupDir, fs } = transaction;
  const hadOutput = pathExists(outputDir, fs);
  const previousBackup = pathExists(backupDir, fs)
    ? `${backupDir}.retired-${crypto.randomUUID()}`
    : undefined;
  let previousBackupRetired = false;
  let outputBackedUp = false;

  try {
    if (previousBackup) {
      fs.renameSync(backupDir, previousBackup);
      previousBackupRetired = true;
    }
    if (hadOutput) {
      fs.renameSync(outputDir, backupDir);
      outputBackedUp = true;
    }
    fs.renameSync(stagingDir, outputDir);
  } catch (error) {
    const recoveryErrors: unknown[] = [];
    if (outputBackedUp && !pathExists(outputDir, fs) && pathExists(backupDir, fs)) {
      try {
        fs.renameSync(backupDir, outputDir);
        outputBackedUp = false;
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (previousBackup && previousBackupRetired && !pathExists(backupDir, fs)) {
      try {
        fs.renameSync(previousBackup, backupDir);
        previousBackupRetired = false;
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (recoveryErrors.length > 0) {
      throw new AggregateError(
        [error, ...recoveryErrors],
        "Output promotion failed and transaction recovery was incomplete.",
      );
    }
    throw error;
  }

  for (const backup of [outputBackedUp ? backupDir : undefined, previousBackup]) {
    if (!backup) continue;
    try {
      fs.removeSync(backup, { recursive: true });
    } catch (error) {
      console.warn(
        `Build committed, but failed to remove backup "${backup}": ${errorMessage(error)}`,
      );
    }
  }
}

export function rollbackOutputTransaction(transaction: OutputTransaction): void {
  const { fs } = transaction;
  removeTree(transaction.stagingDir, fs);
  if (!pathExists(transaction.outputDir, fs) && pathExists(transaction.backupDir, fs)) {
    fs.renameSync(transaction.backupDir, transaction.outputDir);
  }
}
