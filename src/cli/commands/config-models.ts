import { defineCommand } from 'citty';
import { configReport } from '../../config/report.js';
import { detectProject } from '../../project/detector.js';

export default defineCommand({
  meta: { name: 'models', description: 'Inspect model settings, file locations and overrides without revealing credentials' },
  args: { json: { type: 'boolean', description: 'Print a redacted JSON report' } },
  run({ args }) {
    const report = configReport(detectProject(process.cwd())?.rootPath ?? null);
    const models = report.values.filter(row => /^(llm|agent|embedding|rerank|media)\./.test(row.key)
      || row.key.startsWith('server.mcpMedia')).map(row => ({
      key: row.key.replace(/^llm\./, 'memory.llm.').replace(/[A-Z]/g, c => '_' + c.toLowerCase()),
      value: row.sensitive ? 'configured' : row.value, source: row.source,
    }));
    const user = report.files['user config.toml'].path;
    const project = report.files['project memorix.toml'].path;
    if (args.json) {
      console.log(JSON.stringify({ user, project, models, environment: report.overrides }, null, 2));
      return;
    }
    console.log('User     ' + user + '\nProject  ' + project);
    for (const row of models) console.log(row.key.padEnd(37), row.value.padEnd(26), row.source);
    if (report.overrides.length) console.log('Environment variables present\n' + report.overrides.join(', '));
    console.log('URLs show origins only. Unset fields can use provider defaults. Restart running hosts after edits.');
  },
});
