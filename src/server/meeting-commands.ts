/** Match an entire directed request, never a phrase inside a transcript or source. */
export function isLeaveRequest(text: string): boolean {
  const command = text
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?]+$/, "")
    .replace(/^(?:(?:hey|thanks|thank you|meeting agent|@?agent|assistant|please)[,.:\s]+)+/, "")
    .replace(/^(?:(?:can|could|would|will) you|you can|you may) (?:please )?/, "")
    .replace(/(?:,? (?:please|thanks|thank you|meeting agent|agent|assistant))+$/, "");

  return [
    /^leave(?: (?:the |this |our )?(?:call|meeting))?(?: now)?$/,
    /^(?:exit|drop off)(?: the| this| our)? (?:call|meeting)(?: now)?$/,
    /^disconnect from (?:the |this |our )?(?:call|meeting)(?: now)?$/,
    /^hang up(?: now)?$/,
  ].some((pattern) => pattern.test(command));
}

/** Passive audio needs an explicit addressee; "leave the call" alone may address a person. */
export function isDirectedLeaveRequest(text: string): boolean {
  return (
    /^(?:(?:hey|thanks|thank you|please)[,.:\s]+)*(?:meeting agent|@?agent|assistant)[,.:\s]+/i.test(
      text.trim(),
    ) && isLeaveRequest(text)
  );
}
