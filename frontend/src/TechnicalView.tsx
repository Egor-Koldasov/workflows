import { memo } from "react";
import type { Thread } from "../../server/src/contract.ts";
import { CopyText } from "./CopyText.tsx";

type Raw = NonNullable<Thread["raw"]>;

// Tokenize only the pretty-printed JSON. React renders every value as text.
function highlight(json: string) {
  // A multi-megabyte base64 string can exhaust the regexp engine's stack.
  // Keep the complete JSON selectable and copyable without tokenizing it.
  if (json.length > 128 * 1024) return json;
  const parts = json.split(
    /("(?:[^"\\]|\\.)*"|true|false|null|-?\d+(?:\.\d+)?(?:e[+-]?\d+)?)/g,
  );
  return parts.map((part, i) => {
    if (i % 2 === 0) return part;
    const kind = parts[i + 1].startsWith(":")
      ? "key"
      : part.startsWith('"')
        ? "string"
        : "literal";
    return (
      <span key={i} className={kind}>
        {part}
      </span>
    );
  });
}

const JsonItem = memo(function JsonItem({
  item,
  index,
}: {
  item: Raw["items"][number] | Raw["queue"][number];
  index: number;
}) {
  const json = JSON.stringify(item, null, 2);
  const label = "kind" in item ? item.kind : "Queued message";
  return (
    <article className="json-item" aria-label={`${label} · ${index}`}>
      <div className="item-heading">
        <span>#{String(index).padStart(2, "0")}</span>
        <strong>{label}</strong>
        <CopyText value={json} label={`Copy JSON for item ${index}`} />
      </div>
      <pre>{highlight(json)}</pre>
    </article>
  );
});

export function TechnicalView({ raw }: { raw: Raw }) {
  return [...raw.items, ...raw.queue].map((item, i) => (
    <JsonItem key={item.id} item={item} index={i + 1} />
  ));
}
