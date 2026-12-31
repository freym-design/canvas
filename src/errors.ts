/** Exit codes: 1 usage, 2 not found, 3 lock or IO, 7 held by another (freym hold). */
export class BoardError extends Error {
  constructor(message: string, public code: 1 | 2 | 3 | 7) {
    super(message);
  }
}
