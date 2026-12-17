// Shared JSON replacer / reviver. The browser has no access to process secrets.
function clip(value: string) {
  return value.length > 12288 ? value.slice(0, 12279) + "[clipped]" : value;
}
export function redactor(secrets: string[] = []) {
  function redact(text: string) {
    text = text.replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
      "[redacted]",
    );
    for (const value of secrets) {
      if (value) text = text.replaceAll(value, "[redacted]");
    }
    const clean = text
      .replace(
        /(?:proxy-authorization|authorization|cookie|x-api-key)["']?\s*[:=]\s*["']?[^\r\n]*/gi,
        "[redacted]",
      )
      .replace(
        /\b(?:bearer\s+|sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w.+/=-]+/gi,
        "[redacted]",
      )
      .replace(
        /\b[\w-]{0,64}(?:api[_ -]?key|token|password|secret)["']?\s*(?:[:=]|\bis\b)\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
        "[redacted]",
      )
      .replace(/(\b\w{1,24}:\/\/)[^/\s@]+@/g, "$1[redacted]@");
    return clip(clean);
  }

  // Context entries contain individual timestamped fragments. If a credential
  // spans fragments, omit the split context rather than leaking a partial credential.
  function safeField(key: string, value: unknown, depth = 0): unknown {
    // JSON-encoded user messages, call arguments and Bash results may carry
    // separate transcript fragments or escaped secrets. Sanitize before encoding.
    if (key === "toString" || key === "valueOf" || key === "__proto__")
      return undefined;
    if (
      (key === "audio" && typeof value === "string") ||
      /^(authorization|headers|[\w-]*api[_-]?key|[\w-]*token|[\w-]*password|[\w-]*secret|cookie|encrypted_content|private_key)$/i.test(
        key,
      )
    )
      return "[redacted]";
    if (
      typeof value === "string" &&
      ["content", "arguments", "output", "stdout", "stderr", "text"].includes(
        key,
      ) &&
      /^\s*[\[{]/.test(value)
    ) {
      if (depth >= 4) return "[omitted]";
      try {
        const parsed = JSON.parse(value);
        let changed = false;
        const clean = JSON.stringify(parsed, (k, v) => {
          const result = safeField(k, v, depth + 1);
          if (result !== v) changed = true;
          return result;
        });
        return clip(changed ? clean : value);
      } catch (error) {
        if (!(error instanceof SyntaxError)) return "[omitted]";
      }
    }
    if (key === "context" && Array.isArray(value)) {
      for (const speaker of ["user", "assistant"]) {
        const text = value
          .filter((row) => Array.isArray(row) && row[1] === speaker)
          .map((row) => row[2])
          .join("");
        if (text !== redact(text)) return "[redacted]";
      }
    }
    if (
      value &&
      typeof value === "object" &&
      "type" in value &&
      value.type === "reasoning"
    )
      return { type: "reasoning", omitted: true };
    return typeof value === "string" ? redact(value) : value;
  }

  return (key: string, value: unknown) => safeField(key, value);
}
