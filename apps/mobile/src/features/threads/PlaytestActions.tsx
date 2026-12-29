import { useGlobalVoiceInput } from "../voice-input/VoiceInputProvider";
import { useMessages, msg } from "gt-react-native";
import { Pressable, View } from "react-native";
import { AppText as Text } from "../../components/ui/AppText";
import { createContext, useContext, useEffect, useState } from "react";
import {
  feedbackKinds,
  feedbackOwner,
  feedbackVoiceTarget,
  playtestCitation,
} from "@t3tools/client-runtime/playtest";
import type { AssistantCitation } from "@t3tools/contracts/assistantCitations";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { MessageId } from "@t3tools/contracts/baseSchemas";

export const PlaytestLaunch = createContext<(() => void) | undefined>(undefined);

export function PlaytestActions(props: {
  thread: ScopedThreadRef;
  messageId: MessageId;
  heading: string;
  onQuote: (citation: AssistantCitation) => boolean;
}) {
  const m = useMessages();
  const play = useContext(PlaytestLaunch);
  const voice = useGlobalVoiceInput();
  const [draft, setDraft] = useState<AssistantCitation | null>(null);
  const owner = feedbackOwner({ ...props.thread, messageId: props.messageId });
  const session = voice.session;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- release the microphone when this build leaves the timeline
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
    <Pressable key={label} onPress={onPress} className="rounded-lg bg-muted px-3 py-2">
      <Text className="text-sm text-foreground">{label}</Text>
    </Pressable>
  );
  return (
    <View className="my-2 flex-row flex-wrap items-center gap-2">
      {draft ? (
        <>
          <Text className="text-sm text-foreground">{draft.comment}</Text>
          {recording ? (
            voice.state.phase === "recording" ? (
              button(m(msg("Stop recording")), () => void voice.stop())
            ) : (
              <Text>{m(msg("Transcribing"))}</Text>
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
