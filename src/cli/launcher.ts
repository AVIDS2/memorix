// Keep the heap-selecting parent small. A URL keeps the runtime out of this
// bundle and resolves it next to the launcher even when --cwd changes.
await import(new URL('./index-runtime.js', import.meta.url).href);
