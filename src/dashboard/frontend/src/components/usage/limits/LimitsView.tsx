/** PAN-6056 WI-18 fills in the Limits view; until then the page shows this placeholder. */
export function LimitsView({ hiddenProviders: _hiddenProviders }: { hiddenProviders: readonly string[] }) {
  return <div data-testid="usage-limits-view" className="text-sm text-muted-foreground">Limits</div>;
}
