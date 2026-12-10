import type { ChatEvent } from "@app/shared";
import { apiFetch, errorMessage } from "./api";

/**
 * POSTs a question and reads the server-sent events from the response body.
 * (EventSource can't POST or send our CSRF header, so this parses the stream itself.)
 */
export async function askStream(conversationId: string, question: string, onEvent: (e: ChatEvent) => void): Promise<void> {
  const res = await apiFetch(`/conversations/${conversationId}/messages`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question }),
  });
  if (!res.ok || !res.body) {
    onEvent({ type: "error", code: String(res.status), message: await errorMessage(res) });
    return;
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += value;
    let sep: number;
    while ((sep = buf.indexOf("\n\n")) >= 0) {
      const block = buf.slice(0, sep);
      buf = buf.slice(sep + 2);
      const data = block
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (data) onEvent(JSON.parse(data) as ChatEvent);
    }
  }
}
