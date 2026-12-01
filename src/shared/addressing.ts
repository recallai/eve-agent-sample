/** Require an explicit address at the start, not a mention inside someone else's question. */
export function addressesAgent(text: string): boolean {
  return /^(?:(?:hey|hi|hello|okay|ok|thanks|thank you|please)[,.:!\s]+)*(?:meeting\s+)?@?agent(?=$|[,.:!?\s])/i.test(
    text.trim(),
  );
}

export function addressingInstructions(required: boolean): string {
  return required
    ? 'Group meeting or participant count unknown: only respond to a request starting with "agent", "hey agent", or "meeting agent". This also applies to follow-ups. Other questions are for someone else. Stay silent.'
    : 'One-on-one meeting: questions and follow-ups from the participant may be answered without saying "agent". Do not respond to background conversation.';
}
