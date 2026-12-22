import mic, { type ReadFn } from "@audio/mic";
import speaker, { type WriteFn } from "@audio/speaker";
import OpenAI from "openai";
import { audio, createAudio } from "./audio.ts";
import { closeBash } from "./bash.ts";
import { startInspector } from "./inspector.ts";
import { model, startLive } from "./live.ts";
import { createTrace } from "./trace.ts";
import { voices } from "./voices.ts";

if (!process.env.OPENAI_API_KEY?.trim()) {
  console.error("Set OPENAI_API_KEY in the root .env or your shell.");
  process.exit(1);
}

const voice = process.env.OPENAI_REALTIME_VOICE?.trim().toLowerCase();
if (voice && !voices.includes(voice)) {
  console.error(`Set OPENAI_REALTIME_VOICE to one of ${voices.join(", ")}.`);
  process.exit(1);
}

const stream = await createAudio();
let input: ReadFn | undefined;
let output: WriteFn | undefined;
let stopped = false;
const inspector = startInspector(true);

const live = startLive(new OpenAI(), voice || "marin", {
  trace: createTrace().write,
  onMute(muted) {
    console.error(muted ? "[Output muted]" : "[Output unmuted]");
  },
  ready(name, muted) {
    if (input) {
      if (!muted) console.error(`Now speaking with ${name}.`);
      return;
    }
    console.error(
      `${model} listening with the ${name} voice. Bash runs immediately as your local account. Ctrl+C to stop.`,
    );
    void listen();
  },
  audio: stream.append,
  cue: stream.cue,
  clear: stream.clear,
  error: stop,
});

function stop(error?: string) {
  if (stopped) return;
  stopped = true;
  if (error) {
    console.error(error);
    process.exitCode = 1;
  }
  void inspector.then((server) => {
    server?.close();
    server?.closeAllConnections();
  });
  live.close();
  closeBash();
  input?.close();
  output?.close();
  stream.close();
}

process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

// Keep the microphone and echo canceller running while the session reconnects.
async function listen() {
  try {
    input = mic(audio);
    output = speaker({ ...audio, bufferSize: 80 });
    play();
    for await (const chunk of input) {
      if (stopped) return;
      live.append(stream.capture(chunk));
    }
    stop("Microphone disconnected.");
  } catch {
    stop(
      "Check the default audio devices and your terminal's Microphone permission.",
    );
  }
}

// The native speaker callback paces playback. Keep exactly one write in flight.
function play() {
  if (stopped || !output) return;
  const block = stream.render();
  output(block, (error, frames) => {
    if (stopped) return;
    if (error || frames !== block.length / 2) stop("Audio playback failed.");
    else play();
  });
}
