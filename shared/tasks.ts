import { z } from "zod";

export const titleSchema = z.string().trim().min(1).max(200);
export const daySchema = z.iso.date();
export const clockSchema = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
export const remarkSchema = z.string().trim().max(500).nullable().optional();
export const fields = z.strictObject({
  title: titleSchema,
  due: daySchema.nullable().optional(),
  time: clockSchema.nullable().optional(),
  priority: z.enum(["高", "中", "低"]).nullable().optional(),
  effort: z.enum(["小", "中", "大"]).nullable().optional(),
  remark: remarkSchema,
  parentId: z.string().min(1).max(100).optional(),
});
export const changes = fields
  .omit({ parentId: true })
  .partial()
  .extend({ done: z.boolean().optional(), order: z.number().int().optional() })
  .refine((value) => Object.keys(value).length > 0);
export type Fields = z.infer<typeof fields>;
export type Changes = z.infer<typeof changes>;
export type Task = Fields & {
  id: string;
  done: boolean;
  completedDay?: string;
  order?: number;
  createdAt?: number;
};
export type TrashEntry = Task & { deletedAt: number };
export function dayKey(date: Date): string {
  return [
    date.getFullYear(),
    String(date.getMonth() + 1).padStart(2, "0"),
    String(date.getDate()).padStart(2, "0"),
  ].join("-");
}
// 日期说成人话：今天 / 明天 / 周三 / 12月5日，清单和聊天里共用同一套说法。
export function sayDue(due: string | undefined, today: string) {
  if (!due) return "";
  const diff = Math.round(
    (Date.parse(`${due}T00:00:00`) - Date.parse(`${today}T00:00:00`)) / 86400000,
  );
  const named: Record<number, string> = { 0: "今天", 1: "明天", 2: "后天", 3: "大后天" };
  if (named[diff]) return named[diff];
  const weekday = ["日", "一", "二", "三", "四", "五", "六"][new Date(`${due}T00:00:00`).getDay()];
  if (diff > 0 && diff < 7) return `周${weekday}`;
  if (diff < 0 && diff > -7) return `上周${weekday}`;
  return due.slice(5).replace("-", "月") + "日";
}
// 在某个日期上加减天数，得到「今天 +1 = 明天」这样的新日期。
export function shiftDay(from: string, days: number) {
  const date = new Date(`${from}T00:00:00`);
  date.setDate(date.getDate() + days);
  return dayKey(date);
}
export function label(task: Task, today = dayKey(new Date())) {
  return [
    task.title,
    task.due &&
      (task.due === today ? `今天 ${task.due}` : `${sayDue(task.due, today)} ${task.due}`),
    task.time,
    `${task.priority ?? "低"}优先`,
    `工作量${task.effort ?? "小"}`,
    // 查询结果也要带上备注，否则用户看不出这条任务记了什么。
    task.remark && `备注：${task.remark}`,
  ]
    .filter(Boolean)
    .join(" · ");
}
export const cardAction = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("edit"), id: z.string(), snapshot: z.string(), changes }),
  z.strictObject({ kind: z.literal("delete"), id: z.string(), snapshot: z.string() }),
  z.strictObject({ kind: z.literal("reorder"), ids: z.array(z.string()).min(1).max(500) }),
  z.strictObject({ kind: z.literal("add"), fields }),
]);
export type CardAction = z.infer<typeof cardAction>;
