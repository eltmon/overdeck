/**
 * Settings → Security → Folders outside your projects (PAN-7858): the folders whose
 * files Overdeck may show without asking. A folder is added only in the message of a
 * file (OutsideFileNotice); here it is listed and removed.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { settingsPlaceLabel } from '@overdeck/contracts';
import { fetchOutsideFolders, removeOutsideFolder } from '../../explorer/outside/outsideFiles';
import { settingsPlaceProps } from '../settingsPlace';

const QUERY_KEY = ['outside-folders'];

export function OutsideFoldersPanel() {
  const queryClient = useQueryClient();
  const { data: folders, error: loadError } = useQuery({ queryKey: QUERY_KEY, queryFn: fetchOutsideFolders });
  const remove = useMutation({
    mutationFn: removeOutsideFolder,
    onSuccess: (left) => queryClient.setQueryData(QUERY_KEY, left),
  });
  const error = remove.error ?? loadError;
  return (
    <div {...settingsPlaceProps('security-outside-folders')} className="mt-6 scroll-mt-4 px-4">
      <h3 className="text-sm font-medium text-foreground">{settingsPlaceLabel('security-outside-folders')}</h3>
      <p className="mt-0.5 text-xs text-muted-foreground">
        Overdeck shows the files in these folders without asking, read only. Files that can hold keys or passwords
        stay closed.
      </p>
      {folders?.length === 0 ? <p className="mt-3 text-sm text-muted-foreground">No folder is allowed.</p> : null}
      {folders && folders.length > 0 ? (
        <ul className="mt-2 divide-y divide-border">
          {folders.map((folder) => (
            <li key={folder.path} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2">
              <span className="min-w-0 flex-1 break-all font-mono text-xs text-foreground">{folder.path}</span>
              <span className="text-xs text-muted-foreground">Allowed {new Date(folder.allowedAt).toLocaleDateString()}</span>
              <button
                type="button"
                aria-label={`Remove ${folder.path}`}
                disabled={remove.isPending}
                onClick={() => remove.mutate(folder.path)}
                className="min-h-11 rounded-md border border-border bg-background px-3 text-xs text-foreground hover:bg-accent disabled:opacity-50 sm:min-h-8"
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {error ? <p role="alert" className="mt-2 text-xs text-destructive">{error.message}</p> : null}
    </div>
  );
}
