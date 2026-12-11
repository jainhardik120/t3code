/* oxlint-disable t3code/no-untranslated-copy -- Self-hosted screens ship in English only. */
import { useAtomValue } from "@effect/atom-react";

import { backgroundSyncEnabledAtom } from "../../connection/background-sync";
import { backgroundSyncNative } from "../../native/backgroundSync";
import { saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { useAppActive } from "../../lib/appState";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";

/** Android only. */
export function BackgroundSyncSection() {
  const enabled = useAtomValue(backgroundSyncEnabledAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  // Returning from Android's battery dialog renders again with its answer.
  const active = useAppActive();
  if (backgroundSyncNative === null) return null;
  const limited = enabled === true && active && !backgroundSyncNative.isBatteryUnrestricted();
  return (
    <SettingsSection title="Background sync">
      <SettingsSwitchRow
        icon="arrow.triangle.2.circlepath"
        label="Stay connected"
        subtitle="Keep threads up to date while the app is closed. Shows a silent notification."
        value={enabled === true}
        disabled={enabled === null}
        onValueChange={(value) => void savePreferences({ backgroundSyncEnabled: value })}
      />
      {limited ? (
        <ListActionRow
          icon="exclamationmark.triangle"
          label="Android may pause sync. Allow unrestricted battery use"
          onPress={() => backgroundSyncNative?.requestUnrestrictedBattery()}
        />
      ) : null}
    </SettingsSection>
  );
}
