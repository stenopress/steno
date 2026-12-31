import { assertEquals } from "@std/assert";
import { join } from "@std/path";
import { workingTree } from "./benchmark_report_core.ts";

async function git(cwd: string, ...args: string[]): Promise<void> {
  const { success, stderr } = await new Deno.Command("git", {
    args: ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args],
    cwd,
  }).output();
  if (!success) throw new Error(new TextDecoder().decode(stderr));
}

Deno.test(
  "benchmark report: only its own results and report leave the checkout clean",
  async () => {
    const root = await Deno.realPath(await Deno.makeTempDir());
    try {
      await Deno.mkdir(join(root, "docs"));
      await Deno.writeTextFile(join(root, "source.ts"), "1;\n");
      await Deno.writeTextFile(join(root, "docs/report.md"), "old\n");
      await git(root, "init", "--quiet");
      await git(root, "add", ".");
      await git(root, "commit", "--quiet", "--message", "source");

      const generated = ["results.json", join(root, "docs/report.md"), join(root, "../outside.md")];
      await Deno.writeTextFile(join(root, "results.json"), "{}\n");
      await Deno.writeTextFile(join(root, "docs/report.md"), "new\n");
      assertEquals(await workingTree(generated, root), "clean");

      const dirty = "dirty (includes uncommitted changes)";
      await Deno.writeTextFile(join(root, "untracked.ts"), "");
      assertEquals(await workingTree(generated, root), dirty);
      await Deno.remove(join(root, "untracked.ts"));
      await Deno.writeTextFile(join(root, "source.ts"), "2;\n");
      assertEquals(await workingTree(generated, join(root, "docs")), dirty);
    } finally {
      await Deno.remove(root, { recursive: true });
    }
  },
);
