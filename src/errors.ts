/** An error whose message is safe and useful to show to the model. Anything else is reported as an internal error. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

/** A refusal by this server's policy (as opposed to an error from DigitalOcean). The audit log keys on the prefix. */
export const rejected = (why: string) => new ToolError(`Mutation rejected: ${why}`);
