import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { GeneratedImage } from "../../../shared/images";
import { CHAT_IMAGE_TYPES } from "../chatImages";

/** The image files an agent hands to its image tools. Which files it may name
 *  is settled before a tool runs (ingestPolicy); here each is read once,
 *  checked, and copied, so what was checked is what gets used. Failures are
 *  sentences the agent can act on. */
export interface ImageFiles {
  /** Private copies for an image provider to work from. Their names are
   *  ours: Codex takes `--image a,b` as two files. */
  references(files: string[]): { paths: string[]; release: () => void };
  /** Copies in Monad's own store, where the chat can show them, and keep
   *  showing them after the originals change or go. */
  keep(files: string[]): GeneratedImage[];
}

/** All of a request's references together: Gemini's 20 MB per request, less
 *  what base64 adds. */
const MAX_REFERENCE_BYTES = 14 * 1024 * 1024;
const MAX_SHOWN_BYTES = 50 * 1024 * 1024;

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

/** `image/jpeg` → `.jpeg` */
const extOf = (mime: string) => `.${mime.split("/")[1]}`;

function readImage(
  file: string,
  workspacePath: string,
  maxBytes: number,
): { bytes: Buffer; mime: string } {
  let fd: number;
  try {
    fd = fs.openSync(
      path.resolve(workspacePath, file),
      // Non-blocking, or a named pipe would hang the app here.
      fs.constants.O_RDONLY | fs.constants.O_NONBLOCK,
    );
  } catch {
    throw new Error(`There is no file at ${file} that can be read.`);
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) throw new Error(`${file} isn't a file.`);
    if (stat.size > maxBytes)
      throw new Error(
        `${file} is too big. Scale it down first, then use the smaller copy.`,
      );
    const bytes = fs.readFileSync(fd);
    const mime = imageMime(bytes);
    if (!mime)
      throw new Error(
        `${file} isn't a PNG, JPEG, WebP or GIF image. Convert it to PNG first (an SVG too), then use that.`,
      );
    return { bytes, mime };
  } finally {
    fs.closeSync(fd);
  }
}

export function imageFiles(opts: {
  workspacePath: string;
  /** Monad's store of generated images. */
  keepDir: string;
}): ImageFiles {
  return {
    references(files) {
      if (files.length === 0) return { paths: [], release: () => {} };
      let left = MAX_REFERENCE_BYTES;
      const images = files.map((file) => {
        const image = readImage(file, opts.workspacePath, MAX_REFERENCE_BYTES);
        if (image.mime === "image/gif")
          throw new Error(
            `${file} is a GIF, which image models don't take. Convert it to PNG first, then use that.`,
          );
        left -= image.bytes.length;
        if (left < 0)
          throw new Error(
            "The reference images are over 14 MB together. Scale them down first, then use the smaller copies.",
          );
        return image;
      });
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "monad-references-"));
      return {
        paths: images.map(({ bytes, mime }, i) => {
          const copy = path.join(dir, `reference-${i + 1}${extOf(mime)}`);
          fs.writeFileSync(copy, bytes);
          return copy;
        }),
        release: () => fs.rmSync(dir, { recursive: true, force: true }),
      };
    },
    keep(files) {
      const images = files.map((file) => ({
        file,
        ...readImage(file, opts.workspacePath, MAX_SHOWN_BYTES),
      }));
      const dir = path.join(opts.keepDir, crypto.randomUUID());
      fs.mkdirSync(dir, { recursive: true });
      return images.map(({ file, bytes, mime }, i) => {
        // The chat goes by extension, so a wrong or missing one is put right.
        const ext = path.extname(file);
        const right = CHAT_IMAGE_TYPES[ext.slice(1).toLowerCase()] === mime;
        const named = path.basename(file, ext) + (right ? ext : extOf(mime));
        const name = fs.existsSync(path.join(dir, named))
          ? `${i + 1}-${named}`
          : named;
        const target = path.join(dir, name);
        fs.writeFileSync(target, bytes);
        return { path: target, name };
      });
    },
  };
}
