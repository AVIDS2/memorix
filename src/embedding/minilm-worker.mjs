// Private IPC only. A fresh process gives the OS ownership of the lifetime
// of ONNX's native allocations, even on runtimes that retain freed pages.
if (!process.send) throw new Error('MiniLM worker requires an IPC parent');
process.once('disconnect', () => process.exit(0));
let model;
process.on('message', async message => {
  try {
    if (message.op === 'open') {
      const { pipeline, env } = await import('@huggingface/transformers');
      Object.assign(env, message.settings);
      model = await pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', message.options);
      process.send({ ready: true });
    } else if (message.op === 'encode') {
      const output = await model(message.texts, { pooling: 'mean', normalize: true });
      try {
        process.send({ data: output.data });
      } finally {
        output.dispose?.();
      }
    } else if (message.op === 'close') {
      await model?.dispose?.();
      process.exit(0);
    }
  } catch {
    // Never echo prompts or provider configuration in an exception.
    if (process.connected) process.send({ failed: true });
    process.exitCode = 1;
  }
});
