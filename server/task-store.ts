import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import {
  fields,
  changes,
  type Fields,
  type Changes,
  type Task,
  type TrashEntry,
} from "../shared/tasks.ts";

// 垃圾箱保留时长：3 天后自动彻底清除。
export const trashRetention = 3 * 24 * 60 * 60 * 1000;

// 旧版本允许自定义扩展字段（例如数字优先级）。读取时保留，只有新输入才按新规则校验。
const stored = z.looseObject({ id: z.string(), title: z.string(), done: z.boolean() });
// 垃圾箱条目是任务快照加上删除时间戳；额外字段（time/priority 等）原样保留。
const trashEntry = z.looseObject({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
  deletedAt: z.number(),
});
const stateSchema = z.object({
  version: z.literal(1),
  tasks: z.array(stored),
  trash: z.array(trashEntry).default([]),
  sessions: z.record(z.string(), z.unknown()),
  receipts: z.array(
    z.object({ key: z.string(), hash: z.string(), answer: z.string(), at: z.number() }),
  ),
});
export interface Ledger {
  version: 1;
  tasks: Task[];
  trash: TrashEntry[];
  sessions: Record<string, unknown>;
  receipts: { key: string; hash: string; answer: string; at: number }[];
}
export class Conflict extends Error {}
export interface TaskStore {
  list(): Task[];
  create(title: string, extra?: Partial<Fields>): Task;
  update(id: string, patch: Changes): Task | undefined;
  // 手动排序：按给定 id 顺序重写 order，未列出的任务排在后面。
  reorder(ids: string[]): Task[];
  remove(id: string): boolean;
  trash(): TrashEntry[];
  restore(id: string): Task | undefined;
  purge(id: string): boolean;
  // 清空垃圾箱：整箱置空，返回清掉的条数。
  clearTrash(): number;
  transaction<T>(fn: (state: Ledger) => T): T;
}
// 把一组任务从清单移进垃圾箱（带删除时间戳），供 agent 删除时调用。
export function trashRemove(state: Ledger, items: Task[], now: number): void {
  const ids = new Set(items.map((item) => item.id));
  const removed = state.tasks.filter((item) => ids.has(item.id));
  state.tasks = state.tasks.filter((item) => !ids.has(item.id));
  for (const item of removed) {
    state.trash.push({ ...structuredClone(item), deletedAt: now });
  }
}
export function insert(
  state: Ledger,
  input: Fields,
  today = new Date().toLocaleDateString("sv-SE"),
): Task {
  const values = fields.parse(input);
  values.due ??= today;
  values.priority ??= "低";
  values.effort ??= "小";
  if (values.due && values.due < today) throw new Conflict("这个日期已经过去了，没有新增任务。");
  // 已完成过的同名任务不算占位；这次带了新备注的也算另一件事，都可以重新记。
  if (
    state.tasks.some(
      (item) =>
        !item.done &&
        sameSlot(item, values) &&
        (!values.remark || item.remark === values.remark),
    )
  )
    throw new Conflict("同一天已经有这个任务了，没有重复添加。");
  if (values.parentId) {
    const parent = state.tasks.find((item) => item.id === values.parentId);
    if (!parent || parent.parentId || parent.done)
      throw new Conflict("只能在尚未完成的主任务下添加子任务。");
  }
  const task = { ...values, id: randomUUID(), done: false, order: 0, createdAt: Date.now() };
  // 和 reorder 的排序规则保持一致：新任务排最前，已有的 order 同时后移。
  state.tasks.forEach((item) => {
    item.order = (item.order ?? 0) + 1;
  });
  state.tasks.unshift(task);
  return task;
}
// 新任务排在最前：已有任务的 order 整体后移一位，避免拖动排序时新任务跑到末尾。
export function reorder(state: Ledger, ids: string[]): Task[] {
  const rank = new Map(ids.map((id, index) => [id, index]));
  state.tasks.sort(
    (left, right) =>
      (rank.get(left.id) ?? rank.size + (left.order ?? 0)) -
      (rank.get(right.id) ?? rank.size + (right.order ?? 0)),
  );
  state.tasks.forEach((task, index) => {
    task.order = index;
  });
  return state.tasks;
}
export function modify(
  state: Ledger,
  id: string,
  patch: Changes,
  today = new Date().toLocaleDateString("sv-SE"),
  front = false,
) {
  const task = state.tasks.find((item) => item.id === id);
  if (!task) return;
  const validated = changes.parse(patch);
  if (
    ("title" in validated || "due" in validated) &&
    state.tasks.some((item) => item.id !== id && sameSlot(item, { ...task, ...validated }))
  )
    throw new Conflict("该日期已有同名任务，没有修改。");
  if (validated.done && state.tasks.some((item) => item.parentId === id && !item.done))
    throw new Conflict("还有未完成的子任务，请先完成子任务。");
  if (
    validated.done === false &&
    state.tasks.some((item) => item.id === task.parentId && item.done)
  )
    throw new Conflict("请先重新打开父任务。");
  if (validated.due === null) throw new Conflict("请选择任务日期。");
  // “今日已完成”按实际完成日统计，不按计划日期；重复标记完成不能把旧记录算到今天。
  if (validated.done === true && !task.done) task.completedDay = today;
  if (validated.done === false) delete task.completedDay;
  const result = Object.assign(task, validated);
  // 从完成改回待办时放回最前面，用户能马上看到它。
  if (front || validated.done === false) {
    const ids = state.tasks.filter((item) => item.id !== id).map((item) => item.id);
    reorder(state, [id, ...ids]);
  }
  return result;
}
export function family(state: Ledger, id: string) {
  return state.tasks.filter((item) => item.id === id || item.parentId === id);
}
export function sameSlot(first: Fields, second: Fields) {
  const key = (title: string) =>
    title
      .trim()
      .toLowerCase()
      .replace(/[\s「」“”]/g, "");
  return (
    key(first.title) === key(second.title) &&
    (first.due ?? null) === (second.due ?? null) &&
    (first.time ?? null) === (second.time ?? null) &&
    first.parentId === second.parentId
  );
}
export function createJsonTaskStore(filename: string): TaskStore {
  function read(): Ledger {
    if (!existsSync(filename))
      return { version: 1, tasks: [], trash: [], sessions: {}, receipts: [] };
    const raw: unknown = JSON.parse(readFileSync(filename, "utf8"));
    const parsed = stateSchema.parse(
      Array.isArray(raw) ? { version: 1, tasks: raw, trash: [], sessions: {}, receipts: [] } : raw,
    );
    return parsed as Ledger;
  }
  // 单进程、同步事务：确认状态、重试回执和任务一起替换；中途抛错不会写回半成品。
  function write(state: Ledger) {
    mkdirSync(dirname(filename), { recursive: true });
    writeFileSync(filename + ".tmp", JSON.stringify(state, null, 2) + "\n");
    renameSync(filename + ".tmp", filename);
  }
  function transaction<T>(fn: (state: Ledger) => T): T {
    const state = read();
    // 每次事务顺手清掉超过保留期的垃圾箱条目，避免无限堆积。
    const cutoff = Date.now() - trashRetention;
    state.trash = state.trash.filter((entry) => entry.deletedAt >= cutoff);
    const before = JSON.stringify(state);
    const result = fn(state);
    if (JSON.stringify(state) !== before) write(state);
    return result;
  }
  // 清单按手动 order 返回；旧数据没有 order 时按创建顺序补上，保证前端拖动序号唯一且稳定。
  const ordered = (state: Ledger) => {
    const tasks = [...state.tasks];
    let dirty = false;
    tasks.forEach((task, index) => {
      if (task.order === undefined) {
        task.order = index;
        dirty = true;
      }
    });
    if (dirty) write(state);
    return [...tasks].sort(
      (left, right) =>
        (left.order ?? 0) - (right.order ?? 0) || (left.createdAt ?? 0) - (right.createdAt ?? 0),
    );
  };
  return {
    transaction,
    list: () => ordered(read()),
    create: (title, extra) => transaction((state) => insert(state, { ...extra, title })),
    update: (id, patch) => transaction((state) => modify(state, id, patch, undefined, true)),
    reorder: (ids) => transaction((state) => reorder(state, ids)),
    remove: (id) =>
      transaction((state) => {
        if (state.tasks.some((t) => t.parentId === id))
          throw new Conflict("请先删除子任务，或在工作台确认整组删除。");
        const index = state.tasks.findIndex((t) => t.id === id);
        if (index < 0) return false;
        state.tasks.splice(index, 1);
        return true;
      }),
    trash: () => {
      const cutoff = Date.now() - trashRetention;
      return read().trash.filter((entry) => entry.deletedAt >= cutoff);
    },
    restore: (id) =>
      transaction((state) => {
        const index = state.trash.findIndex((entry) => entry.id === id);
        if (index < 0) return undefined;
        const [{ deletedAt, ...task }] = state.trash.splice(index, 1);
        void deletedAt;
        // 恢复的任务追加到末尾，尽量不打乱用户已经排好的顺序。
        state.tasks.push({ ...task, order: state.tasks.length });
        return task;
      }),
    purge: (id) =>
      transaction((state) => {
        const index = state.trash.findIndex((entry) => entry.id === id);
        if (index < 0) return false;
        state.trash.splice(index, 1);
        return true;
      }),
    clearTrash: () =>
      transaction((state) => {
        const count = state.trash.length;
        state.trash = [];
        return count;
      }),
  };
}
