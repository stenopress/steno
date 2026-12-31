import { basename, dirname, isAbsolute, join, relative, resolve, SEPARATOR } from "@std/path";
import { errorMessage } from "../../utils/text.ts";
import { ensureParentDirSync, isOutputSibling } from "../../utils/fs.ts";

export interface OutputTransaction {
  outputDir: string;
  stagingDir: string;
  backupDir: string;
  recovered?: boolean;
  lock: Deno.FsFile;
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

function fileInfo(path: string, fs: OutputTransactionFileSystem): Deno.FileInfo | undefined {
  try {
    return fs.lstatSync(path);
  } catch (error) {
    if (error instanceof Deno.errors.NotFound) return undefined;
    throw error;
  }
}

function removeTree(path: string, fs: OutputTransactionFileSystem): void {
  if (fileInfo(path, fs)) fs.removeSync(path, { recursive: true });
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
  inputs: Record<string, string | null | undefined>,
  backupDir?: string,
): void {
  const parent = dirname(outputDir);
  const realParent = resolveSafetyPath(parent);
  const paths = backupDir ? [outputDir, backupDir] : [outputDir];
  const transactionPaths = paths.flatMap((path) => [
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

export function outputSiblings(outputDir: string): string[] {
  const parent = dirname(outputDir);
  const name = basename(outputDir);
  return [...Deno.readDirSync(parent)]
    .filter((entry) => entry.isDirectory && isOutputSibling(entry.name, name))
    .map((entry) => join(parent, entry.name));
}

// Bind the lock to this directory so a copied lock or a reused name cannot authorize removal.
function stageIdentity(path: string): Uint8Array {
  const { dev, ino } = Deno.lstatSync(path);
  return new TextEncoder().encode(JSON.stringify([Deno.realPathSync(path), dev, ino]));
}

function reclaimStage(path: string, inputs: Record<string, string | null | undefined>): void {
  const owner = `${path}.lock`;
  try {
    if (!Deno.lstatSync(owner).isFile) return;
    using lock = Deno.openSync(owner, { read: true, write: true });
    if (!lock.tryLockSync(true)) return;
    const identity = stageIdentity(path);
    const bytes = new Uint8Array(identity.length + 1);
    if (lock.readSync(bytes) !== identity.length || !identity.every((byte, i) => byte === bytes[i]))
      return;
    validateOutputPaths(path, inputs);
    Deno.removeSync(path, { recursive: true });
    Deno.removeSync(owner);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

function releaseStage(transaction: OutputTransaction): void {
  transaction.lock.close();
  try {
    Deno.removeSync(`${transaction.stagingDir}.lock`);
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound))
      console.warn(`Failed to remove staging lock: ${errorMessage(error)}`);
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
  validateOutputPaths(absoluteOutput, inputs, backupDir);
  ensureParentDirSync(absoluteOutput);

  const output = fileInfo(absoluteOutput, fs);
  const backup = fileInfo(backupDir, fs);
  if (output?.isSymlink || backup?.isSymlink) {
    throw new Error(
      `Unsafe Steno output: "${output?.isSymlink ? absoluteOutput : backupDir}" is a symlink. Choose a regular directory.`,
    );
  }

  const prefix = `.${name}.steno-stage-`;
  for (const path of outputSiblings(absoluteOutput)) {
    if (basename(path).startsWith(prefix)) reclaimStage(path, inputs);
  }

  // Recover a prior promotion interrupted after output was moved to backup.
  const recovered = !output && !!backup;
  if (recovered) fs.renameSync(backupDir, absoluteOutput);

  const stagingDir = fs.makeTempDirSync({ dir: parent, prefix });
  let lock: Deno.FsFile | undefined;
  try {
    lock = Deno.openSync(`${stagingDir}.lock`, { createNew: true, write: true });
    lock.lockSync(true);
    const identity = stageIdentity(stagingDir);
    if (lock.writeSync(identity) !== identity.length) throw new Error("Incomplete staging lock.");
    return { outputDir: absoluteOutput, stagingDir, backupDir, recovered, fs, lock };
  } catch (error) {
    if (lock) {
      lock.close();
      Deno.removeSync(`${stagingDir}.lock`);
    }
    removeTree(stagingDir, fs);
    throw error;
  }
}

export function commitOutputTransaction(transaction: OutputTransaction): void {
  const { outputDir, stagingDir, backupDir, fs } = transaction;
  const hadOutput = fileInfo(outputDir, fs);
  const previousBackup = fileInfo(backupDir, fs)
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
    if (outputBackedUp && !fileInfo(outputDir, fs) && fileInfo(backupDir, fs)) {
      try {
        fs.renameSync(backupDir, outputDir);
        outputBackedUp = false;
      } catch (recoveryError) {
        recoveryErrors.push(recoveryError);
      }
    }
    if (previousBackup && previousBackupRetired && !fileInfo(backupDir, fs)) {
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

  releaseStage(transaction);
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
  try {
    removeTree(transaction.stagingDir, fs);
  } finally {
    releaseStage(transaction);
  }
  if (!fileInfo(transaction.outputDir, fs) && fileInfo(transaction.backupDir, fs)) {
    fs.renameSync(transaction.backupDir, transaction.outputDir);
  }
}
