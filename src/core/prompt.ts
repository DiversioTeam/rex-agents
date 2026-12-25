/** Check the question before adding any permission or delivery instructions. */
export function requirePrompt(text: string): string {
  if (!text.trim()) throw new Error("Expected a non-empty prompt.");
  return text;
}
