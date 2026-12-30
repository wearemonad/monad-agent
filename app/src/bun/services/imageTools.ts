import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import {
  formatImageMarker,
  IMAGE_STARTED,
  type GeneratedImage,
  IMAGE_SOURCE_LABELS,
  IMAGES_SERVER,
  type ImageRequest,
  type ImageSource,
} from "../../shared/images";
import type { JobResult, StartJob } from "./BackgroundWork";
import type { ImageFiles } from "./images/imageFiles";

/** What the tool needs from the backend: one image request, settled into
 *  images or the sentence the user should read. */
export type GenerateImage = (
  req: ImageRequest,
  signal?: AbortSignal,
) => Promise<
  | { ok: true; images: GeneratedImage[]; source: ImageSource; model?: string }
  | { ok: false; message: string }
>;

/** Hard per-call limit for generate_image, as the CLI enforces it. */
export const IMAGE_TOOL_TIMEOUT_MS = 5 * 60_000;

/** In-process MCP server giving the agent image generation — whichever model
 *  Settings → Image models routes to (Codex's gpt-image by default) — and a
 *  way to show the images it makes itself. */
export function buildImageToolsServer(
  generate: GenerateImage,
  files: ImageFiles,
  startJob?: StartJob,
) {
  return createSdkMcpServer({
    name: IMAGES_SERVER,
    version: "1.0.0",
    instructions: [
      "Generates images and shows them in the chat. Use generate_image whenever the user asks for a picture, illustration, card, poster, logo, mockup or photo.",
      "Branded ones too: the image model works from the logo itself when you pass it as a reference image, so a logo or brand style is no reason to build the image in HTML or SVG instead. Turn an SVG logo into a PNG first, and put the brand's colours (hex), typeface and style in the prompt. For variants, call it once for each in the same turn.",
      "Build an image yourself (HTML, SVG, a script) only if the user asks for that, wants the logo or text exactly as it is, or a generated one got it wrong. Even then, generate the artwork first and put the exact part on top. Show the finished files with show_images: the user doesn't see an image that is only saved to disk.",
      "You aren't shown generated images, so don't describe them in detail.",
    ].join("\n"),
    tools: [
      buildGenerateImageTool(generate, files, startJob),
      buildShowImagesTool(files),
    ],
    // Explicit, so an MCP_TOOL_TIMEOUT in a workspace .env (a value meant
    // for quick tools) can't cut an image off mid-generation. Just above the
    // backend's own 4-minute bound, which answers with a readable error.
    timeout: IMAGE_TOOL_TIMEOUT_MS,
  });
}

/** The most reference images every provider takes (fal's limit). */
const MAX_REFERENCES = 4;

const text = (t: string) => [{ type: "text" as const, text: t }];

/** The image's name in the thread's background work. */
function imageLabel(name: string): string {
  // No angle brackets: the label goes into the agent's task notification.
  const line = name.trim().split("\n")[0]!.replace(/[<>]/g, "").trim();
  return `Image: ${line.length > 60 ? `${line.slice(0, 59)}…` : line}`;
}

/** Exported separately so tests can drive the handler. With `startJob` (chats)
 *  the tool answers at once and the image is made in the background, so the
 *  user can go on chatting; without it (headless runs, which end with their
 *  reply) the call lasts as long as the image takes. */
export function buildGenerateImageTool(
  generate: GenerateImage,
  files: ImageFiles,
  startJob?: StartJob,
) {
  const make = async (
    req: ImageRequest,
    done: () => void,
    signal?: AbortSignal,
  ): Promise<JobResult> => {
    const result = await generate(req, signal).finally(done);
    if (!result.ok) {
      return {
        ok: false,
        result: `Image generation failed. Tell the user exactly this, in your own reply: ${result.message}`,
        images: [],
      };
    }
    const by = `${IMAGE_SOURCE_LABELS[result.source]}${result.model ? ` (${result.model})` : ""}`;
    return {
      ok: true,
      result: `Generated ${result.images.length} image(s) with ${by}. They are already shown in the chat — don't repeat file paths; one short sentence is enough.`,
      images: result.images,
    };
  };
  return tool(
    "generate_image",
    `Generate one image from a text prompt and show it to the user in the chat. Write a complete, specific prompt: subject, style, composition, lighting, any text to render (quoted exactly). It can work from a logo, photo or style you pass in reference_images. ${
      startJob
        ? "Runs in the background: it returns at once, and you are notified when the image is ready (10–60 seconds); it is shown in the chat then. Images started in the same turn are shown together, once all are done. Don't wait or check for it."
        : "Takes 10–60 seconds."
    }`,
    {
      prompt: z.string().min(1).describe("Full description of the image"),
      title: z
        .string()
        .optional()
        .describe("What the image is, in 2-5 words, shown while it is made"),
      aspect: z
        .enum(["square", "portrait", "landscape"])
        .optional()
        .describe("Shape of the image (default square)"),
      reference_images: z
        .array(z.string())
        .max(MAX_REFERENCES)
        .optional()
        .describe(
          "Paths of image files to work from: a logo to include, a photo, a style to match, an earlier version to change. PNG, JPEG or WebP. Say in the prompt what each one is for. Files from the workspace, your scratchpad or this chat are used at once; others need the user's OK.",
        ),
    },
    async ({ prompt, title, aspect, reference_images }) => {
      let references: ReturnType<ImageFiles["references"]>;
      try {
        references = files.references(reference_images ?? []);
      } catch (e) {
        return { content: text((e as Error).message), isError: true };
      }
      const req = {
        prompt,
        ...(aspect ? { aspect } : {}),
        ...(references.paths.length ? { references: references.paths } : {}),
      };
      if (startJob) {
        startJob({
          label: imageLabel(title || prompt),
          run: (signal) => make(req, references.release, signal),
        });
        return {
          content: text(
            `Started: the image is being made in the background. Tell the user in a few words that you're on it, then carry on or end your reply. You'll be notified when it's ready.\n${IMAGE_STARTED}`,
          ),
        };
      }
      const { ok, result, images } = await make(req, references.release);
      return ok
        ? { content: [...text(result), ...text(formatImageMarker(images))] }
        : { content: text(result), isError: true };
    },
  );
}

/** Puts image files the agent already has in the chat, where generated ones
 *  go. Exported for tests, like buildGenerateImageTool. */
export function buildShowImagesTool(files: ImageFiles) {
  return tool(
    "show_images",
    "Show image files to the user in the chat, where they can view and download them. For images that already exist: found for the user, edited, or composed because something had to be exact. To make a picture, use generate_image, which shows its own. Pass a set in one call so it appears together, finished versions only.",
    {
      paths: z
        .array(z.string())
        .min(1)
        .max(12)
        .describe(
          "Image files (PNG, JPEG, WebP or GIF). Files from the workspace or your scratchpad are used at once; others need the user's OK",
        ),
    },
    async ({ paths }) => {
      try {
        const images = files.keep(paths);
        return {
          content: [
            ...text(
              `${images.length} image(s) are now shown in the chat. Don't repeat them in your reply.`,
            ),
            ...text(formatImageMarker(images)),
          ],
        };
      } catch (e) {
        return { content: text((e as Error).message), isError: true };
      }
    },
  );
}
