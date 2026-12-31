/**
 * Calls `onParentExit` once the process that started this one is gone.
 *
 * The desktop shell keeps the write end of the sidecar's stdin open and never writes to it. The operating
 * system closes it however the shell ends, including a crash or a forced kill, where the shell has no
 * chance to ask the sidecar to stop. Only meaningful when stdin is such a pipe; the caller decides that.
 */
export function watchParentLifetime(onParentExit: () => void, input: NodeJS.ReadableStream = process.stdin): void {
  let notified = false;
  const notify = (): void => {
    if (notified) return;
    notified = true;
    onParentExit();
  };
  input.once("end", notify);
  input.once("close", notify);
  input.on("error", notify);
  input.resume();
}
