import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { servableImagePath } from "../chatImages";
import { imageFiles } from "./imageFiles";

// Which files the agent's image tools may touch: they run without asking, and
// a reference leaves the machine for the image provider.

const PNG = Buffer.from("\x89PNG\r\n\x1a\n0000", "latin1");
const JPEG = Buffer.from("\xff\xd8\xff\xe000000000", "latin1");
const GIF = Buffer.from("GIF89a000000", "latin1");

let tmp: string;
let ws: string;
let store: string;
const put = (file: string, bytes: Uint8Array | string = PNG) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
};
const files = () =>
  imageFiles({
    workspacePath: ws,
    generatedDirs: [store],
    keepDir: store,
    tempDirs: [path.join(tmp, "scratch")],
  });

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "monad-files-")));
  ws = path.join(tmp, "ws");
  store = path.join(tmp, "store");
  fs.mkdirSync(ws);
});
afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe("imageFiles", () => {
  test("takes images from the workspace, a temp folder and earlier results", () => {
    const outbox = put(path.join(ws, "outbox", "card.png"));
    const scratch = put(path.join(tmp, "scratch", "logo.png"));
    const made = put(path.join(store, "b1", "image-1.png"));
    expect(files().references(["outbox/card.png", scratch, made])).toEqual([
      outbox,
      scratch,
      made,
    ]);
  });

  test("refuses anything elsewhere, however it is reached", () => {
    const secret = put(path.join(tmp, "Pictures", "passport.png"));
    put(path.join(tmp, "ws-other", "a.png"));
    fs.symlinkSync(secret, path.join(ws, "link.png"));
    for (const p of [
      secret,
      "../Pictures/passport.png",
      "link.png",
      "../ws-other/a.png",
    ])
      expect(() => files().resolve(p)).toThrow("outside this workspace");
  });

  test("refuses what isn't an image, whatever it is called", () => {
    put(path.join(ws, "keys.png"), "API_KEY=abc");
    put(path.join(ws, "logo.svg"), "<svg/>");
    fs.mkdirSync(path.join(ws, "folder.png"));
    expect(() => files().resolve("keys.png")).toThrow("isn't a PNG");
    expect(() => files().resolve("logo.svg")).toThrow("Convert it to PNG");
    expect(() => files().resolve("folder.png")).toThrow("no file");
    expect(() => files().resolve("nope.png")).toThrow("no file");
  });

  test("references leave out what providers don't take", () => {
    put(path.join(ws, "a.gif"), GIF);
    expect(() => files().references(["a.gif"])).toThrow("is a GIF");
    for (const n of ["1", "2"])
      put(
        path.join(ws, `${n}.png`),
        Buffer.concat([PNG, Buffer.alloc(8 * 1024 * 1024)]),
      );
    expect(files().references(["1.png"])).toHaveLength(1);
    expect(() => files().references(["1.png", "2.png"])).toThrow("14 MB");
  });

  test("a kept image is one the chat can show, and outlives its original", () => {
    const a = put(path.join(ws, "v1", "card.png"));
    const b = put(path.join(ws, "v2", "card.png"));
    const c = put(path.join(ws, "photo"), JPEG);
    const kept = files().keep([a, b, c]);
    fs.rmSync(ws, { recursive: true });
    expect(kept.map((k) => k.name)).toEqual([
      "card.png",
      "2-card.png",
      "photo.jpeg",
    ]);
    for (const k of kept)
      expect(servableImagePath(k.path, [store])).toBe(k.path);
  });
});
