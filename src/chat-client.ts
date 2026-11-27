import type { CardAction, Task, TrashEntry } from "../shared/tasks.ts";
import type { ChatMessage } from "../shared/chat.ts";
export interface Outgoing {
  session: string;
  request: string;
  issued: number;
  text: string;
  card?: CardAction;
  control?: boolean;
  // 带上最近的对话，让小明和模型都能理解上下文。
  messages?: ChatMessage[];
}
export async function requestReply(turn: Outgoing): Promise<{ reply: string; choices: string[] }> {
  const response = await fetch(turn.control ? "/api/actions" : "/api/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(
      turn.control
        ? { ...turn, choice: turn.card ? undefined : turn.text }
        : {
            session: turn.session,
            request: turn.request,
            issued: turn.issued,
            card: turn.card,
            messages: turn.messages ?? [{ role: "user", content: turn.text }],
          },
    ),
    signal: AbortSignal.timeout(30000),
  });
  const body = await response.json();
  if (!response.ok || typeof body.reply !== "string")
    throw new Error(body.error || "未收到有效结果。");
  return { reply: body.reply, choices: Array.isArray(body.choices) ? body.choices : [] };
}
export async function readBoard(): Promise<{
  items: Task[];
  trash: TrashEntry[];
  today: string;
  modelEnabled: boolean;
}> {
  const [tasks, trash, info] = await Promise.all(
    ["/api/tasks", "/api/trash", "/api/info"].map(async (path) => {
      const response = await fetch(path, { cache: "no-store", signal: AbortSignal.timeout(8000) });
      if (!response.ok) throw new Error("读取清单失败");
      return response.json();
    }),
  );
  return { items: tasks, trash, ...info };
}
export async function reorderTasks(ids: string[]): Promise<void> {
  const response = await fetch("/api/tasks/reorder", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("排序未保存，请刷新后重试。");
}
export async function restoreTrash(id: string): Promise<void> {
  const response = await fetch(`/api/trash/${encodeURIComponent(id)}/restore`, {
    method: "POST",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("恢复失败，请刷新后重试。");
}
export async function purgeTrash(id: string): Promise<void> {
  const response = await fetch(`/api/trash/${encodeURIComponent(id)}`, {
    method: "DELETE",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("彻底删除失败，请刷新后重试。");
}
// 清空垃圾箱：把所有已删除任务一并彻底删掉。
export async function clearTrash(): Promise<void> {
  const response = await fetch("/api/trash", {
    method: "DELETE",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("清空垃圾箱失败，请刷新后重试。");
}
