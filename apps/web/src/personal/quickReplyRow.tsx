// oxlint-disable t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
import { useAtomValue } from "@effect/atom-react";
import type { MessageId } from "@t3tools/contracts/baseSchemas";

import { Spinner } from "../components/ui/spinner";
import { markdownProseDirection } from "../textDirection";
import { quickRepliesAtom } from "./quickReplies";

/** Under a message sent while the agent worked. The label keeps it apart from the working agent. */
export function QuickReplyRow({ messageId }: { readonly messageId: MessageId }) {
  const reply = useAtomValue(quickRepliesAtom, (replies) => replies[messageId]);
  if (reply === undefined) return null;
  return (
    <div
      className="mt-2 flex w-full flex-col gap-1 border-s-2 border-border ps-3 text-sm"
      data-quick-reply={reply.status}
      role="status"
    >
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        {reply.status === "pending" ? <Spinner size="xs" /> : null}
        {reply.status === "failed" ? "No quick reply. Your message was still sent." : "Quick reply"}
      </span>
      {reply.status === "done" ? (
        <p className="whitespace-pre-wrap wrap-anywhere" dir={markdownProseDirection(reply.text)}>
          {reply.text}
        </p>
      ) : null}
    </div>
  );
}
