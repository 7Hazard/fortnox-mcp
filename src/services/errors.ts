import { getRequestContext } from "../auth/context.js";

export class FortnoxError extends Error {
  readonly account = getRequestContext()?.account;

  constructor(
    message: string,
    readonly code: string,
    readonly recommendedAction: string,
    readonly httpStatus?: number,
    readonly fortnoxCode?: string | number,
  ) {
    super(message);
  }
}
