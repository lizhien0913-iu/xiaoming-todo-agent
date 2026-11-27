import { useEffect, useRef, useState } from "react";
import type { Task, TrashEntry, Fields, CardAction } from "../shared/tasks.ts";
type Editor = { task?: Task; parent?: Task };
type SortMode = "manual" | "date" | "priority";
type Props = {
  items: Task[];
  trash: TrashEntry[];
  today: string;
  busy: boolean;
  onAction: (text: string, card: CardAction) => void;
  onRefresh: () => void;
  onRestore: (id: string) => void;
  onPurge: (id: string) => void;
  onClearTrash: () => void;
  onMove: (ids: string[]) => void;
  // 刚完成的任务 id，用于高亮一次正向反馈。
  celebrated?: string;
};
const filters = ["待办", "逾期", "已完成", "全部", "垃圾箱"] as const;
const sorts = [
  ["manual", "手动"],
  ["date", "按日期"],
  ["priority", "按优先级"],
] as const;
const priorityRank: Record<string, number> = { 高: 0, 中: 1, 低: 2 };
// 日期说成人话，和聊天里保持一致：今天 / 明天 / 11月30日。
function sayDay(due: string, today: string) {
  const diff = Math.round(
    (Date.parse(`${due}T00:00:00`) - Date.parse(`${today}T00:00:00`)) / 86400000,
  );
  const named: Record<number, string> = {
    0: "今天",
    1: "明天",
    2: "后天",
    3: "大后天",
    [-1]: "昨天",
  };
  if (named[diff]) return named[diff];
  return due.slice(5).replace("-", "月") + "日";
}
export function Board({
  items,
  trash,
  today,
  busy,
  onAction,
  onRefresh,
  onRestore,
  onPurge,
  onClearTrash,
  onMove,
  celebrated,
}: Props) {
  const [filter, setFilter] = useState<string>("待办"),
    [search, setSearch] = useState(""),
    [dateFilter, setDateFilter] = useState(""),
    [sort, setSort] = useState<SortMode>("manual"),
    [editor, setEditor] = useState<Editor | null>(null),
    [dragged, setDragged] = useState<string | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    if (editor) {
      dialog.current?.querySelector("form")?.reset();
      dialog.current?.showModal();
    }
  }, [editor]);
  const inTrash = filter === "垃圾箱";
  // 逾期：日期已过，或者就是今天但设定的钟点已经过了（没写时间的今天任务不算逾期）。
  const overdue = (item: Task) => {
    if (!item.due || item.done) return false;
    if (item.due < today) return true;
    if (item.due > today) return false;
    const now = new Date();
    const nowClock = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    return !!item.time && item.time < nowClock;
  };
  const keyword = search.trim().toLowerCase();
  const itemsInView = items.filter((item) =>
    filter === "已完成" ? item.done : filter === "全部" || filter === "逾期" || !item.done,
  );
  const matches = itemsInView.filter(
    (item) =>
      (filter !== "逾期" || overdue(item)) &&
      (!dateFilter || (filter === "已完成" ? item.completedDay : item.due) === dateFilter) &&
      (!keyword || item.title.toLowerCase().includes(keyword)),
  );
  // 搜索时也把父任务一起带出来，保证子任务不会丢失「所属任务」这条线索。
  const visible = new Map(matches.map((item) => [item.id, item]));
  for (const item of matches) {
    const parent = item.parentId ? items.find((task) => task.id === item.parentId) : undefined;
    if (parent && !visible.has(parent.id)) visible.set(parent.id, parent);
  }
  const list = [...visible.values()];
  const sortTasks = (left: Task, right: Task) => {
    if (sort === "date")
      return (
        (left.due ?? "9999").localeCompare(right.due ?? "9999") ||
        (left.time ?? "99").localeCompare(right.time ?? "99") ||
        priorityRank[left.priority ?? "低"] - priorityRank[right.priority ?? "低"] ||
        (left.order ?? 0) - (right.order ?? 0)
      );
    if (sort === "priority")
      return (
        priorityRank[left.priority ?? "低"] - priorityRank[right.priority ?? "低"] ||
        (left.due ?? "9999").localeCompare(right.due ?? "9999") ||
        (left.order ?? 0) - (right.order ?? 0)
      );
    // 手动排序：父任务在前，子任务跟随父任务。
    return (left.parentId ?? left.id).localeCompare(right.parentId ?? right.id) === 0
      ? Number(!!left.parentId) - Number(!!right.parentId) || (left.order ?? 0) - (right.order ?? 0)
      : (left.order ?? 0) - (right.order ?? 0);
  };
  // 「待办」视图里把最急的排前面：逾期 → 今天 → 按日期，其余视图保持用户选的排序。
  // 今天有时间且已经过点的，也算逾期，和卡片上的红标签保持一致。
  const urgency = (item: Task) =>
    item.done
      ? 3
      : item.due && (item.due < today || (item.due === today && overdue(item)))
        ? 0
        : item.due === today
          ? 1
          : 2;
  // 「逾期」视图固定按紧急程度排；其余视图按用户选的排序方式（默认手动）来排，
  // 这样「手动」在待办视图里也能用，不会被紧急程度覆盖掉用户自己拖的顺序。
  const pendingView = filter === "逾期";
  const urgentTasks = [...list].sort(
    (left, right) =>
      urgency(left) - urgency(right) ||
      Number(!!left.parentId) - Number(!!right.parentId) ||
      (left.due ?? "9999").localeCompare(right.due ?? "9999") ||
      (left.time ?? "99").localeCompare(right.time ?? "99") ||
      (left.order ?? 0) - (right.order ?? 0),
  );
  const displayed = pendingView ? urgentTasks : [...list].sort(sortTasks);
  const trashList = trash
    .filter((entry) => entry.title.toLowerCase().includes(keyword))
    .sort((left, right) => right.deletedAt - left.deletedAt);
  const groups = new Map<string, Task[]>();
  for (const item of displayed) {
    const root = item.parentId || item.id;
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(item);
  }
  // 拖动只在手动排序、无搜索/日期筛选、且是「全部」或「待办」视图时开启。
  const canDrag =
    sort === "manual" &&
    !keyword &&
    !dateFilter &&
    (filter === "全部" || filter === "待办");
  function drop(target: Task) {
    if (!dragged || dragged === target.id || target.parentId) return;
    const ids = [...new Set(groups.keys())];
    const from = ids.indexOf(dragged),
      to = ids.indexOf(target.id);
    if (from < 0 || to < 0) return;
    ids.splice(to, 0, ...ids.splice(from, 1));
    onMove(ids);
  }
  return (
    <section className="panel board" aria-labelledby="board-title">
      <div className="panehead">
        <div>
          <span className="eyebrow">TASK BOARD</span>
          <h2 id="board-title">任务清单</h2>
        </div>
        <button className="primary" disabled={busy} onClick={() => setEditor({})}>
          ＋ 新建任务
        </button>
      </div>
      <div className="boardtools">
        <input
          type="search"
          placeholder="搜索任务名称…"
          aria-label="搜索任务"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
        <div className="filters">
          {filters.map((name) => (
            <button key={name} aria-pressed={filter === name} onClick={() => setFilter(name)}>
              {name}
            </button>
          ))}
        </div>
        <div
          className="filters dates"
          style={{ display: inTrash ? "none" : undefined }}
          role="group"
          aria-label="按截止日期筛选"
        >
          <button aria-pressed={!dateFilter} onClick={() => setDateFilter("")}>
            不限日期
          </button>
          <button aria-pressed={dateFilter === today} onClick={() => setDateFilter(today)}>
            今天
          </button>
          <input
            type="date"
            className="dateselect"
            aria-label="按指定日期查看"
            value={dateFilter}
            onChange={(event) => setDateFilter(event.target.value)}
          />
          <select
            className="sortselect"
            aria-label="排序方式"
            value={sort}
            onChange={(event) => setSort(event.target.value as SortMode)}
          >
            {sorts.map(([mode, name]) => (
              <option key={mode} value={mode}>
                {name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <div className="rows">
        {inTrash ? (
          trashList.length === 0 ? (
            <div className="empty">
              <strong>垃圾箱是空的</strong>
              <p>删除的任务会先放到这里，3 天内都能恢复。</p>
            </div>
          ) : (
            trashList.map((entry) => (
              <article key={entry.id} className="task trash">
                <div className="taskbody">
                  <strong>{entry.title}</strong>
                  <div className="badges">
                    {entry.due && (
                      <span>
                        {sayDay(entry.due, today)} · {entry.due}
                      </span>
                    )}
                    <span className={`prio ${entry.priority ?? "低"}`}>
                      {entry.priority ?? "低"}优先
                    </span>
                    <span>工作量{entry.effort ?? "小"}</span>
                    <span>
                      删除于{" "}
                      {new Date(entry.deletedAt).toLocaleString("zh-CN", {
                        month: "2-digit",
                        day: "2-digit",
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </div>
                  <div className="rowactions">
                    <button disabled={busy} onClick={() => onRestore(entry.id)}>
                      恢复
                    </button>
                    <button
                      disabled={busy}
                      onClick={() => {
                        if (!window.confirm(`彻底删除「${entry.title}」？此操作不可恢复。`)) return;
                        onPurge(entry.id);
                      }}
                    >
                      彻底删除
                    </button>
                  </div>
                </div>
              </article>
            ))
          )
        ) : displayed.length === 0 ? (
          <div className="empty">
            <strong>{items.length ? "此视图没有匹配项" : "清单准备好了"}</strong>
            <p>
              {items.length ? "试试其他筛选条件或搜索词。" : "说出第一件想做的事，或点右上角新建。"}
            </p>
          </div>
        ) : (
          [...groups].map(([root, group]) => {
            const parent = items.find((item) => item.id === root);
            const showContext =
              group.some((item) => item.parentId) && !group.some((item) => item.id === root);
            const head = group.find((item) => !item.parentId);
            return (
              <section
                className={`task-group${celebrated && group.some((item) => item.id === celebrated) ? " celebrated" : ""}`}
                key={root}
                draggable={canDrag && !!head}
                onDragStart={() => head && setDragged(head.id)}
                onDragEnd={() => setDragged(null)}
                onDragOver={(event) => canDrag && head && event.preventDefault()}
                onDrop={() => head && drop(head)}
                data-dragging={dragged === head?.id || undefined}
              >
                {showContext && (
                  <div className="parent-context">所属任务 · {parent?.title ?? "原主任务"}</div>
                )}
                {[
                  ...group.filter((item) => !item.parentId),
                  ...group.filter((item) => item.parentId),
                ].map((item) => (
                  <article
                    key={item.id}
                    className={`task ${item.parentId ? "branch" : ""} ${item.done ? "finished" : ""} ${celebrated === item.id ? "pop" : ""} ${
                      // 还没做的事一眼看出轻重缓急：逾期 > 今天到期 > 其他。
                      overdue(item) ? "overdue" : !item.done && item.due === today ? "duetoday" : ""
                    }`}
                  >
                    <button
                      className="check"
                      aria-label={(item.done ? "重新打开" : "完成") + item.title}
                      disabled={busy}
                      onClick={() =>
                        onAction(`${item.done ? "重新打开" : "完成"}「${item.title}」`, {
                          kind: "edit",
                          id: item.id,
                          snapshot: JSON.stringify(item),
                          changes: { done: !item.done },
                        })
                      }
                    >
                      {item.done ? "✓" : ""}
                    </button>
                    <div className="taskbody">
                      {item.parentId && (
                        <small>
                          子任务 ·{" "}
                          {items.find((parent) => parent.id === item.parentId)?.title ?? "原主任务"}
                        </small>
                      )}
                      <div className="titlerow">
                        {canDrag && item.id === head?.id && (
                          <span className="grip" aria-hidden="true">
                            ⠿
                          </span>
                        )}
                        <strong>{item.title}</strong>
                      </div>
                      {item.remark && <p className="remark">{item.remark}</p>}
                      <div className="badges">
                        {overdue(item) && <span className="state late">已逾期</span>}
                        {!item.done && item.due === today && !overdue(item) && (
                          <span className="state today">{item.time ? `${item.time} 做` : "今天做"}</span>
                        )}
                        {/* 日期始终显示：今天只写「今天」并带上钟点，其他日期写相对说法 + 完整日期。 */}
                        {item.due && (
                          <span className={overdue(item) ? "late" : ""}>
                            {item.due === today
                              ? `今天${item.time ? " " + item.time : ""}`
                              : `${sayDay(item.due, today)} · ${item.due}`}
                          </span>
                        )}
                        <span className={`prio ${item.priority ?? "低"}`}>
                          {item.priority ?? "低"}优先
                        </span>
                        <span>工作量{item.effort ?? "小"}</span>
                      </div>
                      <div className="rowactions">
                        <button disabled={busy} onClick={() => setEditor({ task: item })}>
                          编辑
                        </button>
                        {!item.parentId && !item.done && (
                          <button disabled={busy} onClick={() => setEditor({ parent: item })}>
                            ＋ 子任务
                          </button>
                        )}
                        <button
                          disabled={busy}
                          onClick={() => {
                            const hasChildren = items.some((task) => task.parentId === item.id);
                            const tip = hasChildren ? "（含其子任务将一并删除）" : "";
                            if (!window.confirm(`确定删除「${item.title}」吗？${tip}`)) return;
                            onAction(`删除「${item.title}」`, {
                              kind: "delete",
                              id: item.id,
                              snapshot: JSON.stringify(item),
                            });
                          }}
                        >
                          删除
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </section>
            );
          })
        )}
      </div>
      <footer>
        {inTrash ? (
          trashList.length === 0 ? (
            `垃圾箱 0 项 · 保留 3 天`
          ) : (
            <>
              <span>垃圾箱 {trashList.length} 项 · 保留 3 天</span>
              <button
                disabled={busy}
                onClick={() => {
                  if (
                    !window.confirm(
                      `清空垃圾箱，彻底删除这 ${trashList.length} 项？此操作不可恢复。`,
                    )
                  )
                    return;
                  onClearTrash();
                }}
              >
                清空垃圾箱
              </button>
            </>
          )
        ) : (
          <>
            <span>
              显示 {displayed.length} / {items.length} 项
              {canDrag && <em className="hint">拖动卡片可调整顺序</em>}
            </span>
            <button onClick={onRefresh}>刷新清单</button>
          </>
        )}
      </footer>
      {editor && (
        <dialog ref={dialog} onCancel={() => setEditor(null)} onClose={() => setEditor(null)}>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              const form = new FormData(event.currentTarget);
              const values: Fields = {
                title: String(form.get("title")).trim(),
                priority: (form.get("priority") || null) as Fields["priority"],
                effort: (form.get("effort") || null) as Fields["effort"],
                due: String(form.get("due") || "") || null,
                time: String(form.get("time") || "") || null,
                remark: String(form.get("remark") || "").trim() || null,
              };
              if (!values.title) return;
              // 今天的时间已经过了就不让保存，直接说明原因，避免记下一个已经失效的时间。
              if (values.due === today && values.time) {
                const clock = new Date();
                const nowClock = `${String(clock.getHours()).padStart(2, "0")}:${String(
                  clock.getMinutes(),
                ).padStart(2, "0")}`;
                if (values.time < nowClock) {
                  window.alert(`今天 ${values.time} 已经过了，请改成现在之后的时间。`);
                  return;
                }
              }
              const original = editor.task;
              if (original)
                onAction(`编辑「${original.title}」`, {
                  kind: "edit",
                  id: original.id,
                  snapshot: JSON.stringify(original),
                  changes: values,
                });
              else
                onAction(`新增「${values.title}」`, {
                  kind: "add",
                  fields: { ...values, ...(editor.parent ? { parentId: editor.parent.id } : {}) },
                });
              setEditor(null);
            }}
          >
            <span className="eyebrow">TASK DETAILS</span>
            <h2>{editor.task ? "编辑任务" : editor.parent ? "添加子任务" : "新建任务"}</h2>
            {editor.parent && <p>所属任务：{editor.parent.title}</p>}
            <label>
              任务名称
              <input
                name="title"
                required
                autoFocus
                maxLength={200}
                pattern=".*\S.*"
                defaultValue={editor.task?.title}
                placeholder="想完成什么？"
              />
            </label>
            <label>
              备注（可选）
              <textarea
                name="remark"
                rows={2}
                maxLength={500}
                defaultValue={editor.task?.remark ?? ""}
                placeholder="补充说明，例如地点、联系人、要求"
              />
            </label>
            <label>
              截止日期
              <input
                type="date"
                required
                name="due"
                min={editor.task ? undefined : today}
                defaultValue={editor.task?.due ?? today}
              />
            </label>
            <label>
              具体时间（可选）
              <input
                type="time"
                name="time"
                step={60}
                defaultValue={editor.task?.time ?? ""}
                // 只对今天生效：新建任务默认今天，编辑时如果日期是今天也限制不能选已过去的时间。
                min={
                  (editor.task?.due ?? today) === today
                    ? `${String(new Date().getHours()).padStart(2, "0")}:${String(
                        new Date().getMinutes(),
                      ).padStart(2, "0")}`
                    : undefined
                }
              />
            </label>
            <div className="pair">
              {(["priority", "effort"] as const).map((key) => (
                <label key={key}>
                  {key === "priority" ? "优先级" : "工作量"}
                  <select
                    name={key}
                    defaultValue={
                      editor.task ? (editor.task[key] ?? "") : key === "priority" ? "低" : "小"
                    }
                  >
                    <option value="">未指定</option>
                    {(key === "priority" ? ["高", "中", "低"] : ["小", "中", "大"]).map((value) => (
                      <option key={value}>{value}</option>
                    ))}
                  </select>
                </label>
              ))}
            </div>
            <div className="dialogactions">
              <button type="button" onClick={() => setEditor(null)}>
                取消
              </button>
              <button className="primary" disabled={busy}>
                保存
              </button>
            </div>
          </form>
        </dialog>
      )}
    </section>
  );
}
