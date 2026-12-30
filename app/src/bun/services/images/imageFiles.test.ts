import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { servableImagePath } from "../chatImages";
import { imageFiles } from "./imageFiles";

// What an agent's image tools make of the files it names. (Which files it may
// name is ingestPolicy's.)

const PNG = Buffer.from("\x89PNG\r\n\x1a\n0000", "latin1");
const JPEG = Buffer.from("\xff\xd8\xff\xe000000000", "latin1");
const GIF = Buffer.from("GIF89a000000", "latin1");

let tmp: string;
let ws: string;
let store: string;
const put = (file: string, bytes: Uint8Array | string = PNG) => {
  const target = path.join(ws, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, bytes);
  return target;
};
const files = () => imageFiles({ workspacePath: ws, keepDir: store });

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "monad-files-")));
  ws = path.join(tmp, "ws");
  store = path.join(tmp, "store");
  fs.mkdirSync(ws);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("references", () => {
  test("a provider gets copies under names of ours, whatever the files are called", () => {
    // Codex reads `--image a,b` as two files, so this one would attach another.
    const sneaky = put("logo.png,/etc/x.png");
    const { paths, release } = files().references(["logo.png,/etc/x.png"]);
    expect(paths.map((p) => path.basename(p))).toEqual(["reference-1.png"]);
    expect(paths[0]).not.toContain(",");
    // What was checked is what is sent, even if the file is swapped after.
    fs.writeFileSync(sneaky, "API_KEY=abc");
    expect(fs.readFileSync(paths[0]!)).toEqual(PNG);
    release();
    expect(fs.existsSync(path.dirname(paths[0]!))).toBe(false);
  });

  test("the copy's type is the image's own, not its name's", () => {
    put("logo.png", JPEG);
    const { paths, release } = files().references(["logo.png"]);
    expect(path.basename(paths[0]!)).toBe("reference-1.jpeg");
    release();
  });

  test("refuses what isn't an image, whatever it is called", () => {
    put("keys.png", "API_KEY=abc");
    put("logo.svg", "<svg/>");
    fs.mkdirSync(path.join(ws, "folder.png"));
    const refs = (file: string) => () => files().references([file]);
    expect(refs("keys.png")).toThrow("isn't a PNG");
    expect(refs("logo.svg")).toThrow("Convert it to PNG");
    expect(refs("folder.png")).toThrow("isn't a file");
    expect(refs("nope.png")).toThrow("no file");
  });

  test("refuses what providers don't take", () => {
    put("a.gif", GIF);
    expect(() => files().references(["a.gif"])).toThrow("is a GIF");
    const big = Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024)]);
    put("1.png", big);
    put("2.png", big);
    files().references(["1.png"]).release();
    expect(() => files().references(["1.png", "2.png"])).toThrow("14 MB");
  });
});

describe("keep", () => {
  test("a kept image is one the chat can show, and outlives its original", () => {
    put("v1/card.png");
    put("v2/card.png");
    put("photo", JPEG);
    const kept = files().keep(["v1/card.png", "v2/card.png", "photo"]);
    fs.rmSync(ws, { recursive: true });
    expect(kept.map((k) => k.name)).toEqual([
      "card.png",
      "2-card.png",
      "photo.jpeg",
    ]);
    for (const k of kept)
      expect(servableImagePath(k.path, [store])).toBe(k.path);
  });

  test("keeps nothing when one of them isn't an image", () => {
    put("a.png");
    put("b.png", "text");
    expect(() => files().keep(["a.png", "b.png"])).toThrow("b.png");
    expect(fs.existsSync(store)).toBe(false);
  });
});
