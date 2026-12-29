import { Text, View } from "nitro-ui-renderer";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { useGlobalVoiceInput } from "../voice/voiceSession.ts";
import { useMessages } from "../../i18n/messages.ts";
import { msg } from "gt-i18n";
import { useEffect, useState } from "react";
import {
  feedbackKinds,
  feedbackOwner,
  feedbackVoiceTarget,
  playtestCitation,
} from "@t3tools/client-runtime/playtest";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MessageId } from "@t3tools/contracts/baseSchemas";

export function PlaytestActions(props: {
  thread: ScopedThreadRef;
  play: (() => void) | undefined;
  messageId: MessageId;
  heading: string;
  onQuote: (citation: AssistantCitation) => boolean;
}) {
  const m = useMessages();
  const play = props.play;
  const theme = useTheme();
  const voice = useGlobalVoiceInput();
  const [draft, setDraft] = useState<AssistantCitation | null>(null);
  const owner = feedbackOwner({ ...props.thread, messageId: props.messageId });
  const session = voice.session;
  useEffect(() => {
    session.setOwnerFocused(owner, true);
    return () => {
      session.cancel(owner);
      session.setOwnerFocused(owner, false);
    };
  }, [session, owner]);
  function setTranscript(text: string) {
    setDraft((current) =>
      current ? { ...current, comment: [current.comment, text].join(" ") } : null,
    );
  }
  const recording = voice.ownerKey === owner && voice.isBusy;
  const button = (label: string, onPress: () => void) => (
    <Pressable
      key={label}
      onPress={onPress}
      layout={{ padding: 8 }}
      style={{ background: theme.groupedCard, cornerRadius: 8 }}
    >
      <Text fontSize={14} color={theme.foreground}>
        {label}
      </Text>
    </Pressable>
  );
  return (
    <View layout={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      {draft ? (
        <>
          <Text fontSize={14} color={theme.foreground}>
            {draft.comment}
          </Text>
          {recording ? (
            voice.state.phase === "recording" ? (
              button(m(msg("Stop recording")), () => void voice.stop())
            ) : (
              <Text fontSize={14} color={theme.secondary}>
                {m(msg("Transcribing"))}
              </Text>
            )
          ) : (
            button(m(msg("Save")), () => {
              if (props.onQuote(draft)) setDraft(null);
            })
          )}
          {button(m(msg("Cancel")), () => {
            session.cancel(owner);
            setDraft(null);
          })}
        </>
      ) : (
        <>
          {play && button(m(msg("Play latest")), play)}
          {feedbackKinds.map(({ icon, label }) =>
            button(icon + " " + m(label), () => {
              const citation = playtestCitation(
                props.thread,
                props.messageId,
                props.heading,
                m(label),
              );
              setDraft(citation);
              if (voice.isAvailable && !voice.isBusy)
                void session.start(feedbackVoiceTarget(citation, setTranscript));
            }),
          )}
        </>
      )}
    </View>
  );
}
