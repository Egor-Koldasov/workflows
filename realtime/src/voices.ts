export const voices =
  "alloy ash ballad coral echo sage shimmer verse marin cedar beacon bossa brise calandria cinder compas delta destello flitz gleam halo harema hornero juni luciernaga meridian nira noeul nuri pearl quartz ripple shida sillage stone tempo vesper willow".split(
    " ",
  );

export function voiceTool(current: string) {
  const next = voices[(voices.indexOf(current) + 1) % voices.length];
  return {
    type: "function" as const,
    name: "switch_voice",
    description: `Available voices in order: ${voices.join(", ")}. Current voice: ${current}. List options without calling this tool if asked. Only switch on a user request. For "next", "another", or "one at a time", choose ${next}. Call once, without speaking first. The new voice introduces itself. Wait for the next request. Never substitute an unsupported voice.`,
    parameters: {
      type: "object",
      properties: { voice: { type: "string", enum: voices } },
      required: ["voice"],
      additionalProperties: false,
    },
  };
}

export function parseVoice(args: string): string | undefined {
  try {
    const value = JSON.parse(args);
    if (
      value &&
      Object.keys(value).length === 1 &&
      voices.includes(value.voice)
    )
      return value.voice;
  } catch {
    // Malformed tool arguments cannot change the session.
  }
}
