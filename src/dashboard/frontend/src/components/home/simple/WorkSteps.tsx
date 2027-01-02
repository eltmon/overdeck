/** PAN-8319 (D-14): what happens, as a plain list that is closed at first. "Show everything" has the rest. */
export function WorkSteps({ steps }: { steps: readonly string[] }) {
  return (
    <details className="text-sm text-muted-foreground">
      <summary className="cursor-pointer py-1.5 max-[820px]:min-h-11 max-[820px]:py-2.5">Show details</summary>
      {steps.length === 0
        ? <p className="pl-4">It has just begun.</p>
        : (
          <ul className="space-y-1 pl-4">
            {steps.map((step, index) => <li key={index} className="whitespace-pre-line [overflow-wrap:anywhere]">{step}</li>)}
          </ul>
        )}
    </details>
  );
}
