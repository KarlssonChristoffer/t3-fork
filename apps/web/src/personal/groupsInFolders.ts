import { threadGroups } from "@t3tools/client-runtime/state/thread-groups";
import type { ThreadGroup } from "@t3tools/contracts/orchestrationV2";

type Listed = {
  readonly group?: ThreadGroup | null | undefined;
  readonly createdAt: string;
};

/**
 * A folder's threads, each group kept together where its newest thread sorts. Inside a group the
 * oldest thread is first, so the thread that started the others stands above them.
 */
export function folderBlocks<T extends Listed>(threads: readonly T[]): T[][] {
  const groups = threadGroups(threads);
  return threads.flatMap((thread) => {
    if (!thread.group) return [[thread]];
    const members = groups.get(thread.group.id);
    if (!members) return [];
    groups.delete(thread.group.id);
    return [members.toSorted((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt))];
  });
}

/**
 * The rows an open folder lists before "Show more". A group counts as one row and is never cut in
 * two. The block that holds the open thread is always listed.
 */
export function previewBlocks<T>(blocks: T[][], count: number, isOpen: (thread: T) => boolean) {
  return blocks.filter((block, index) => index < count || block.some(isOpen)).flat();
}
