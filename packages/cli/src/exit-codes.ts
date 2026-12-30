export const EXIT_CODES = {
  OK: 0,
  AUTH: 2,
  FORBIDDEN: 3,
  NOT_FOUND: 4,
  DRIFT: 5,
  BAD_ARGS: 7,
  NETWORK: 8,
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: ExitCode;
  readonly details?: unknown;

  constructor(code: string, message: string, exitCode: ExitCode, details?: unknown) {
    super(message);
    this.name = "CliError";
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}
