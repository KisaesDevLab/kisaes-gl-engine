// Copyright 2026 Kisaes LLC
// Licensed under the PolyForm Internal Use License 1.0.0.
// See LICENSE and NOTICE.md for terms.

// Text a client wrote, or that was read from a document (portal messages,
// receipt text, bank memos), can hold instructions aimed at the AI. Tools
// return it in this shape; the server INSTRUCTIONS say what it means. Inside
// JSON the text cannot end the wrapper early.

const MAX_LENGTH = 4000;

export interface UntrustedText {
  untrusted: true;
  /** Where it came from, in a few words chosen by the tool: "portal message", "receipt text". */
  source: string;
  text: string;
  truncated?: true;
}

/** Marks client-written or document text; null stays null. */
export function untrusted(text: string | null | undefined, source: string): UntrustedText | null {
  if (text === null || text === undefined || text === '') return null;
  return {
    untrusted: true, source, text: text.slice(0, MAX_LENGTH),
    ...(text.length > MAX_LENGTH ? { truncated: true as const } : {}),
  };
}
