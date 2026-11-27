import { Router } from "express";
import { z } from "zod";
import { fields as createTaskSchema, changes as updateTaskSchema } from "../shared/tasks.ts";
import type { TaskStore } from "./task-store.ts";

const taskNotFound = { error: "找不到这条任务。" };

export function taskRouter(tasks: TaskStore) {
  const router = Router();

  router.get("/", (_req, res) => {
    res.json(tasks.list());
  });

  router.post("/", (req, res) => {
    const input = createTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供 1 至 200 个字符的任务标题。" });
    }
    res.status(201).json(tasks.create(input.data.title, input.data));
  });

  router.post("/reorder", (req, res) => {
    const input = z
      .object({ ids: z.array(z.string().min(1).max(100)).min(1).max(500) })
      .safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "请提供要排序的任务编号。" });
    res.json(tasks.reorder(input.data.ids));
  });

  router.patch("/:id", (req, res) => {
    const input = updateTaskSchema.safeParse(req.body);
    if (!input.success) {
      return res.status(400).json({ error: "请提供有效的 title 或 done 字段。" });
    }

    const updated = tasks.update(req.params.id, input.data);
    if (!updated) return res.status(404).json(taskNotFound);
    res.json(updated);
  });

  router.delete("/:id", (req, res) => {
    if (!tasks.remove(req.params.id)) return res.status(404).json(taskNotFound);
    res.sendStatus(204);
  });

  return router;
}
