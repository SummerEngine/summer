import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";

const MAX_BYTES = 16 * 1024;
const publication = z.object({
  schemaVersion: z.literal(1),
  environment: z.literal("production"),
  gameId: z.string().max(128).regex(/^game_[A-Za-z0-9_]+$/),
  name: z.string().min(1).refine(s => s === s.trim() && [...s].length <= 256 && !/[\p{Cc}\p{Cs}]/u.test(s)),
  platforms: z.array(z.enum(["windows", "macos", "web", "ios", "android", "linux"]))
    .refine(values => new Set(values).size === values.length),
  lastReleaseId: z.string().max(128).regex(/^release_[A-Za-z0-9_]+$/).optional(),
  lastBuildId: z.string().max(128).regex(/^build_[A-Za-z0-9_]+$/).optional(),
  lastPublishedAt: z.string().datetime({ offset: true })
    .regex(/T\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/).optional(),
}).strict();

export interface ProjectGameLink {
  linkedGame?: { gameId: string };
}

/** Only for an explicitly selected folder. A package.json alone might be any npm project. */
export function hasProjectFiles(root: string): boolean {
  const file = (name: string) => lstatSync(join(root, name), { throwIfNoEntry: false })?.isFile() === true;
  try {
    return file("project.godot") || (file("summer.json") && file("package.json"));
  } catch {
    return false;
  }
}

/** The selected local project's Studio reference. It confers no access or permission to publish. */
export function projectGameLink(projectPath: string | null): ProjectGameLink {
  if (!projectPath || !isAbsolute(projectPath) || projectPath.split(/[\\/]/).includes("..")) return {};
  // Accept Windows drive paths, including Rust's canonical long-path form, but never UNC or device paths.
  let root = process.platform === "win32" ? projectPath.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, "") : projectPath;
  if (process.platform === "win32" && !/^[A-Za-z]:[\\/][^:]*$/.test(root)) return {};
  // macOS exposes its private temporary directories through these system aliases.
  if (process.platform === "darwin" && /^\/(?:tmp|var)\//.test(root)) root = "/private" + root;
  const dir = join(root, ".summer");
  const path = join(dir, "publish.json");
  try {
    if (!lstatSync(root).isDirectory() || relative(root, realpathSync.native(root)) ||
        !hasProjectFiles(root) || !lstatSync(dir).isDirectory()) return {};
    const file = lstatSync(path);
    if (!file.isFile() || file.nlink !== 1 || file.size < 1 || file.size > MAX_BYTES) return {};
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = fstatSync(fd);
      if (!opened.isFile() || opened.ino !== file.ino || opened.dev !== file.dev ||
          opened.nlink !== 1 || relative(path, realpathSync.native(path))) return {};
      const bytes = Buffer.alloc(file.size + 1);
      const n = readSync(fd, bytes, 0, bytes.length, 0);
      if (n !== file.size) return {};
      const data = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, n));
      const link = publication.safeParse(JSON.parse(data));
      return link.success ? { linkedGame: { gameId: link.data.gameId } } : {};
    } finally {
      closeSync(fd);
    }
  } catch {
    // Missing, malformed and inaccessible links must never break project discovery or leak their contents.
    return {};
  }
}
