/** PAN-7222: a pull request on another branch gets no review, so every handoff names the rule. A slash command would take it as arguments. */
export function withHandoffBranchRule(text: string): string {
  if (text.trimStart().startsWith('/')) return text;
  return `${text}\n\n**Note from Overdeck:** if you open a pull request, use the branch \`feature/<issue>\` of an open issue (\`feature/pan-123\`), or \`feature/<issue>-<anything>\` for a follow-up of it. Overdeck does not review a pull request on any other branch.`;
}
