import { c, paint } from "./terminal.ts";

export type OnboardingFailure = new (message: string) => Error;

export function checkProjectOverwrite(paths: string[], Failure: OnboardingFailure): void {
  const existing = paths.filter((path) => {
    try {
      Deno.statSync(path);
      return true;
    } catch (error) {
      if (error instanceof Deno.errors.NotFound) return false;
      throw error;
    }
  });

  if (existing.length === 0) return;
  throw new Failure(
    `Aborted: the following files already exist:\n${existing
      .map((path) => `  ${paint(c.purple, "•")} ${path}`)
      .join("\n")}\n\nUse ${paint(c.whiteBold, "--force")} to overwrite.`,
  );
}

export const ISOLATED_PLUGIN_LOCKFILE = "deno.plugins.lock";

export interface PluginTaskPermissions {
  localTemp?: boolean;
  run?: string[];
  sys?: string[];
  ffi?: boolean;
}

function taskQuote(value: string): string {
  return '"' + value.replace(/[\\"$`]/g, (character) => "\\" + character) + '"';
}

export function projectTaskCommands(
  steno: string,
  {
    configPath,
    docsSource,
    communityPlugins,
    permissions,
  }: {
    configPath: string;
    docsSource?: string;
    communityPlugins: string[];
    permissions: (PluginTaskPermissions | undefined)[];
  },
): [string, string] {
  const read = docsSource ? taskQuote(`.,${docsSource.replaceAll(",", ",,")}`) : ".";
  const extraFlags: string[] = [];
  const run = [...new Set(permissions.flatMap((entry) => entry?.run ?? []))];
  const sys = [...new Set(permissions.flatMap((entry) => entry?.sys ?? []))];
  const env = permissions.some((entry) => entry?.localTemp)
    ? 'TMPDIR="$PWD" TMP="$PWD" TEMP="$PWD" '
    : "";
  if (communityPlugins.length > 0) {
    // Resolve the actual executable even when the PATH entry is a shim.
    run.push(`"$(deno eval 'console.log(Deno.execPath().replaceAll(",", ",,"))')"`);
  }
  if (run.length > 0) extraFlags.push(`--allow-run=${run.join(",")}`);
  if (sys.length > 0) extraFlags.push(`--allow-sys=${sys.join(",")}`);
  if (permissions.some((entry) => entry?.ffi)) extraFlags.push("--allow-ffi");

  // Isolated workers run without the project config, so use a separate lock.
  // Include registry Steno in that lock so its published worker can start frozen.
  const cacheSteno = steno.startsWith("jsr:")
    ? taskQuote(steno)
    : `$(deno eval 'const entry = import.meta.resolve("@steno/steno"); if (entry.startsWith("jsr:")) console.log(entry)')`;
  const prepare =
    communityPlugins.length > 0
      ? `deno cache --no-config --lock=${ISOLATED_PLUGIN_LOCKFILE} ${cacheSteno} ${communityPlugins.map(taskQuote).join(" ")} && `
      : "";
  const path = Deno.build.os === "windows" ? configPath.replaceAll("\\", "/") : configPath;
  const command = (action: "build" | "dev", hosts: string) =>
    [
      `${prepare}${env}deno run`,
      `--allow-read=${read}`,
      "--allow-write=.",
      `--allow-net=${hosts}`,
      "--allow-env",
      ...extraFlags,
      steno.startsWith("jsr:") ? taskQuote(steno) : steno,
      action,
      "--config",
      taskQuote(path),
    ].join(" ");
  return [command("build", "jsr.io"), command("dev", "127.0.0.1,0.0.0.0,jsr.io")];
}
