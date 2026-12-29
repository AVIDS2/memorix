import {visualMemory} from '../../clients/edge_capture/visual.mjs';
let input = '';
process.stdin.setEncoding('utf8');
for await (const part of process.stdin) {
  input += part;
  if (input.length > 330000) throw Error('Oversize visual request');
}
process.stdout.write(JSON.stringify(await visualMemory(process.argv[2], JSON.parse(input))));
