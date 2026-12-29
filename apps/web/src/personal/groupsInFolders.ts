import { adjacentGroupMembers } from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";

/**
 * The rows an open project folder lists before "Show more". A thread group counts as one row and is
 * never cut in two. The block that holds the open thread is always listed.
 */
export function previewFolderThreads<T extends { readonly group?: ThreadGroup | null | undefined }>(
  threads: readonly T[],
  count: number,
  isOpen: (thread: T) => boolean,
): T[] {
  const blocks: T[][] = [];
  for (const thread of adjacentGroupMembers(threads)) {
    const last = blocks.at(-1);
    if (last && thread.group && last[0]!.group?.id === thread.group.id) last.push(thread);
    else blocks.push([thread]);
  }
  return blocks.filter((block, index) => index < count || block.some(isOpen)).flat();
}
