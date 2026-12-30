import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { GeneratedImage } from "../../../shared/images";
import { CHAT_IMAGE_TYPES } from "../chatImages";

/** The image files an agent may hand to its image tools. */
export interface ImageFiles {
  /** The real path of an image the agent named (workspace-relative or
   *  absolute). Throws a sentence the agent can act on. */
  resolve(file: string): string;
  /** The same for images a provider is given to work from, within what every
   *  provider takes. */
  references(files: string[]): string[];
  /** Copy resolved images into Monad's own store, where the chat can show
   *  them, and keep showing them after the originals change or go. */
  keep(files: string[]): GeneratedImage[];
}

/** What an image file really is, by its first bytes (extensions lie, and the
 *  providers reject a mislabelled one). */
export function imageMime(bytes: Uint8Array): string | null {
  const ascii = (from: number, to: number) =>
    String.fromCharCode(...bytes.subarray(from, to));
  if (bytes[0] === 0x89 && ascii(1, 4) === "PNG") return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8) return "image/jpeg";
  if (ascii(0, 4) === "GIF8") return "image/gif";
  if (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP") return "image/webp";
  return null;
}

function firstBytes(file: string): Uint8Array {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(12);
    return buf.subarray(0, fs.readSync(fd, buf, 0, 12, 0));
  } finally {
    fs.closeSync(fd);
  }
}

/** All of a request's references together: Gemini's 20 MB per request, less
 *  what base64 adds. */
const MAX_REFERENCE_BYTES = 14 * 1024 * 1024;

const realOrNull = (p: string): string | null => {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
};

/** Images in the workspace, in a temp folder (where agents download and
 *  render things) or already generated. The image tools run without asking,
 *  and a reference goes to the image provider, so they must not reach into
 *  the rest of the disk. */
export function imageFiles(opts: {
  workspacePath: string;
  /** Folders of generated images (Codex's and Monad's). */
  generatedDirs: string[];
  /** Where `keep` copies to: one of `generatedDirs`. */
  keepDir: string;
  tempDirs?: string[];
}): ImageFiles {
  const allowed = [
    opts.workspacePath,
    ...opts.generatedDirs,
    ...(opts.tempDirs ?? [os.tmpdir(), "/tmp"]),
  ];
  const resolve = (file: string) => {
    const real = realOrNull(path.resolve(opts.workspacePath, file));
    if (!real || !fs.statSync(real).isFile())
      throw new Error(`There is no file at ${file}.`);
    const inside = allowed.some((dir) => {
      const root = realOrNull(dir);
      return !!root && real.startsWith(root + path.sep);
    });
    if (!inside)
      throw new Error(
        `${file} is outside this workspace. Copy it into the workspace first, then use the copy.`,
      );
    if (!imageMime(firstBytes(real)))
      throw new Error(
        `${file} isn't a PNG, JPEG, WebP or GIF image. Convert it to PNG first (an SVG too), then use that.`,
      );
    return real;
  };
  return {
    resolve,
    references(files) {
      const real = files.map(resolve);
      const gif = real.findIndex(
        (f) => imageMime(firstBytes(f)) === "image/gif",
      );
      if (gif >= 0)
        throw new Error(
          `${files[gif]} is a GIF, which image models don't take. Convert it to PNG first, then use that.`,
        );
      const bytes = real.reduce((sum, f) => sum + fs.statSync(f).size, 0);
      if (bytes > MAX_REFERENCE_BYTES)
        throw new Error(
          "The reference images are over 14 MB together. Scale them down first, then use the smaller copies.",
        );
      return real;
    },
    keep(files) {
      const dir = path.join(opts.keepDir, crypto.randomUUID());
      fs.mkdirSync(dir, { recursive: true });
      return files.map((file, i) => {
        // The chat goes by extension, so one it doesn't know is put right.
        const ext = path.extname(file);
        const known = CHAT_IMAGE_TYPES[ext.slice(1).toLowerCase()];
        const real = imageMime(firstBytes(file))!.split("/")[1]!;
        const base = path.basename(file, ext);
        const name = `${base}${known ? ext : `.${real}`}`;
        const free = fs.existsSync(path.join(dir, name))
          ? `${i + 1}-${name}`
          : name;
        const target = path.join(dir, free);
        fs.copyFileSync(file, target);
        return { path: target, name: free };
      });
    },
  };
}
