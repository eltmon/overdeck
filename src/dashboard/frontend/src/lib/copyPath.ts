import { toast } from 'sonner';

/** Copies a path or a short text and says so in a toast. A page on plain http, such as a phone on the LAN, has no clipboard. */
export async function copyPath(value: string, name = 'path'): Promise<void> {
  if (!navigator.clipboard) {
    toast.error(`Your browser doesn't let this page copy. Select the ${name} and copy it yourself.`);
    return;
  }
  try {
    await navigator.clipboard.writeText(value);
    toast.success(`Copied ${name}`);
  } catch (error) {
    toast.error(`Failed to copy ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
