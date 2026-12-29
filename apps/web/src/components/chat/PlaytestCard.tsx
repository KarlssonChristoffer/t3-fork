import { feedbackKinds, playtestCitation } from "@t3tools/client-runtime/playtest";
import type { MessageId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useGT, useMessages } from "gt-react";
import { PlayIcon } from "lucide-react";
import {
  findAssistantCitationSourceAnchor,
  voiceCitationAnchor,
} from "~/lib/assistantTextSelection";
import { Button } from "../ui/button";
import type { TimelineRowSharedState } from "./timelineRowContext";

export function PlaytestCard({
  heading,
  thread,
  messageId,
  onCite,
  onPlay,
}: {
  heading: string;
  thread: ScopedThreadRef;
  messageId: MessageId;
  onCite: NonNullable<TimelineRowSharedState["onCiteAssistantText"]>;
  onPlay: (() => void) | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <section className="my-2 w-fit max-w-full rounded-xl border bg-card p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <strong className="break-all font-mono text-sm">{heading}</strong>
        {onPlay ? (
          <Button size="sm" type="button" onClick={() => onPlay()}>
            <PlayIcon />
            {gt`Play latest`}
          </Button>
        ) : (
          <span className="text-xs text-muted-foreground">{gt`Play latest build action unavailable`}</span>
        )}
      </div>
      <div className="mt-2 flex flex-wrap gap-1">
        {feedbackKinds.map(({ icon, label }) => (
          <Button
            key={icon}
            type="button"
            size="sm"
            variant="ghost"
            title={gt`Dictate feedback about this build`}
            onClick={(event) => {
              const citation = playtestCitation(thread, messageId, heading, m(label));
              const anchor = findAssistantCitationSourceAnchor(
                event.currentTarget.ownerDocument,
                citation,
              );
              if (!anchor) return;
              const bounds = anchor.source.getBoundingClientRect();
              const button = event.currentTarget.getBoundingClientRect();
              onCite(
                citation,
                voiceCitationAnchor({
                  ...anchor,
                  clickedAt: {
                    x: button.left + button.width / 2 - bounds.left,
                    y: button.top + button.height / 2 - bounds.top,
                  },
                }),
              );
            }}
          >
            <span aria-hidden="true">{icon}</span>
            {m(label)}
          </Button>
        ))}
      </div>
    </section>
  );
}
