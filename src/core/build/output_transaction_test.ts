import { assert, assertEquals, assertRejects, assertThrows } from "@std/assert";
import { join, toFileUrl } from "@std/path";
import {
  beginOutputTransaction,
  commitOutputTransaction,
  type OutputTransactionFileSystem,
  rollbackOutputTransaction,
} from "./output_transaction.ts";

function failRenames(failures: Partial<Record<number, Error>>): OutputTransactionFileSystem {
  let calls = 0;
  return {
    lstatSync: (path) => Deno.lstatSync(path),
    makeTempDirSync: (options) => Deno.makeTempDirSync(options),
    removeSync: (path, options) => Deno.removeSync(path, options),
    renameSync(oldpath, newpath) {
      calls++;
      const failure = failures[calls];
      if (failure) throw failure;
      Deno.renameSync(oldpath, newpath);
    },
  };
}

function createTransactionFixture(fs: OutputTransactionFileSystem): {
  root: string;
  outputDir: string;
  transaction: ReturnType<typeof beginOutputTransaction>;
} {
  const root = Deno.makeTempDirSync({ prefix: "steno-transaction-" });
  const outputDir = join(root, "dist");
  Deno.mkdirSync(outputDir);
  Deno.writeTextFileSync(join(outputDir, "index.html"), "last-good");
  const transaction = beginOutputTransaction(outputDir, { fs });
  Deno.writeTextFileSync(join(transaction.stagingDir, "index.html"), "next");
  return { root, outputDir, transaction };
}

function cleanup(path: string): void {
  try {
    Deno.removeSync(path, { recursive: true });
  } catch (error) {
    if (!(error instanceof Deno.errors.NotFound)) throw error;
  }
}

export function registerOutputTransactionTests(): void {
  const interruption = new Deno.errors.Interrupted("rename interrupted");
  for (const [step, call, failure, hasBackup] of [
    [
      "backing up output",
      1,
      new Deno.errors.PermissionDenied("simulated permission failure"),
      false,
    ],
    ["promoting staging", 2, new Deno.errors.WriteZero("simulated disk full"), false],
    ["retiring an older backup", 1, interruption, true],
    ["backing up output after retirement", 2, interruption, true],
    ["promoting staging after retirement", 3, interruption, true],
  ] as const) {
    Deno.test({
      name: `transactions: failure while ${step} preserves recoverable state`,
      permissions: { read: true, write: true },
      fn: () => {
        const fixture = createTransactionFixture(failRenames({ [call]: failure }));
        const backupFile = join(fixture.transaction.backupDir, "index.html");
        try {
          if (hasBackup) {
            Deno.mkdirSync(fixture.transaction.backupDir);
            Deno.writeTextFileSync(backupFile, "older-backup");
          }
          assertEquals(
            assertThrows(() => commitOutputTransaction(fixture.transaction)),
            failure,
          );
          assertEquals(Deno.readTextFileSync(join(fixture.outputDir, "index.html")), "last-good");
          if (hasBackup) assertEquals(Deno.readTextFileSync(backupFile), "older-backup");
          rollbackOutputTransaction(fixture.transaction);
        } finally {
          cleanup(fixture.root);
        }
      },
    });
  }

  Deno.test({
    name: "transactions: real process termination is recovered on next build",
    permissions: { read: true, write: true, run: true },
    fn: async () => {
      const root = Deno.makeTempDirSync({ prefix: "steno-killed-build-" });
      const outputDir = join(root, "dist");
      Deno.mkdirSync(outputDir);
      Deno.writeTextFileSync(join(outputDir, "index.html"), "last-good");
      const moduleUrl = toFileUrl(join(Deno.cwd(), "src/core/build/output_transaction.ts")).href;
      const script = `
        const { beginOutputTransaction } = await import(${JSON.stringify(moduleUrl)});
        const transaction = beginOutputTransaction(${JSON.stringify(outputDir)});
        console.log(transaction.stagingDir);
        Deno.renameSync(transaction.outputDir, transaction.backupDir);
        Deno.exit(137);
      `;
      try {
        const result = await new Deno.Command(Deno.execPath(), {
          args: ["eval", script],
          stdout: "piped",
          stderr: "piped",
        }).output();
        assertEquals(result.code, 137, new TextDecoder().decode(result.stderr));
        await assertRejects(
          () => Deno.readTextFile(join(outputDir, "index.html")),
          Deno.errors.NotFound,
        );

        const abandoned = new TextDecoder().decode(result.stdout).trim();
        assert(Deno.statSync(abandoned).isDirectory);
        const unrelated = join(root, ".dist.steno-stage-unrelated");
        Deno.mkdirSync(unrelated);
        Deno.writeTextFileSync(join(unrelated, "index.md"), "unrelated");
        const recovered = beginOutputTransaction(outputDir);
        const concurrent = beginOutputTransaction(outputDir);
        rollbackOutputTransaction(concurrent);
        assert(Deno.statSync(recovered.stagingDir).isDirectory);
        assertEquals(Deno.readTextFileSync(join(unrelated, "index.md")), "unrelated");
        assertThrows(() => Deno.statSync(abandoned), Deno.errors.NotFound);
        assertEquals(Deno.readTextFileSync(join(outputDir, "index.html")), "last-good");
        rollbackOutputTransaction(recovered);
      } finally {
        cleanup(root);
      }
    },
  });

  Deno.test({
    name: "transactions: failed recovery reports both promotion and recovery errors",
    permissions: { read: true, write: true },
    fn: () => {
      const promotionError = new Deno.errors.WriteZero("promotion failed");
      const recoveryError = new Deno.errors.PermissionDenied("restore failed");
      const fixture = createTransactionFixture(
        failRenames({ 2: promotionError, 3: recoveryError }),
      );
      try {
        const error = assertThrows(
          () => commitOutputTransaction(fixture.transaction),
          AggregateError,
          "transaction recovery was incomplete",
        );
        assertEquals(error.errors, [promotionError, recoveryError]);
        assert(Deno.statSync(fixture.transaction.backupDir).isDirectory);
        rollbackOutputTransaction(fixture.transaction);
      } finally {
        cleanup(fixture.root);
      }
    },
  });
}
