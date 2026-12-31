import { relative, resolve, SEPARATOR } from "@std/path";

/** Describes the checkout around `cwd`, without the files that the benchmarks generate. */
export async function workingTree(
  generatedFiles: Array<string | undefined>,
  cwd: string = Deno.cwd(),
): Promise<string> {
  const git = async (...args: string[]) => {
    const { success, stdout } = await new Deno.Command("git", {
      args,
      cwd,
      stdout: "piped",
      stderr: "null",
    }).output();
    if (!success) throw new Error(`git ${args[0]} failed`);
    return new TextDecoder().decode(stdout).trim();
  };
  try {
    const root = await git("rev-parse", "--show-toplevel");
    const excluded = generatedFiles
      .filter((file) => file !== undefined)
      .map((file) => relative(root, resolve(cwd, file)).replaceAll(SEPARATOR, "/"))
      // Git refuses a path outside the checkout, which can't change its state either.
      .filter((file) => !file.startsWith("../"))
      .map((file) => `:(top,literal,exclude)${file}`);
    const status = await git("status", "--porcelain", "--", ":/", ...excluded);
    return status ? "dirty (includes uncommitted changes)" : "clean";
  } catch {
    // Report remains useful outside a Git checkout.
    return "unknown";
  }
}
