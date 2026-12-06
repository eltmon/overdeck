import { useMutation, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { toast } from 'sonner';

/**
 * PAN-5688: optimistic write for one project-settings control.
 *
 * The clicked value goes into the React Query cache before the POST is sent, so
 * the control (and every other reader of the same query key, such as the
 * collapsed summary) shows it at once. A failed POST restores the previous
 * cache value and shows an error toast; a confirmed POST stores the server's
 * value without a refetch.
 */
export function useOptimisticProjectSetting<TData, TNext, TResult>(options: {
  queryKey: QueryKey;
  mutationFn: (next: TNext) => Promise<TResult>;
  /** The cache value to show while the write is pending. */
  optimistic: (previous: TData | undefined, next: TNext) => TData;
  /** Runs with the confirmed server result; defaults to setQueryData(queryKey, result). */
  onConfirmed?: (result: TResult) => void | Promise<void>;
  /** Toast prefix, e.g. 'Failed to save the auto-merge default'. */
  errorLabel: string;
}) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: options.mutationFn,
    onMutate: async (next: TNext) => {
      await queryClient.cancelQueries({ queryKey: options.queryKey });
      const previous = queryClient.getQueryData<TData>(options.queryKey);
      queryClient.setQueryData<TData>(options.queryKey, options.optimistic(previous, next));
      return { previous };
    },
    onError: (error, _next, context) => {
      queryClient.setQueryData(options.queryKey, context?.previous);
      toast.error(`${options.errorLabel}: ${error instanceof Error ? error.message : String(error)}`);
    },
    onSuccess: async (result) => {
      if (options.onConfirmed) await options.onConfirmed(result);
      else {
        await queryClient.cancelQueries({ queryKey: options.queryKey });
        queryClient.setQueryData(options.queryKey, result);
      }
    },
  });
}
