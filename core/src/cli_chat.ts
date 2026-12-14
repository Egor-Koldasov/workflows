import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { LlmLoopContentStorage } from "./design/storage.ts";
import { onMessage, sendUserMessage } from "./LlmLoopApp.ts";

const chat = createInterface({
  input: stdin,
  output: stdout,
  terminal: Boolean(stdin.isTTY && stdout.isTTY),
  prompt: "You> ",
});

let promptVisible = false;
function showPrompt() {
  if (!chat.terminal) return;
  chat.prompt(true);
  if (process.env.TERM === "dumb") stdout.write(chat.line);
  promptVisible = true;
}

const unsubscribe = onMessage((message) => {
  if (message.role !== LlmLoopContentStorage.LlmChatItemRole.Assistant) return;
  const text = message.content
    .map((part) => part.text)
    .filter(Boolean)
    .join("\n");
  if (!text) return;

  // A reply can arrive while the user is editing the next line.
  const redraw = chat.terminal && (promptVisible || chat.line.length > 0);
  if (redraw) {
    if (process.env.TERM === "dumb") {
      stdout.write("\n");
    } else {
      stdout.moveCursor(0, -chat.getCursorPos().rows);
      stdout.cursorTo(0);
      stdout.clearScreenDown();
    }
  }
  console.log(`Assistant> ${text}`);
  if (redraw) showPrompt();
});

if (chat.terminal) {
  console.log("Press Enter to send a message. Type /exit to quit.");
  showPrompt();
}

try {
  for await (const line of chat) {
    promptVisible = false;
    const message = line.trim();
    if (message === "/exit" || message === "/quit") break;

    if (message) {
      try {
        await sendUserMessage(message);
      } catch (error) {
        console.error("Could not send message:", error);
      }
    }

    if (!promptVisible) showPrompt();
  }
} finally {
  unsubscribe();
  chat.close();
}
