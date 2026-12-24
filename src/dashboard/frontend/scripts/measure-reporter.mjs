// Measurement branch only: counts the tries, and prints the recordings and the end of the protocol log of a failed one.
export default class {
  results = {};
  done = 0;
  logs = new Map();
  onStdErr(chunk, test, result) {
    if (!result) return;
    const lines = this.logs.get(result) ?? [];
    for (const line of String(chunk).split('\n')) if (line) lines.push(line.slice(0, 700));
    if (lines.length > 4_000) lines.splice(0, lines.length - 2_000);
    this.logs.set(result, lines);
  }
  onTestEnd(test, result) {
    this.results[result.status] = (this.results[result.status] ?? 0) + 1;
    if (++this.done % 25 === 0) console.log(`COUNT ${JSON.stringify(this.results)}`);
    if (result.status !== 'passed') {
      console.log(`--- ${test.title} #${test.repeatEachIndex} ${result.status} ${result.duration} ms`);
      for (const error of result.errors) console.log(`ERROR ${error.message?.slice(0, 600)}`);
      for (const { name, body } of result.attachments) if (body) console.log(`${name} ${body.toString()}`);
      if ((this.printed = (this.printed ?? 0) + 1) <= 3) for (const line of (this.logs.get(result) ?? []).slice(-260)) console.log(`PROTOCOL ${line}`);
    }
    this.logs.delete(result);
  }
  onEnd() { console.log(`TOTAL ${JSON.stringify(this.results)}`); }
}
