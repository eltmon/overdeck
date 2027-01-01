/**
 * What the card shows of a message of Overdeck that can go out by itself (PAN-8410): the switch for the person that it
 * is for, its countdown, or why it waits. Who else reads it stands beside the switch, before and after it is on.
 */
import { roomOf, SERVICE_LABELS } from '../../lib/toApprove';
import { type AutomaticApprovalProps, CountdownLine, RuleSwitch, stoppedText } from './AutomaticApproval';

/** Nothing for a message of somebody else, and nothing from a machine that never sends one by itself. */
export function OutgoingApproval({ entry, paused, disabled, onSwitchOn, onRemove }: AutomaticApprovalProps) {
  const { outgoing, automatic, placeLabel, service } = entry;
  if (!outgoing) return null;
  const { person, waits } = outgoing;
  if (person === null || !automatic) return waits && <p data-testid="to-approve-outgoing" className="break-words text-xs text-foreground">{waits}</p>;

  const name = person.name ?? person.id;
  const { rule, countdown } = automatic;
  const state = stoppedText(automatic, paused) ?? (rule !== null && countdown === null ? waits : null);
  return (
    <div data-testid="to-approve-outgoing" className="space-y-1 text-xs text-muted-foreground">
      <CountdownLine countdown={countdown} way="out" />
      {state && <p className="break-words text-foreground">{state}</p>}
      <RuleSwitch
        rule={rule}
        before={`Send Overdeck’s messages for ${name} in ${placeLabel} automatically after`}
        fieldLabel={`Seconds before a message for ${name} goes out`}
        disabled={disabled}
        onSwitchOn={onSwitchOn}
        onRemove={onRemove}
      />
      <p className="break-words">
        {`Everybody in ${placeLabel} can read them, not only ${name}. It holds for this account of ${name} in ${SERVICE_LABELS[service]}, and only in this ${roomOf(entry)}.`}
        {service === 'google-chat' && ' Google Chat does not tell Overdeck who is from outside your organization, so look who is in the space.'}
      </p>
    </div>
  );
}
