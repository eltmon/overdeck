// Kill this worker when it is asked to run early.fixture.ts, before Vitest queues the module.
// Wrapping emit adds no 'message' listener, which would swallow Vitest's own start message.
const emit = process.emit;
process.emit = function (event, message, ...rest) {
  if (event === 'message' && message?.type === 'run'
    && message.context.files.some((file) => file.filepath.endsWith('early.fixture.ts'))) {
    process.kill(process.pid, 'SIGKILL');
  }
  return emit.call(this, event, message, ...rest);
};
