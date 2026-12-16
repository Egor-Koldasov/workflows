import mic, { type ReadFn } from "@audio/mic";
import speaker, { type WriteFn } from "@audio/speaker";
import { OpenAIRealtimeWS } from "openai/realtime/ws";

import { audio, createAudio } from "./audio.ts";
import { parseVoice, voices, voiceTool } from "./voices.ts";

const SYSTEM_INSTRUCTIONS = "You are a real-time voice assistant.";

if (!process.env.OPENAI_API_KEY?.trim()) {
  console.error("Set OPENAI_API_KEY in the root .env or your shell.");
  process.exit(1);
}

const model = "gpt-realtime-2.1";
const voice = process.env.OPENAI_REALTIME_VOICE?.trim().toLowerCase();
if (voice && !voices.includes(voice)) {
  console.error(`Set OPENAI_REALTIME_VOICE to one of ${voices.join(", ")}.`);
  process.exit(1);
}

const stream = await createAudio();
let current: OpenAIRealtimeWS;
let ready = false;
let input: ReadFn | undefined;
let output: WriteFn | undefined;
let stopped = false;

function stop(error?: string) {
  if (stopped) return;
  stopped = true;
  if (error) {
    console.error(error);
    process.exitCode = 1;
  }
  input?.close();
  output?.close();
  stream.close();
  current.close();
}

process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());
connect(voice);

function connect(requested?: string) {
  ready = false;
  const session = new OpenAIRealtimeWS({
    model,
    options: { handshakeTimeout: 15000 },
  });
  current = session;
  const active = () => !stopped && current === session;
  let canSwitch = false;
  let selected = requested || "default";

  session.socket.on("close", (code) => {
    if (active()) stop(`Realtime disconnected (${code}).`);
  });
  session.on("error", (e) => {
    if (active())
      stop(
        `Realtime error (${e.error?.code ?? "check connection and API key"}).`,
      );
  });

  session.once("session.created", ({ session: settings }) => {
    if (!active() || settings.type !== "realtime") return;
    const initial = settings.audio?.output?.voice;
    if (!requested && typeof initial === "string") selected = initial;
    session.send({
      type: "session.update",
      session: {
        type: "realtime",
        instructions: SYSTEM_INSTRUCTIONS,
        tools: [voiceTool(selected)],
        parallel_tool_calls: false,
        audio: {
          input: { turn_detection: { type: "semantic_vad" } },
          ...(requested && { output: { voice: requested } }),
        },
      },
    });
  });

  session.once("session.updated", ({ session: settings }) => {
    if (!active() || settings.type !== "realtime") return;
    ready = true;
    const name = settings.audio?.output?.voice;
    if (!input) {
      console.log(`${model} listening with the ${name} voice. Ctrl+C to stop.`);
      void listen();
    } else {
      console.log(`Now speaking with ${name}.`);
      session.send({
        type: "response.create",
        response: {
          tool_choice: "none",
          instructions: `Say only: "Hi, this is ${name}. How do I sound?"`,
        },
      });
    }
  });

  session.on("input_audio_buffer.committed", () => {
    canSwitch = true;
  });
  session.on("response.done", ({ response }) => {
    if (!active()) return;
    if (response.status === "failed")
      return stop(
        `Response failed (${response.status_details?.error?.code ?? "unknown error"}).`,
      );
    if (!canSwitch || response.status !== "completed") return;
    canSwitch = false;
    const call = response.output?.find((item) => item.type === "function_call");
    if (
      call?.name !== "switch_voice" ||
      !call.call_id ||
      call.status !== "completed"
    )
      return;
    const next = parseVoice(call.arguments);
    if (!next || next === selected) {
      session.send({
        type: "conversation.item.create",
        item: {
          type: "function_call_output",
          call_id: call.call_id,
          output: next
            ? `Already using ${next}.`
            : "Invalid voice. Ask for a supported voice.",
        },
      });
      session.send({
        type: "response.create",
        response: { tool_choice: "none" },
      });
      return;
    }

    // Output locks a session's voice. Retire its callbacks before closing it.
    console.log(`Switching to ${next}…`);
    stream.interrupt();
    connect(next);
    session.close();
  });

  session.on(
    "response.output_audio.delta",
    ({ item_id, content_index, delta }) => {
      if (active())
        stream.append(item_id, content_index, Buffer.from(delta, "base64"));
    },
  );

  session.on("input_audio_buffer.speech_started", () => {
    if (!active()) return;
    const interrupted = stream.interrupt();
    if (!interrupted) return;
    console.log("Speech detected during playback. Stopping reply.");
    session.send({ type: "conversation.item.truncate", ...interrupted });
  });
}

// Keep the microphone and echo canceller running while the session reconnects.
async function listen() {
  try {
    input = mic(audio);
    output = speaker({ ...audio, bufferSize: 80 });
    play();
    for await (const chunk of input) {
      if (stopped) return;
      const pcm = stream.capture(chunk);
      if (ready && pcm.length)
        current.send({
          type: "input_audio_buffer.append",
          audio: pcm.toString("base64"),
        });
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
