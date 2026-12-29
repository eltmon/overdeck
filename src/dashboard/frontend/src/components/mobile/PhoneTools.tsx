/** The tab Tools (PAN-7945): the tools of the machine on screen and this phone's settings. */
import { Settings } from 'lucide-react';

import { machineLabelOf, usePhoneCapabilities } from './phoneCapabilities';
import { browserLink, pipelineLink, timelapseLink, usageLink } from './phoneActions';
import { PhoneLinkList } from './PhoneNavigation';

/** `openSettings` opens the settings sheet of `/m`; the phone app has a settings screen of its own. */
export function PhoneTools({ openSettings }: { openSettings: () => void }) {
  const capabilities = usePhoneCapabilities();
  return (
    <div data-component="phone-tools">
      {!capabilities && <p className="break-words px-4 pt-3 text-xs text-muted-foreground">{machineLabelOf(null)}</p>}
      <PhoneLinkList
        label="Tools"
        links={[
          browserLink(),
          pipelineLink(),
          usageLink(),
          timelapseLink(),
          { label: 'Settings', detail: 'Of this phone', icon: Settings, onOpen: capabilities?.openSettings ?? openSettings },
        ]}
      />
    </div>
  );
}
