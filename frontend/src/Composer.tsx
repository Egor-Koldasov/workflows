import { useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  ArrowUp,
  Square,
  Clock3,
  GitFork,
  LoaderCircle,
  Sparkles,
} from "lucide-react";
import { assistantKey, postMessage, stopTurn } from "./assistant.ts";

const suggestions = [
  {
    icon: Clock3,
    label: "What time is it?",
    prompt: "What time is it? Use your time tool.",
  },
  {
    icon: GitFork,
    label: "Explain agent loops",
    prompt: "Explain how an AI agent loop works, step by step.",
  },
  {
    icon: Sparkles,
    label: "Write a haiku",
    prompt: "Write a haiku about rain.",
  },
];

export function Composer({
  empty,
  enterSends,
  activeId,
}: {
  empty: boolean;
  enterSends: boolean;
  activeId?: string;
}) {
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLTextAreaElement>(null);
  const client = useQueryClient();
  const cancel = useMutation({
    mutationFn: stopTurn,
    onSettled() {
      void client.invalidateQueries({ queryKey: assistantKey });
    },
  });
  const mutation = useMutation({
    mutationFn: postMessage,
    onSuccess() {
      void client.invalidateQueries({ queryKey: assistantKey });
      setDraft("");
      input.current?.focus();
    },
  });
  function send() {
    const text = draft.trim();
    if (!text || mutation.isPending) return;
    const retry = mutation.isError && mutation.variables.text === text;
    mutation.mutate({
      id: retry ? mutation.variables.id : crypto.randomUUID(),
      text,
    });
  }
  useEffect(() => {
    const field = input.current!;
    field.style.height = "auto";
    field.style.height = field.scrollHeight + "px";
  }, [draft]);
  return (
    <div className="column compose">
      {empty && <h1 className="welcome">How can I help?</h1>}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          send();
        }}
      >
        <textarea
          rows={1}
          aria-label="Message"
          placeholder="Ask anything…"
          ref={input}
          maxLength={16000}
          readOnly={mutation.isPending}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (
              event.key === "Enter" &&
              !event.nativeEvent.isComposing &&
              !event.shiftKey &&
              (enterSends || event.metaKey || event.ctrlKey)
            ) {
              event.preventDefault();
              send();
            }
          }}
        />
        {activeId && (
          <button
            className="stop-turn"
            type="button"
            title="Stop current task"
            aria-label="Stop current task"
            disabled={cancel.isPending}
            onClick={() => cancel.mutate(activeId)}
          >
            {cancel.isPending ? (
              <LoaderCircle className="spin" />
            ) : (
              <Square size={14} fill="currentColor" />
            )}
          </button>
        )}
        <button
          type="submit"
          className="send"
          disabled={!draft.trim() || mutation.isPending}
          aria-label="Send message"
        >
          {mutation.isPending ? (
            <LoaderCircle className="spin" />
          ) : (
            <ArrowUp size={22} />
          )}
        </button>
      </form>
      {cancel.isError && cancel.variables === activeId && (
        <p role="alert">Couldn’t confirm the stop request. Try again.</p>
      )}
      {mutation.isError && (
        <p role="alert">Couldn’t confirm delivery. Send again to retry.</p>
      )}
      {empty && (
        <div className="suggestions">
          {suggestions.map(({ icon: Icon, label, prompt }) => (
            <button
              key={label}
              onClick={() => {
                setDraft(prompt);
                input.current?.focus();
              }}
            >
              <Icon />
              {label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
