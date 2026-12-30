import { useEffect, useState } from "react";
import { ChevronLeft, ChevronRight, ImageOff, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { api } from "../rpc";
import { type ImageItem, useStore } from "../store";

/** Images the agent made, together in one block: a lone one at reading size,
 *  several as a grid of thumbnails. A click opens the viewer. */
export function ImageGallery({ images }: { images: ImageItem[] }) {
  const alone = images.length === 1;
  return (
    <div
      className={cn(
        "max-w-[min(90%,32rem)]",
        alone && "w-fit",
        !alone && "grid grid-cols-3 gap-2",
        // Two and four make even rows of two, no wider than two thumbnails.
        (images.length === 2 || images.length === 4) && "max-w-84 grid-cols-2",
      )}
    >
      {images.map((image, i) => (
        <button
          type="button"
          key={image.path}
          className={cn(
            "overflow-hidden rounded-xl border border-border bg-muted/40 transition-[border-color] duration-150 hover:border-brand/40",
            !alone && "aspect-square",
          )}
          aria-label={
            alone ? "View image" : `View image ${i + 1} of ${images.length}`
          }
          onClick={() => useStore.getState().openImages(images, i)}
        >
          <ChatImage
            image={image}
            className={
              alone ? "max-h-[24rem] w-auto" : "size-full object-cover"
            }
            placeholderClassName={alone ? "size-64" : "size-full"}
          />
        </button>
      ))}
    </div>
  );
}

/** One generated image, loaded from the loopback server; if that fails, once
 *  more as inline bytes. */
function ChatImage({
  image,
  className,
  placeholderClassName,
}: {
  image: ImageItem;
  className: string;
  placeholderClassName: string;
}) {
  const { path, name } = image;
  const [src, setSrc] = useState<string | null>(null);
  const [inlined, setInlined] = useState(false);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    let live = true;
    setSrc(null);
    setInlined(false);
    setMissing(false);
    void api.readChatImage(path).then((res) => {
      if (!live) return;
      const next = res.url ?? res.dataUrl;
      if (next) setSrc(next);
      else setMissing(true);
    });
    return () => {
      live = false;
    };
  }, [path]);

  /** The loopback URL didn't load (webview policy, server gone). */
  const fallBackToInline = () => {
    if (inlined) return setMissing(true);
    setInlined(true);
    void api
      .readChatImage(path, true)
      .then((res) => (res.dataUrl ? setSrc(res.dataUrl) : setMissing(true)));
  };

  if (src && !missing)
    return (
      <img
        src={src}
        alt={name}
        decoding="async"
        onError={fallBackToInline}
        className={cn("block", className)}
      />
    );
  return (
    <span
      className={cn(
        "flex flex-col items-center justify-center gap-2 p-3 text-xs text-muted-foreground",
        placeholderClassName,
      )}
    >
      {missing ? (
        <>
          <ImageOff size={16} aria-hidden />
          No longer available
        </>
      ) : (
        <Loader2 size={18} aria-hidden className="animate-spin" />
      )}
    </span>
  );
}

/** The viewer over the whole window: page through a gallery, save or open the
 *  original. */
export function ImageViewer() {
  const viewed = useStore((s) => s.viewedImages);
  if (!viewed) return null;
  return <Viewer images={viewed.images} start={viewed.index} />;
}

function Viewer({ images, start }: { images: ImageItem[]; start: number }) {
  const [index, setIndex] = useState(start);
  /** What became of Save, for the image it was pressed on. */
  const [saved, setSaved] = useState<{ path: string; note: string } | null>(
    null,
  );
  const image = images[index]!;
  const step = (by: number) =>
    setIndex((i) => (i + by + images.length) % images.length);

  const save = async () => {
    const res = await api.saveChatImage(image.path);
    const note = res.savedPath
      ? `Saved to ${res.savedPath.split("/").slice(-2).join("/")}`
      : res.error;
    if (note) setSaved({ path: image.path, note });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) useStore.getState().closeImages();
      }}
    >
      <DialogContent
        className="flex h-[min(90vh,60rem)] w-[min(92vw,72rem)] flex-col gap-3 sm:max-w-none"
        onKeyDown={(e) => {
          if (images.length < 2) return;
          if (e.key === "ArrowLeft") step(-1);
          else if (e.key === "ArrowRight") step(1);
          else return;
          e.preventDefault();
        }}
      >
        <DialogTitle className="pr-10 text-sm font-medium">
          {images.length > 1
            ? `Image ${index + 1} of ${images.length}`
            : "Image"}
        </DialogTitle>
        <div className="relative flex min-h-0 flex-1 items-center justify-center">
          <ChatImage
            key={image.path}
            image={image}
            className="max-h-full max-w-full rounded-lg object-contain"
            placeholderClassName="size-64"
          />
          {images.length > 1 && (
            <>
              <Button
                variant="secondary"
                size="icon"
                className="absolute left-0 rounded-full"
                aria-label="Previous image"
                onClick={() => step(-1)}
              >
                <ChevronLeft />
              </Button>
              <Button
                variant="secondary"
                size="icon"
                className="absolute right-0 rounded-full"
                aria-label="Next image"
                onClick={() => step(1)}
              >
                <ChevronRight />
              </Button>
            </>
          )}
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" onClick={() => void save()}>
            Save…
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void api.openChatImage(image.path)}
          >
            Open in Preview
          </Button>
          {saved?.path === image.path && (
            <span
              role="status"
              className="truncate text-xs text-muted-foreground"
            >
              {saved.note}
            </span>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
