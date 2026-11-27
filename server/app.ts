import { resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { cardAction, dayKey } from "../shared/tasks.ts";
import { Conflict } from "./task-store.ts";
import { sessionChoices, type Turn } from "./agent.ts";
import express, { type ErrorRequestHandler } from "express";
import { chatRequestSchema, type ChatMessage } from "../shared/chat.ts";
import type { TaskStore } from "./task-store.ts";
import { taskRouter } from "./tasks.ts";

interface AppDependencies {
  reply?(messages: ChatMessage[]): Promise<string>;
  run?(turn: Turn): Promise<string>;
  modelEnabled?: boolean;
  tasks: TaskStore;
}

export function createApp({ reply, tasks, run, modelEnabled = false }: AppDependencies) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));
  app.use("/api", (_req, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  app.get("/api/info", (_req, res) => res.json({ today: dayKey(new Date()), modelEnabled }));

  app.post("/api/actions", async (req, res) => {
    const input = z
      .object({
        session: z.uuid(),
        request: z.uuid(),
        issued: z.number().int(),
        card: cardAction.optional(),
        choice: z
          .string()
          .regex(/^(?:确认|确认改名|确认删除|确认理解|确认新增|仍然新增|取消|撤销删除|\d+)$/)
          .optional(),
      })
      .safeParse(req.body);
    if (!run || !input.success) return res.status(400).json({ error: "操作无效，请重新选择。" });
    const { choice, ...turn } = input.data;
    if (!choice && !turn.card) return res.status(400).json({ error: "操作无效，请重新选择。" });
    const reply = await run({ ...turn, text: choice ?? "任务卡片操作" });
    res.json({
      reply,
      choices: tasks.transaction((state) => sessionChoices(state, turn.session, Date.now())),
    });
  });
  app.post("/api/chat", async (req, res) => {
    const input = chatRequestSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供对话记录，并以用户消息结尾。" });
    }
    const meta = z
      .object({
        session: z.uuid().optional(),
        request: z.uuid().optional(),
        issued: z.number().int().optional(),
        card: cardAction.optional(),
      })
      .safeParse(req.body);
    if (!meta.success) return res.status(400).json({ error: "请求信息不完整或任务字段无效。" });
    const cookie = String(req.headers.cookie ?? "").match(
      /(?:^|;\s*)xiaoming=([a-f0-9-]{36})(?:;|$)/,
    )?.[1];
    const session = meta.data.session ?? cookie ?? randomUUID();
    if (!meta.data.session && !cookie)
      res.cookie("xiaoming", session, { httpOnly: true, sameSite: "strict" });
    const answer = run
      ? await run({
          session,
          request: meta.data.request ?? randomUUID(),
          issued: meta.data.issued ?? Date.now(),
          text: input.data.messages.at(-1)!.content,
          card: meta.data.card,
          history: input.data.messages
            .slice(0, -1)
            .map((message) => ({ role: message.role, content: message.content })),
        })
      : await reply!(input.data.messages);
    res.json(
      run
        ? {
            reply: answer,
            choices: tasks.transaction((state) => sessionChoices(state, session, Date.now())),
          }
        : { reply: answer },
    );
  });

  app.use("/api/tasks", taskRouter(tasks));
  // 垃圾箱：列出已删除任务、恢复、彻底删除。
  app.get("/api/trash", (_req, res) => res.json(tasks.trash()));
  app.post("/api/trash/:id/restore", (req, res) => {
    const restored = tasks.restore(req.params.id);
    if (!restored) return res.status(404).json({ error: "垃圾箱里找不到这条任务。" });
    res.json(restored);
  });
  app.delete("/api/trash", (_req, res) => res.json({ cleared: tasks.clearTrash() }));
  app.delete("/api/trash/:id", (req, res) => {
    if (!tasks.purge(req.params.id))
      return res.status(404).json({ error: "垃圾箱里找不到这条任务。" });
    res.sendStatus(204);
  });
  app.use("/api", (_req, res) => res.status(404).json({ error: "接口不存在。" }));
  app.use(handleApiError);

  app.use(express.static(resolve("public")));
  app.get("/assets/chat.js", (_req, res) => res.sendFile(resolve("dist/chat.js")));
  return app;
}

const handleApiError: ErrorRequestHandler = (error, _req, res, _next) => {
  if (error instanceof Conflict) return res.status(409).json({ error: error.message });
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "请求需要使用有效的 JSON。" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "对话太长，请刷新后开始新的对话。" });
  }
  console.error(error);
  res.status(500).json({ error: "服务暂时无法处理请求，请稍后重试。" });
};
