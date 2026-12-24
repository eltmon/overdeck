import { useEffect, useState, type MouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { create } from 'zustand';
import { ChevronLeft, ChevronRight, X } from 'lucide-react';

import { useChannelMediaSrc } from '../../lib/useChannelMediaSrc';

/**
 * PAN-4493: a single shared full-size viewer for a pasted/sent image. Opened
 * from the composer thumbnail or a sent-message attachment via
 * `openImageLightbox(src, alt)`; one host is mounted at the app root so the
 * lightbox outlives whatever opened it. PAN-7375: `openImageGallery` opens it on
 * one of several pictures, and the arrow keys move between them.
 */

export interface LightboxImage {
  src: string;
  alt: string;
}

interface ImageLightboxStore {
  /** The image on screen: `images[index]`. */
  image: LightboxImage | null;
  images: readonly LightboxImage[];
  index: number;
  open: (src: string, alt: string) => void;
  openGallery: (images: readonly LightboxImage[], index: number) => void;
  /** Moves by `delta` pictures and stops at the ends. */
  step: (delta: number) => void;
  close: () => void;
}

export const useImageLightboxStore = create<ImageLightboxStore>((set, get) => ({
  image: null,
  images: [],
  index: 0,
  open: (src, alt) => get().openGallery([{ src, alt }], 0),
  openGallery: (images, index) => set({ image: images[index] ?? null, images, index }),
  step: (delta) => set(({ images, index }) => {
    const next = Math.min(images.length - 1, Math.max(0, index + delta));
    return images[next] ? { image: images[next], index: next } : {};
  }),
  close: () => set({ image: null, images: [], index: 0 }),
}));

export function openImageLightbox(src: string, alt: string): void {
  useImageLightboxStore.getState().open(src, alt);
}

export function openImageGallery(images: readonly LightboxImage[], index: number): void {
  useImageLightboxStore.getState().openGallery(images, index);
}

function LightboxPicture({ image }: { image: LightboxImage }) {
  // PAN-4834 CP-2: in the phone app a machine image loads through the channel.
  const src = useChannelMediaSrc(image.src);
  const [failed, setFailed] = useState(false);
  if (failed) return <p role="alert" className="text-sm text-white/80">This picture could not be loaded.</p>;
  return (
    <img
      src={src}
      alt={image.alt}
      className="max-h-full max-w-full object-contain shadow-2xl"
      onClick={(e) => e.stopPropagation()}
      onError={() => setFailed(true)}
    />
  );
}

function StepButton({ label, delta, atEnd }: { label: string; delta: 1 | -1; atEnd: boolean }) {
  const step = useImageLightboxStore((s) => s.step);
  const Icon = delta < 0 ? ChevronLeft : ChevronRight;
  const onClick = (e: MouseEvent) => {
    // The backdrop closes on a click, also at the ends.
    e.stopPropagation();
    step(delta);
  };
  return (
    <button
      type="button"
      aria-label={label}
      aria-disabled={atEnd}
      onClick={onClick}
      className={`absolute top-1/2 z-10 -translate-y-1/2 p-2 ${delta < 0 ? 'left-2' : 'right-2'} ${atEnd ? 'cursor-default text-white/20' : 'text-white/80 hover:text-white'}`}
    >
      <Icon size={32} />
    </button>
  );
}

export function ImageLightboxHost() {
  const image = useImageLightboxStore((s) => s.image);
  const count = useImageLightboxStore((s) => s.images.length);
  const index = useImageLightboxStore((s) => s.index);
  const step = useImageLightboxStore((s) => s.step);
  const close = useImageLightboxStore((s) => s.close);
  const isOpen = image !== null;

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close();
      if (count > 1 && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        step(e.key === 'ArrowLeft' ? -1 : 1);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [isOpen, count, step, close]);

  if (!image) return null;

  // In the body: the Broadsheet theme clears the background of every direct child of #root.
  return createPortal(
    <div
      data-testid="image-lightbox"
      role="dialog"
      aria-modal="true"
      aria-label={image.alt}
      className="fixed inset-0 z-[100] flex items-center justify-center bg-black/80 p-6"
      onClick={close}
    >
      <button type="button" aria-label="Close" onClick={close} className="absolute right-4 top-4 z-10 text-white/80 hover:text-white">
        <X size={24} />
      </button>
      {/* A new picture starts without the failure of the one before. */}
      <LightboxPicture key={`${index} ${image.src}`} image={image} />
      {count > 1 && (
        <>
          <StepButton label="Previous picture" delta={-1} atEnd={index === 0} />
          <StepButton label="Next picture" delta={1} atEnd={index === count - 1} />
          <span aria-live="polite" className="absolute bottom-4 left-1/2 -translate-x-1/2 rounded bg-black/60 px-2 py-0.5 text-sm tabular-nums text-white/80">
            {index + 1} / {count}
          </span>
        </>
      )}
    </div>,
    document.body,
  );
}
