/** A startup failure the user can act on: its message is the whole report, without a stack trace. */
export class StartupError extends Error {
  override readonly name = "StartupError";
}

export function listenError(error: NodeJS.ErrnoException, host: string, port: number): Error {
  if (error.code === "EADDRINUSE") {
    return new StartupError(`Port ${port} on ${host} is already in use. Stop the program that uses it, or set PORT to a free port.`);
  }
  if (error.code === "EACCES") {
    return new StartupError(`This account may not listen on port ${port} of ${host}. Set PORT to a different port.`);
  }
  return error;
}
