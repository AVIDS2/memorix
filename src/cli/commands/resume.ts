import { defineCommand } from 'citty';
import contextCommand from './context.js';

/**
 * A human- and agent-friendly continuation entry point. It deliberately
 * delegates to Project Context so CLI and MCP keep one Workset contract.
 */
export default defineCommand({
  meta: {
    name: 'resume',
    description: 'Resume prior project work with one bounded Memory Autopilot brief',
  },
  args: {
    taskId: { type: 'string', description: 'Task continuity ledger id to include' },
    task: { type: 'positional', description: 'Current continuation task', required: false },
    conditions: { type: 'string', description: 'Match verification and outcome conditions for the requested continuity task' },
    refresh: { type: 'string', description: 'Project scan policy: auto, always, or never' },
    agent: { type: 'string', description: 'Optional target agent for compatible workflow selection' },
    json: { type: 'boolean', description: 'Emit machine-readable JSON output' },
    briefJson: { type: 'boolean', description: 'Emit only the bounded agent brief and receipt JSON' },
    fallback: { type: 'boolean', description: 'Mark this as the one-shot MCP-unavailable fallback for the task' },
  },
  async run({ args }) {
    await contextCommand.run?.({
      args: {
        _: [],
        input: args.task,
        taskId: args.taskId,
        conditions: args.conditions,
        refresh: args.refresh,
        agent: args.agent,
        json: args.json,
        briefJson: args.briefJson,
        fallback: args.fallback,
        resume: true,
      },
      rawArgs: [],
      cmd: contextCommand,
    } as any);
  },
});
