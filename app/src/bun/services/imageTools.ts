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
 *  Settings → Image models routes to (Codex's gpt-image by default). */
export function buildImageToolsServer(
  generate: GenerateImage,
  startJob?: StartJob,
) {
  return createSdkMcpServer({
    name: IMAGES_SERVER,
    version: "1.0.0",
    instructions:
      "Generates images and shows them in the chat. Use generate_image whenever the user asks you to create, draw, design or render a picture, illustration, logo, mockup or photo. You can't see the result, so don't describe it in detail.",
    tools: [buildGenerateImageTool(generate, startJob)],
    // Explicit, so an MCP_TOOL_TIMEOUT in a workspace .env (a value meant
    // for quick tools) can't cut an image off mid-generation. Just above the
    // backend's own 4-minute bound, which answers with a readable error.
    timeout: IMAGE_TOOL_TIMEOUT_MS,
  });
}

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
  startJob?: StartJob,
) {
  const make = async (
    req: ImageRequest,
    signal?: AbortSignal,
  ): Promise<JobResult> => {
    const result = await generate(req, signal);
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
    `Generate one image from a text prompt and show it to the user in the chat. Write a complete, specific prompt: subject, style, composition, lighting, any text to render (quoted exactly). ${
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
    },
    async ({ prompt, title, aspect }) => {
      const req = { prompt, ...(aspect ? { aspect } : {}) };
      const text = (t: string) => [{ type: "text" as const, text: t }];
      if (startJob) {
        startJob({
          label: imageLabel(title || prompt),
          run: (signal) => make(req, signal),
        });
        return {
          content: text(
            `Started: the image is being made in the background. Tell the user in a few words that you're on it, then carry on or end your reply. You'll be notified when it's ready.\n${IMAGE_STARTED}`,
          ),
        };
      }
      const { ok, result, images } = await make(req);
      return ok
        ? { content: [...text(result), ...text(formatImageMarker(images))] }
        : { content: text(result), isError: true };
    },
  );
}
