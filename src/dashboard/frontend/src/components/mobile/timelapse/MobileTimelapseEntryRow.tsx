/** The Pipeline tab's Codebase timelapse row (PAN-6709 D4a): opens the timelapse project list. */
import { MOBILE_ROW_CLASS, MOBILE_ROW_META_CLASS, MOBILE_ROW_TITLE_CLASS } from '../brand';

export function MobileTimelapseEntryRow({ onOpen }: { onOpen: () => void }) {
  return (
    <div className="border-b border-border">
      <button type="button" data-testid="mobile-timelapse-entry" onClick={onOpen} className={MOBILE_ROW_CLASS}>
        <span className="min-w-0">
          <span className={MOBILE_ROW_TITLE_CLASS}>Codebase timelapse</span>
          <span className={MOBILE_ROW_META_CLASS}>Watch a project&apos;s history</span>
        </span>
      </button>
    </div>
  );
}
