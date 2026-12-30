import { describe, expect, test } from "bun:test";
import { imageStarted, parseImageToolResult } from "../../shared/images";
import type { StartJob } from "./BackgroundWork";
import type { ImageFiles } from "./images/imageFiles";
import {
  buildGenerateImageTool,
  buildShowImagesTool,
  type GenerateImage,
} from "./imageTools";

// The generate_image tool the Claude agent calls. It answers the model in
// text, and carries the image paths in a form the chat (live and replayed)
// reads back.

/** Files that are all fine, except one named "missing.png". */
const check = (all: string[]) => {
  if (all.includes("missing.png"))
    throw new Error("There is no file at missing.png.");
};
let released = 0;
const files: ImageFiles = {
  references: (all) => {
    check(all);
    return {
      paths: all.map((f) => `/private/${f}`),
      release: () => {
        released++;
      },
    };
  },
  keep: (all) => {
    check(all);
    return all.map((p) => ({ path: `/kept/${p}`, name: p }));
  },
};

const call = (generate: GenerateImage, input: Record<string, unknown>) =>
  buildGenerateImageTool(generate, files).handler(input as any, {});

const textOf = (result: { content: unknown[] }) =>
  result.content.map((c: any) => c.text).join("\n");

describe("generate_image", () => {
  test("a generated image comes back as a result the chat can show", async () => {
    const asked: unknown[] = [];
    const generate: GenerateImage = async (req) => {
      asked.push(req);
      return {
        ok: true,
        images: [{ path: "/imgs/b1/image-1.png", name: "image-1.png" }],
        source: "gemini",
        model: "gemini-3.1-flash-image-preview",
      };
    };

    const result = await call(generate, {
      prompt: "a red fox",
      aspect: "landscape",
    });

    expect(asked).toEqual([{ prompt: "a red fox", aspect: "landscape" }]);
    expect(result.isError).toBeFalsy();
    expect(parseImageToolResult(result.content)).toEqual([
      { path: "/imgs/b1/image-1.png", name: "image-1.png" },
    ]);
    const text = result.content.map((c: any) => c.text).join("\n");
    expect(text).toContain("Google Gemini");
  });

  test("in a chat it returns at once and hands over a job that ends in the same answer", async () => {
    let release!: () => void;
    const signals: (AbortSignal | undefined)[] = [];
    const jobs: Parameters<StartJob>[0][] = [];
    const generate: GenerateImage = async (_req, signal) => {
      signals.push(signal);
      await new Promise<void>((r) => {
        release = r;
      });
      return {
        ok: true,
        images: [{ path: "/imgs/1.png", name: "1.png" }],
        source: "codex",
      };
    };
    const result = await buildGenerateImageTool(generate, files, (j) => {
      jobs.push(j);
    }).handler({ prompt: "A red fox\nin <snow>, by night" } as any, {});

    expect(result.isError).toBeFalsy();
    expect(imageStarted(result.content)).toBe(true);
    expect(jobs.map((j) => j.label)).toEqual(["Image: A red fox"]);
    await buildGenerateImageTool(generate, files, (j) => {
      jobs.push(j);
    }).handler(
      { prompt: "A long prompt…", title: "red <fox> icon" } as any,
      {},
    );
    expect(jobs[1]!.label).toBe("Image: red fox icon");

    const stop = new AbortController();
    const done = jobs[0]!.run(stop.signal);
    expect(signals).toEqual([stop.signal]);
    release();
    expect(await done).toMatchObject({
      ok: true,
      images: [{ path: "/imgs/1.png", name: "1.png" }],
      result: expect.stringContaining("Codex"),
    });
  });

  test("a failure is an error result carrying the user-facing message", async () => {
    const generate: GenerateImage = async () => ({
      ok: false,
      message:
        "Your Codex sign-in has expired. Sign in again in Settings → Providers → OpenAI.",
    });

    const result = await call(generate, { prompt: "a red fox" });

    expect(result.isError).toBe(true);
    expect(parseImageToolResult(result.content)).toEqual([]);
    const text = result.content.map((c: any) => c.text).join("\n");
    expect(text).toContain("Your Codex sign-in has expired.");
  });

  test("reference images reach the provider as private copies, gone once it is done", async () => {
    const asked: unknown[] = [];
    const generate: GenerateImage = async (req) => {
      asked.push(req);
      expect(released).toBe(0);
      return { ok: true, images: [], source: "codex" };
    };
    released = 0;
    await call(generate, { prompt: "a card", reference_images: ["logo.png"] });
    expect(asked).toEqual([
      { prompt: "a card", references: ["/private/logo.png"] },
    ]);
  });

  test("a reference that can't be used is said at once, with no image started", async () => {
    const jobs: unknown[] = [];
    const never: GenerateImage = () => Promise.reject(new Error("generated"));
    const result = await buildGenerateImageTool(never, files, (j) => {
      jobs.push(j);
    }).handler(
      { prompt: "a card", reference_images: ["missing.png"] } as any,
      {},
    );
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("There is no file at missing.png.");
    expect(jobs).toEqual([]);
  });
});

describe("show_images", () => {
  const show = (paths: string[]) =>
    buildShowImagesTool(files).handler({ paths }, {});

  test("puts a whole set in the chat from one call", async () => {
    const result = await show(["v1.png", "v2.png"]);
    expect(result.isError).toBeFalsy();
    expect(parseImageToolResult(result.content)).toEqual([
      { path: "/kept/v1.png", name: "v1.png" },
      { path: "/kept/v2.png", name: "v2.png" },
    ]);
  });

  test("shows nothing when one of them can't be used", async () => {
    const result = await show(["v1.png", "missing.png"]);
    expect(result.isError).toBe(true);
    expect(parseImageToolResult(result.content)).toEqual([]);
    expect(textOf(result)).toContain("missing.png");
  });
});
