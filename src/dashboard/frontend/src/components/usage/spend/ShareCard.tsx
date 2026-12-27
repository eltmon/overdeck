/**
 * The Usage share card (PAN-6056 D-4): a 1200×630 image drawn with Canvas 2D
 * (no new dependency) of the period's API-price cost, tokens, top model, a
 * daily tokens strip and sessions. "Copy image" puts the PNG on the clipboard,
 * or downloads it where ClipboardItem is missing. "Share on X" opens a post
 * draft on click only; nothing is posted automatically.
 */
import { Copy, Share2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { useMoneyFormat } from '../../../lib/displayCurrency';
import { formatTokenCount, PERIOD_PHRASE } from '../format';
import type { UsageSpendAnswer } from '../usageTypes';

const WIDTH = 1200;
const HEIGHT = 630;

function cssColor(name: string, fallback: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return value || fallback;
}

/** The post text: period, API-price cost, tokens and top model. */
export function shareText(data: UsageSpendAnswer, cost: string): string {
  const top = data.breakdowns.model[0]?.model;
  return `My Overdeck usage, ${PERIOD_PHRASE[data.period]}: ${cost} at API prices across ${formatTokenCount(data.totals.tokens.processed)} tokens`
    + `${top ? `, mostly ${top}` : ''}.`;
}

export function shareIntentUrl(text: string): string {
  return `https://x.com/intent/post?text=${encodeURIComponent(text)}`;
}

function draw(canvas: HTMLCanvasElement, data: UsageSpendAnswer, cost: string): void {
  const context = canvas.getContext('2d');
  if (!context || typeof context.fillRect !== 'function') return;
  const foreground = cssColor('--foreground', 'black');
  const muted = cssColor('--muted-foreground', 'gray');
  context.fillStyle = cssColor('--card', 'white');
  context.fillRect(0, 0, WIDTH, HEIGHT);
  context.fillStyle = muted;
  context.font = '28px sans-serif';
  context.fillText(`Overdeck usage · ${PERIOD_PHRASE[data.period]}`, 64, 96);
  context.fillStyle = foreground;
  context.font = '600 96px sans-serif';
  context.fillText(cost, 64, 210);
  context.font = '28px sans-serif';
  context.fillStyle = muted;
  context.fillText('API-price equivalent', 64, 252);
  const facts: Array<[string, string]> = [
    ['Tokens', formatTokenCount(data.totals.tokens.processed)],
    ['Top model', data.breakdowns.model[0]?.model ?? '—'],
    ['Sessions', data.totals.sessions.toLocaleString()],
  ];
  facts.forEach(([label, value], index) => {
    const x = 64 + index * 360;
    context.fillStyle = muted;
    context.font = '24px sans-serif';
    context.fillText(label, x, 330);
    context.fillStyle = foreground;
    context.font = '36px monospace';
    context.fillText(value, x, 376);
  });
  const days = data.series.map((bucket) => bucket.total.tokens);
  const max = Math.max(...days, 1);
  const barWidth = (WIDTH - 128) / Math.max(days.length, 1);
  context.fillStyle = foreground;
  days.forEach((tokens, index) => {
    const height = (tokens / max) * 150;
    context.fillRect(64 + index * barWidth, 560 - height, Math.max(barWidth - 4, 1), height);
  });
}

function download(blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'overdeck-usage.png';
  link.click();
  URL.revokeObjectURL(url);
}

function toBlob(canvas: HTMLCanvasElement): Promise<Blob | null> {
  if (typeof canvas.toBlob !== 'function') return Promise.resolve(null);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

export function ShareCard({ data }: { data: UsageSpendAnswer }) {
  const { formatCost } = useMoneyFormat();
  const canvas = useRef<HTMLCanvasElement>(null);
  const [note, setNote] = useState<string | null>(null);
  const cost = formatCost(data.totals.cost);

  useEffect(() => {
    if (canvas.current) draw(canvas.current, data, cost);
  }, [data, cost]);

  const copy = async () => {
    const blob = canvas.current ? await toBlob(canvas.current) : null;
    if (!blob) {
      setNote('Could not draw the image');
      return;
    }
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write) {
      download(blob);
      setNote('Downloaded overdeck-usage.png');
      return;
    }
    const copied = await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]).then(() => true, () => false);
    if (copied) {
      setNote('Image copied');
      return;
    }
    download(blob);
    setNote('Downloaded overdeck-usage.png');
  };

  return (
    <section className="flex flex-col gap-2 rounded-md border border-border bg-card p-3" data-testid="usage-share-card">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="text-sm font-medium">Share</h2>
        {note && <span className="text-xs text-muted-foreground" role="status">{note}</span>}
        <span className="ml-auto flex gap-2">
          <button type="button" className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent" onClick={() => void copy()}>
            <Copy className="h-3.5 w-3.5" aria-hidden />Copy image
          </button>
          <button
            type="button"
            className="inline-flex items-center gap-1.5 rounded-md border border-border px-2 py-1 text-xs hover:bg-accent"
            onClick={() => window.open(shareIntentUrl(shareText(data, cost)), '_blank', 'noopener,noreferrer')}
          >
            <Share2 className="h-3.5 w-3.5" aria-hidden />Share on X
          </button>
        </span>
      </div>
      <canvas ref={canvas} width={WIDTH} height={HEIGHT} className="w-full max-w-xl rounded-md border border-border" aria-label="Usage share card" role="img" />
    </section>
  );
}
