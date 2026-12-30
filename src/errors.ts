export type LatchErrorCode =
  | "INVALID_INPUT"
  | "NOT_FOUND"
  | "ALREADY_EXISTS"
  | "ID_REUSED"
  | "OWNER_KEY_REQUIRED"
  | "WRONG_OWNER_KEY"
  | "UNEXPECTED_OWNER"
  | "LOCKED"
  | "DAMAGED";

export class LatchError extends Error {
  override readonly name = "LatchError";
  readonly code: LatchErrorCode;

  constructor(code: LatchErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

export const invalid = (message: string): never => {
  throw new LatchError("INVALID_INPUT", message);
};
