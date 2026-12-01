const MAX_COMMENTARY_BYTES = 450;
const MAX_SPOKEN_CHARACTERS = 1_800;
const SHORTENED_ANSWER_CHARACTERS = 1_700;

/** Each append is capped at 450 UTF-8 bytes: conservatively below the 500-token API limit. */
export function commentaryChunks(text: string): string[] {
  const chunks: string[] = [];
  let chunk = "";
  for (const character of text) {
    if (Buffer.byteLength(chunk + character) > MAX_COMMENTARY_BYTES) {
      chunks.push(chunk);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

export function responseMode(question: string): "chat" | "voice" {
  // Mentioning chat is not a request to mute the answer.
  const explicitSilence = /\b(?:chat[- ]only|do not speak|don't speak)\b/i.test(question);
  const requestsChat =
    /(?:^|[.!?]\s*|\b(?:please|and|then)\s+)(?:agent[, :]+)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:reply|respond|answer|post|send|put|write|type)\b[^.!?]{0,80}\bin (?:the )?chat\b/i.test(
      question.trim(),
    );
  return explicitSilence || requestsChat ? "chat" : "voice";
}

export function spokenAnswer(text: string): string {
  if (text.length <= MAX_SPOKEN_CHARACTERS) return text;
  return text.slice(0, SHORTENED_ANSWER_CHARACTERS) + "… The full answer is in the meeting notes.";
}
