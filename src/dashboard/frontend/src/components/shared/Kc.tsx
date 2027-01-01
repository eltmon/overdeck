import type { ReactNode } from 'react';

/** A small keycap inside a button or a hint ("S", "→"). */
export function Kc({ children }: { children: ReactNode }) {
  return <span className="keycap ml-1 !px-1 !text-[10.5px] leading-4 text-muted-foreground">{children}</span>;
}
