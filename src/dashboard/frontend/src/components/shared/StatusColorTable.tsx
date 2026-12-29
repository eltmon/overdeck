import type { ReactNode } from 'react';
import VerbBadge from '../primitives/VerbBadge';
import { CockpitPill } from '../Stage/cockpit/CockpitCard';
import { Money } from './Money';

/** The meaning of the status colors, the same in every theme (PAN-7928). Each sample is a badge the dashboard uses. */
const STATUS_COLORS: ReadonlyArray<{ color: string; example: ReactNode; meaning: string }> = [
  { color: 'Amber', example: <VerbBadge variant="INPUT" />, meaning: 'Somebody needs to act: answer, approve or decide.' },
  { color: 'Blue', example: <VerbBadge variant="WORK RUNNING" />, meaning: 'A machine is working.' },
  { color: 'Green', example: <VerbBadge variant="MERGED" />, meaning: 'Done.' },
  { color: 'Red', example: <VerbBadge variant="STUCK · Nh" hours={2} />, meaning: 'Broken or stuck.' },
  { color: 'Purple', example: <VerbBadge variant="PLANNING" />, meaning: 'A special step: planning, review or shipping.' },
  { color: 'Cyan', example: <CockpitPill tone="cost"><Money usd={1.24} /></CockpitPill>, meaning: 'Money: what something cost.' },
];

export function StatusColorTable({ label }: { label: string }) {
  return (
    <table aria-label={label} className="w-full border-collapse text-left text-sm text-foreground">
      <thead>
        <tr className="border-b border-border">
          {['Color', 'Example', 'Meaning'].map((column) => (
            <th key={column} scope="col" className="py-2 pr-4 font-medium last:pr-0">{column}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {STATUS_COLORS.map(({ color, example, meaning }) => (
          <tr key={color} className="border-b border-border last:border-0">
            <th scope="row" className="py-2 pr-4 font-medium">{color}</th>
            <td className="whitespace-nowrap py-2 pr-4">{example}</td>
            <td className="py-2">{meaning}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
