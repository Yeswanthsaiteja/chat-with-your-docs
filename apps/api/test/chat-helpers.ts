import type { ChatEvent } from "@app/shared";
import type { AnswerModel, AnswerResult, HistoryTurn, ModelAnswer, PromptPassage, UsageSink } from "../src/chat/model.js";
import type { TestUser } from "./helpers.js";
import { XRW } from "./helpers.js";

type Script = (question: string, passages: PromptPassage[]) => AnswerResult | Promise<AnswerResult>;

/** A fake LLM whose answers the test scripts, recording every call. */
export class ScriptedModel implements AnswerModel {
  answerCalls: { question: string; passages: PromptPassage[] }[] = [];
  rewriteCalls: { history: HistoryTurn[]; question: string }[] = [];
  rewriteTo: string | null = null;
  script: Script = () => ok({ status: "not_found", claims: [] });

  /** Tokens reported per call, like a real model would (for the daily-budget tests). */
  tokensPerCall = { input: 1000, output: 200 };

  async rewrite(history: HistoryTurn[], question: string, usage?: UsageSink): Promise<string> {
    this.rewriteCalls.push({ history, question });
    usage?.(this.tokensPerCall.input, this.tokensPerCall.output);
    return this.rewriteTo ?? question;
  }

  async answer(question: string, passages: PromptPassage[], usage?: UsageSink): Promise<AnswerResult> {
    this.answerCalls.push({ question, passages });
    usage?.(this.tokensPerCall.input, this.tokensPerCall.output);
    return this.script(question, passages);
  }

  reset() {
    this.answerCalls = [];
    this.rewriteCalls = [];
    this.rewriteTo = null;
    this.script = () => ok({ status: "not_found", claims: [] });
  }
}

export const ok = (answer: ModelAnswer): AnswerResult => ({ kind: "answer", answer, servedBy: "scripted" });

/** The id of the passage whose content contains `text` (what a well-behaved model would cite). */
export function passageWith(passages: PromptPassage[], text: string): string {
  const p = passages.find((x) => x.content.includes(text));
  if (!p) throw new Error(`no passage contains ${JSON.stringify(text)}`);
  return p.id;
}

export function parseSse(body: string): ChatEvent[] {
  return body
    .split("\n\n")
    .map((block) =>
      block
        .split("\n")
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n"),
    )
    .filter(Boolean)
    .map((d) => JSON.parse(d) as ChatEvent);
}

export async function newConversation(user: TestUser, body: object = {}): Promise<string> {
  const res = await user.agent.post("/conversations").set(...XRW).send(body).expect(201);
  return res.body.conversation.id as string;
}

/** Asks over SSE; returns all events and the final message event (if any). */
export async function ask(user: TestUser, conversationId: string, question: string) {
  const res = await user.agent
    .post(`/conversations/${conversationId}/messages`)
    .set(...XRW)
    .send({ question })
    .buffer(true)
    .parse((r, cb) => {
      let data = "";
      r.setEncoding("utf8");
      r.on("data", (c: string) => (data += c));
      r.on("end", () => cb(null, data));
    });
  const events = res.status === 200 ? parseSse(res.body as string) : [];
  const message = events.find((e): e is Extract<ChatEvent, { type: "message" }> => e.type === "message");
  return { res, events, message, assistant: message?.assistantMessage };
}
