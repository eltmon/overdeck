import { useContext, useState } from 'react';
import { Image } from 'lucide-react';
import { useChannelMediaSrc } from '../../../lib/useChannelMediaSrc';
import type { ToolPicture, WorkLogEntry } from '../chat-types';
import { openImageGallery, type LightboxImage } from '../ImageLightbox';
import { ToolBodyLoaderContext } from './toolBodyLoader';

// ─── Pictures an agent looked at (PAN-7375) ──────────────────────────────────
//
// A tool row names the pictures of its result (`entry.pictures`) without their
// data. The browser asks for a picture only after a click on the sign, or when
// the row is open and shows its previews.

/** The file name the tool was given, else the tool's name. */
function altOf(entry: WorkLogEntry): string {
  const path = entry.toolInput?.file_path ?? entry.toolInput?.path;
  const name = typeof path === 'string' ? path.split(/[\\/]/).pop() : undefined;
  return name || (entry.toolTitle ?? entry.label);
}

/** The row's pictures as the lightbox takes them; none where the view has no picture route. */
export function useToolPictures(entry: WorkLogEntry): LightboxImage[] {
  const loader = useContext(ToolBodyLoaderContext);
  if (!loader || !entry.pictures) return [];
  const alt = altOf(entry);
  return entry.pictures.map((_picture, index) => ({ src: loader.pictureUrl(entry.id, index, entry.sequence), alt }));
}

function signText([first, ...others]: readonly ToolPicture[]): string {
  if (others.length > 0) return `${others.length + 1} pictures`;
  return first?.width && first.height ? `${first.width} × ${first.height}` : '';
}

/** The picture button of a tool row. It opens the lightbox and leaves the row as it is. */
export function ToolPictureSign({ pictures, images }: { pictures: readonly ToolPicture[]; images: readonly LightboxImage[] }) {
  const text = signText(pictures);
  const label = pictures.length === 1 ? 'View picture' : `View ${pictures.length} pictures`;
  const content = (
    <>
      <Image size={12} aria-hidden="true" />
      {text}
    </>
  );
  const className = 'inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground';
  if (images.length === 0) return <span className={className}>{content}</span>;
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`${className} cursor-zoom-in transition-colors hover:text-foreground`}
      onClick={(event) => {
        event.stopPropagation();
        openImageGallery(images, 0);
      }}
    >
      {content}
    </button>
  );
}

function ToolPicturePreview({ image, onOpen }: { image: LightboxImage; onOpen: () => void }) {
  const src = useChannelMediaSrc(image.src);
  const [failed, setFailed] = useState(false);
  return (
    // A fixed size: the box must not grow when the picture arrives, or rows of the virtual list overlap (PAN-4497).
    <button
      type="button"
      title={`View ${image.alt}`}
      className="flex h-40 w-60 max-w-full cursor-zoom-in items-center justify-center overflow-hidden rounded border border-border bg-muted p-0 text-xs text-muted-foreground"
      onClick={onOpen}
    >
      {failed
        ? 'Could not load the picture.'
        : <img src={src} alt={image.alt} className="h-full w-full object-contain" onError={() => setFailed(true)} />}
    </button>
  );
}

/** The previews of an opened tool row. */
export function ToolPicturePreviews({ images }: { images: readonly LightboxImage[] }) {
  if (images.length === 0) return null;
  return (
    <div className="mb-1 ml-[18px] mt-0.5 flex flex-wrap gap-1.5" data-testid="tool-picture-previews">
      {images.map((image, index) => (
        <ToolPicturePreview key={image.src} image={image} onOpen={() => openImageGallery(images, index)} />
      ))}
    </div>
  );
}
