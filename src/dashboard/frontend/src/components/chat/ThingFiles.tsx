/**
 * PAN-8318: what the folder of a thing holds: where it is, the names in it and that it is kept on the
 * computer. Only a list; whoever shows it reads it from the server.
 */
import { File, Folder } from 'lucide-react';
import type { ThingFiles as Answer } from '@overdeck/contracts';

/** "On this computer" is wrong where the person looks from another one. */
export const keptLine = (here: boolean) => (here ? 'Kept on this computer' : 'Kept on the computer that Overdeck runs on');

export function ThingFiles({ list }: { list: Answer }) {
  const there = list.state === 'there';
  return (
    <>
      <p className="text-[12px] text-muted-foreground [overflow-wrap:anywhere]">{list.place.join(' › ')}</p>
      {!there && <p className="mt-2 text-[13px]">This folder is not there any more.</p>}
      {there && list.files.length === 0 && <p className="mt-2 text-[13px]">Nothing is in it yet.</p>}
      {there && list.files.length > 0 && (
        <ul className="mt-2 space-y-1.5">
          {list.files.map((file) => {
            const Icon = file.folder ? Folder : File;
            return (
              <li key={file.name} className="flex items-start gap-2 text-[13px]">
                <Icon size={14} aria-hidden className="mt-0.5 shrink-0 text-muted-foreground" />
                <span className="min-w-0 [overflow-wrap:anywhere]">{file.name}</span>
              </li>
            );
          })}
        </ul>
      )}
      {there && list.more > 0 && <p className="mt-1.5 text-[12px] text-muted-foreground">and {list.more} more</p>}
      {there && <p className="mt-3 text-[12px] text-muted-foreground">{keptLine(list.here)}</p>}
    </>
  );
}
