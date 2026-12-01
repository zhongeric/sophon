/** The text of a thrown value: the message of an Error, or the value as a string. */
export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  return String(error)
}
