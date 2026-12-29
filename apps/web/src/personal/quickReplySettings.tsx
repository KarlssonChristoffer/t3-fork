// oxlint-disable t3code/no-untranslated-copy -- new catalog entries would conflict with upstream on every merge
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { createModelSelection, pickModelSelection } from "@t3tools/shared/model";

import { ProviderModelPicker } from "../components/chat/ProviderModelPicker";
import { TraitsPicker } from "../components/chat/TraitsPicker";
import {
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
  SettingResetButton,
  SettingsRow,
} from "../components/settings/settingsLayout";
import { Switch } from "../components/ui/switch";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { mergeEnvironmentSettings, useClientSettings } from "../hooks/useSettings";
import { getCustomModelOptionsByInstance } from "../modelSelection";
import { providerInstanceEntriesFor } from "../providerInstances";
import {
  type EnvironmentPresentation,
  useEnvironmentProvidersIgnoringCheckedAt,
  useEnvironments,
} from "../state/environments";
import { EMPTY_SERVER_PROVIDERS } from "../state/server";
import { DEFAULT_SETTINGS, SETTINGS_KEY } from "./quickReplies";
import { QuickReplySettings } from "./quickReplies.logic";

const SAME = "Same as the thread";

function ModelRow(props: {
  readonly environment: EnvironmentPresentation;
  readonly named: boolean;
  readonly selection: ModelSelection | undefined;
  readonly onChange: (selection: ModelSelection | undefined) => void;
}) {
  const { environment, selection, onChange } = props;
  const clientSettings = useClientSettings();
  const config = environment.serverConfig;
  const providers =
    useEnvironmentProvidersIgnoringCheckedAt().get(environment.environmentId) ??
    EMPTY_SERVER_PROVIDERS;
  if (config === null || config.environment.capabilities.sideChats !== true) return null;
  const settings = mergeEnvironmentSettings(config.settings, clientSettings);
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const options = getCustomModelOptionsByInstance(
    settings,
    providers,
    selection?.instanceId,
    selection?.model,
  );
  const shown = entries.find((entry) =>
    selection ? entry.instanceId === selection.instanceId : entry.enabled && entry.isAvailable,
  );
  const instanceId = selection?.instanceId ?? shown?.instanceId;
  if (instanceId === undefined) return null;
  const title = props.named ? `Quick reply model on ${environment.label}` : "Quick reply model";
  return (
    <SettingsRow
      devicePreference
      title={title}
      description="Writes the quick replies. The working agent keeps its own model."
      status={
        selection && !(shown?.enabled && shown.isAvailable)
          ? "This provider is off or no longer there. Pick another model."
          : null
      }
      resetAction={
        selection ? (
          <SettingResetButton
            ariaLabel={`Reset ${title} to the thread's model`}
            onClick={() => onChange(undefined)}
          />
        ) : null
      }
      control={
        <div className="flex min-w-0 flex-wrap items-center justify-end gap-1.5">
          <ProviderModelPicker
            environmentId={environment.environmentId}
            activeInstanceId={instanceId}
            model={selection?.model ?? options.get(instanceId)?.[0]?.slug ?? ""}
            lockedProvider={null}
            instanceEntries={entries}
            modelOptionsByInstance={options}
            isComposerOwned={false}
            triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
            settingLabel={title}
            {...(selection ? {} : { triggerLabel: SAME })}
            onInstanceModelChange={(nextInstanceId, model) =>
              onChange(pickModelSelection(selection ?? null, nextInstanceId, model))
            }
          />
          {selection && shown ? (
            <TraitsPicker
              provider={shown.driverKind}
              models={shown.models}
              model={selection.model}
              modelOptions={selection.options ?? []}
              allowPromptInjectedEffort={false}
              triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
              onModelOptionsChange={(next) =>
                onChange(createModelSelection(selection.instanceId, selection.model, next))
              }
            />
          ) : null}
        </div>
      }
    />
  );
}

/** Under Settings → Chat → Follow-ups. */
export function QuickReplySettingsRows() {
  const [settings, setSettings] = useLocalStorage(
    SETTINGS_KEY,
    DEFAULT_SETTINGS,
    QuickReplySettings,
  );
  const environments = useEnvironments().environments.filter(
    (environment) => environment.serverConfig !== null,
  );
  const setModel = (environmentId: EnvironmentId, selection: ModelSelection | undefined) =>
    setSettings((current) => {
      const { [environmentId]: _previous, ...others } = current.models;
      return {
        ...current,
        models: selection === undefined ? others : { ...others, [environmentId]: selection },
      };
    });
  return (
    <>
      <SettingsRow
        devicePreference
        title="Quick replies while working"
        description="Messages you send while the agent works also get a short reply from a separate side chat. It reads the thread, so each one costs an extra model call."
        control={
          <Switch
            checked={settings.enabled}
            onCheckedChange={(enabled) => setSettings((current) => ({ ...current, enabled }))}
            aria-label="Quick replies while working"
          />
        }
      />
      {settings.enabled
        ? environments.map((environment) => (
            <ModelRow
              key={environment.environmentId}
              environment={environment}
              named={environments.length > 1}
              selection={settings.models[environment.environmentId]}
              onChange={(selection) => setModel(environment.environmentId, selection)}
            />
          ))
        : null}
    </>
  );
}
