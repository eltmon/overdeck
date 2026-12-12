/** PAN-6447: the overdeck/test pass description names the gates that actually ran. */
export function verificationPassDescription(ranGateNames: readonly string[], testsOnCi: boolean): string {
  const ran = ranGateNames.length > 0 ? ranGateNames.join('+') : 'no local gates';
  const text = `Verification gate passed (${ran}${testsOnCi ? '; tests run on CI' : ''})`;
  return text.length <= 140 ? text : `${text.slice(0, 139)}…`;
}
