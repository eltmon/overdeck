/**
 * Agent-only lane tools (PAN-4938, PAN-4927 W-DEL1, D-11, D-13). `lane_start`
 * launches a gauntlet lane under the calling conversation through
 * `POST /api/self/lanes`, which takes the parent from the agent token; the
 * tool sends no parent and no CPU-pressure `force`. `lane_status` and
 * `lane_stop` call the lane routes; `lane_wait` and `lane_report` call the
 * self lane routes (D-12).
 */
import { MACHINE_PROPERTY, NEEDS_PROPERTY } from './tools-write.js';
import { optionalInteger, optionalString, type OverdeckTool, requiredString, routeResult, WAIT_CHUNK_MS } from './tool.js';

const LANE_PROPERTY = { type: 'string', description: 'The lane conversation name.' } as const;

const laneStart: OverdeckTool = {
  name: 'lane_start',
  title: 'Start lane',
  description: 'Launch a gauntlet lane (a conversation with a run, key and role) under this conversation. Then call lane_wait for its report.',
  scope: 'operate',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      role: { type: 'string', enum: ['builder', 'critic', 'verifier', 'play', 'orchestrator'], description: 'The lane role.' },
      brief: { type: 'string', description: 'The brief text.' },
      key: { type: 'string', description: 'Lane key inside the run (required unless for).' },
      for: { type: 'string', description: 'Critic (required) or verifier: the builder lane key judged; key defaults to it.' },
      run: { type: 'string', description: 'Run key (inherited inside an orchestrator lane).' },
      project: { type: 'string', description: 'The registered project; default this conversation\'s project.' },
      model: { type: 'string', description: 'The model id or alias.' },
      harness: { type: 'string', description: 'The agent harness, such as claude-code or codex.' },
      effort: { type: 'string', description: 'Reasoning effort: low, medium, high, xhigh or max.' },
      title: { type: 'string', description: 'The lane conversation title.' },
      branch: { type: 'string', description: 'Builder branch (default: <run>/<key>).' },
      from: { type: 'string', description: 'Base ref for a new builder branch.' },
      at: { type: 'string', description: 'Commit a critic or verifier judges (default with for: the builder\'s newest done head).' },
      machine: MACHINE_PROPERTY,
      needs: NEEDS_PROPERTY,
      reuse: { type: 'boolean', description: 'Continue in the directory of the latest earlier lane with the same run, key and role.' },
      replace: { type: 'boolean', description: 'Stop the live lane with the same run, key and role first.' },
    },
    required: ['role', 'brief'],
  },
  async run(args, ctx) {
    const role = requiredString(args, 'role');
    if (!role.ok) return role.error;
    const brief = requiredString(args, 'brief');
    if (!brief.ok) return brief.error;
    const { parent: _parent, force: _force, ...body } = args;
    return routeResult(await ctx.api.request('POST', '/api/self/lanes', body));
  },
};

const laneStatus: OverdeckTool = {
  name: 'lane_status',
  title: 'Get lane status',
  description: 'Read one lane: its role, run, key, state and newest report.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: { type: 'object', properties: { lane: LANE_PROPERTY }, required: ['lane'] },
  async run(args, ctx) {
    const lane = requiredString(args, 'lane');
    if (!lane.ok) return lane.error;
    return routeResult(await ctx.api.request('GET', `/api/lanes/${encodeURIComponent(lane.value)}`));
  },
};

const laneStop: OverdeckTool = {
  name: 'lane_stop',
  title: 'Stop lane',
  description: 'Stop a lane, here or on the machine it runs on.',
  scope: 'operate',
  audience: 'agent',
  inputSchema: { type: 'object', properties: { lane: LANE_PROPERTY }, required: ['lane'] },
  async run(args, ctx) {
    const lane = requiredString(args, 'lane');
    if (!lane.ok) return lane.error;
    return routeResult(await ctx.api.request('POST', `/api/lanes/${encodeURIComponent(lane.value)}/stop`, {}));
  },
};

const laneWait: OverdeckTool = {
  name: 'lane_wait',
  title: 'Wait for lane report',
  description:
    'Wait up to 50 s for the next report of any lane you launched (or of run). Answers done with the report and a cursor, or running with next. Pass the cursor as after to get the next report. Never sleep or poll.',
  scope: 'read:state',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      run: { type: 'string', description: 'Wait on this run\'s lanes instead of the lanes you launched.' },
      after: { type: 'string', description: 'The cursor of the last report you consumed; omit to start from the first.' },
    },
  },
  async run(args, ctx) {
    const body: Record<string, unknown> = { timeoutMs: WAIT_CHUNK_MS };
    for (const field of ['run', 'after']) {
      const value = optionalString(args, field);
      if (!value.ok) return value.error;
      if (value.value !== undefined) body[field] = value.value;
    }
    return routeResult(await ctx.api.request('POST', '/api/self/lanes/wait', body));
  },
};

const laneReport: OverdeckTool = {
  name: 'lane_report',
  title: 'File lane report',
  description: 'File this lane\'s report (Markdown). A critic or verifier\'s done report needs a verdict. A builder\'s done report needs a clean, pushed tree.',
  scope: 'tell',
  audience: 'agent',
  inputSchema: {
    type: 'object',
    properties: {
      report: { type: 'string', description: 'The report, in Markdown.' },
      status: { type: 'string', enum: ['done', 'blocked', 'failed'], description: 'Default done.' },
      verdict: { type: 'string', enum: ['WOWED', 'IMPRESSED', 'NOT_YET', 'PASS', 'DEFECTS'], description: 'A critic or verifier\'s verdict.' },
      defects: { type: 'integer', minimum: 0, description: 'With verdict DEFECTS: how many defects.' },
    },
    required: ['report'],
  },
  async run(args, ctx) {
    const report = requiredString(args, 'report');
    if (!report.ok) return report.error;
    const body: Record<string, unknown> = { report: report.value };
    for (const field of ['status', 'verdict']) {
      const value = optionalString(args, field);
      if (!value.ok) return value.error;
      if (value.value !== undefined) body[field] = value.value;
    }
    const defects = optionalInteger(args, 'defects', 0, 1_000_000, undefined);
    if (!defects.ok) return defects.error;
    if (defects.value !== undefined) body['defects'] = defects.value;
    return routeResult(await ctx.api.request('POST', '/api/self/lanes/report', body));
  },
};

export const LANE_TOOLS: readonly OverdeckTool[] = [laneStart, laneStatus, laneStop, laneWait, laneReport];
