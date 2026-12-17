import { AutomaticTrace, Reader } from "./files.ts";
import { describe, detail, payload, esc, icon, raw, time } from "./detail.ts";
import { first, type Item, type Run } from "./model.ts";

const $ = <T extends HTMLElement = HTMLElement>(id: string) =>
  document.getElementById(id) as T;
const button = (id: string) => $<HTMLButtonElement>(id);
const runs = $<HTMLSelectElement>("runs"),
  list = $("list"),
  search = $<HTMLInputElement>("search"),
  fileInput = $<HTMLInputElement>("file");
const inspector = $("detail");
const picker = (
  window as Window & {
    showOpenFilePicker?: (opts: object) => Promise<FileSystemFileHandle[]>;
  }
).showOpenFilePicker;
const filters = ["All", "Voice", "Backend", "Tools", "State"];

const hosted =
  location.protocol === "http:" && location.hostname === "127.0.0.1";
let automatic = hosted ? new AutomaticTrace() : undefined;
let reader = new Reader(),
  name = "",
  handle: FileSystemFileHandle | undefined;
let run: Run | undefined,
  selected: Item | undefined,
  visible: Item[] = [];
let pinned = false,
  json = false,
  paused = false,
  retry = false;
let filter = "All",
  shown = 160,
  version = 0,
  busy = false;
let step = -1;
let rendered = "",
  runCount = 0;
const issue = (message = "") => {
  $("notice").hidden = !message;
  $("notice").textContent = message;
};
function mode() {
  const following = handle || automatic;
  const state = !following
    ? "Snapshot"
    : paused
      ? "Paused"
      : retry
        ? "Retrying"
        : automatic && !automatic.file
          ? "Waiting"
          : "Following";
  $("mode").textContent = state;
  $("mode").className = state;
  button("pause").hidden = !following;
  button("pause").innerHTML = paused
    ? icon("play") + "Resume"
    : icon("pause") + "Pause";
  button("reload").title = following
    ? "Read the selected file again"
    : "Select the updated file to refresh this snapshot";
  button("reload").innerHTML =
    icon("refresh") + (following ? "Reload" : "Reopen");
}
function applySelection() {
  const position = visible.findIndex((i) => i === selected);
  button("prev").disabled = position <= 0;
  button("next").disabled = position < 0 || position >= visible.length - 1;
  button("copy").disabled = !selected;
  button("latest").setAttribute("aria-pressed", String(!pinned));
  button("latest").innerHTML =
    icon("latest") + (!pinned ? "Tracking latest" : "Go to latest");
  for (const el of list.querySelectorAll<HTMLButtonElement>("[data-id]"))
    el.setAttribute(
      "aria-current",
      String(!!selected && el.dataset.id === String(selected.id)),
    );
  const key = JSON.stringify([run?.id, selected?.id, json, step]);
  const revision = key + ":" + selected?.rows.length;
  if (rendered === revision) return;
  const same = rendered.startsWith(key + ":");
  const scroll = same ? inspector.scrollTop : 0;
  const opened = same
    ? Array.from(inspector.querySelectorAll("details"), (el) => el.open)
    : [];
  inspector.innerHTML =
    selected && run
      ? detail(selected, run, json, step)
      : '<div class="empty">Select a timeline entry to inspect its details.</div>';
  inspector
    .querySelectorAll("details")
    .forEach((el, i) => (el.open = !!opened[i]));
  inspector.scrollTop = scroll;
  rendered = revision;
}
function draw(reveal = false) {
  const all = reader.timeline;
  const available = Array.from(all.runs.values());
  if (!pinned || !run) run = all.latest;
  if (available.length !== runCount) {
    runs.replaceChildren(
      ...available
        .reverse()
        .map((r) => new Option(time(r.start) + " · " + r.id.slice(0, 8), r.id)),
    );
    runCount = available.length;
  }
  if (run) runs.value = run.id;
  const items = run?.items ?? [];
  $("model").textContent = run
    ? (Array.from(run.models.values()).at(-1) ?? "")
    : "";
  $("mute").innerHTML =
    run?.muted == null
      ? ""
      : run.muted
        ? icon("mute") + "Muted"
        : icon("volume") + "Output on";
  $("mute").className = run?.muted ? "muted" : "";
  const total = (n: number, label: string) =>
    n + " " + label + (n === 1 ? "" : "s");
  $("counts").textContent = run
    ? [
        total(run.entries, "event"),
        total(
          items.filter(
            (i) =>
              i.kind === "Backend" && first(i).event !== "delegation.skipped",
          ).length,
          "delegation",
        ),
        total(items.filter((i) => i.kind === "Tools").length, "tool"),
      ].join("  ·  ")
    : "";
  $("stats").textContent = [
    total(all.runs.size, "run"),
    total(all.lines, "line"),
    all.skipped ? all.skipped + " invalid" : "",
    reader.partial ? "Waiting for line end" : "",
    run ? "Last event " + time(run.last) : "",
  ]
    .filter(Boolean)
    .join("   ·   ");
  const query = search.value.trim().toLowerCase();
  visible = items.filter(
    (item) =>
      (filter === "All" || item.kind === filter) &&
      (!query || JSON.stringify(raw(item)).toLowerCase().includes(query)),
  );
  $("size").textContent = String(visible.length);
  for (const b of $("filters").querySelectorAll("button"))
    b.setAttribute("aria-pressed", String(b.textContent === filter));
  if (!pinned) {
    step = -1;
    selected =
      run?.active && visible.includes(run.active) ? run.active : visible.at(-1);
  }
  if (!selected || !visible.includes(selected)) {
    step = -1;
    selected = visible.at(-1);
  }
  if (pinned && selected)
    shown = Math.max(shown, visible.length - visible.indexOf(selected));
  const start = Math.max(0, visible.length - shown);
  let html = start
    ? '<button id="older">Show earlier entries (' + start + ")</button>"
    : "";
  for (const item of visible.slice(start)) {
    const { title, short, badge } = describe(item),
      r = first(item);
    html += `<button class="item" data-id="${item.id}">${badge}<span class="snippet"><b>${esc(title)}</b><time>${time(r.time)}</time><span>${esc(short.slice(0, 220))}</span></span></button>`;
  }
  if (!visible.length)
    html =
      '<div class="empty">' +
      (items.length
        ? "No matches in this run."
        : all.skipped
          ? "No valid trace records. Choose a Workflows JSONL file."
          : "Waiting for trace events…") +
      "</div>";
  const oldTop = list.scrollTop,
    focus = (document.activeElement as HTMLElement)?.dataset.id;
  list.innerHTML = html;
  if (focus)
    list
      .querySelector<HTMLButtonElement>('[data-id="' + focus + '"]')
      ?.focus({ preventScroll: true });
  applySelection();
  if (!pinned) {
    list.scrollTop = list.scrollHeight;
    list
      .querySelector("[aria-current=true]")
      ?.scrollIntoView({ block: "nearest" });
  } else if (reveal)
    list
      .querySelector("[aria-current=true]")
      ?.scrollIntoView({ block: "nearest" });
  else list.scrollTop = oldTop;
}
function select(item: Item) {
  pinned = true;
  selected = item;
  step = item.rows.filter((r) => r.data.event === "backend.request").length - 1;
  if (!list.querySelector('[data-id="' + item.id + '"]')) {
    shown = Math.max(shown, visible.length - visible.indexOf(item));
    draw(true);
  } else {
    applySelection();
    list
      .querySelector("[aria-current=true]")
      ?.scrollIntoView({ block: "nearest" });
  }
}
function reset() {
  step = -1;
  selected = undefined;
  pinned = false;
  run = undefined;
  runCount = -1;
  search.value = "";
  filter = "All";
  shown = 160;
  rendered = "";
}
async function openFile(
  file: File,
  source?: FileSystemFileHandle,
  refresh = false,
) {
  const seq = ++version;
  const next = new Reader();
  try {
    await next.read(file, !!source);
    if (seq !== version) return;
    const prior =
      refresh && name === file.name && run
        ? next.timeline.runs.get(run.id)
        : undefined;
    if (prior && pinned) {
      run = prior;
      selected = prior.items.find((i) => i.id === selected?.id);
      runCount = -1;
      rendered = "";
    } else reset();
    automatic = undefined;
    if (hosted)
      $("source").textContent = "Manual file · Refresh for automatic discovery";
    reader = next;
    handle = source;
    name = file.name;
    retry = false;
    paused = false;
    $("filename").textContent = name;
    $("welcome").hidden = true;
    $("viewer").hidden =
      button("reload").hidden =
      button("open").hidden =
        false;
    issue();
    mode();
    draw(true);
  } catch {
    if (seq === version)
      issue("Could not read the file. Choose a readable local JSONL trace.");
  }
}
function showAutomatic(force = false) {
  if (!automatic) return;
  const current = automatic.file?.name ?? "";
  if (reader !== automatic.reader) {
    // A new day must not displace a pinned selection in the prior file.
    if (pinned && current !== name && name && !force) {
      issue(
        current
          ? "A new daily trace is available. Use Go to latest to switch."
          : "The trace was removed. Use Go to latest to wait for a new one.",
      );
      return;
    }
    const old = run;
    reader = automatic.reader;
    run =
      old && name === current ? reader.timeline.runs.get(old.id) : undefined;
    selected = run?.items.find((i) => i.id === selected?.id);
    runCount = -1;
    rendered = "";
    if (!run) {
      pinned = false;
      step = -1;
      selected = undefined;
    }
  }
  name = current;
  $("filename").textContent = current || "Waiting for the first trace";
  issue();
  draw(force);
}
async function poll(force = false) {
  if ((!handle && !automatic) || (paused && !force) || busy) return;
  const seq = version;
  busy = true;
  try {
    if (automatic) {
      const changed = await automatic.poll(force);
      if (seq !== version) return;
      if (changed || retry || force) {
        retry = false;
        mode();
        showAutomatic(force);
      }
      return;
    }
    if (!handle) return;
    const file = await handle.getFile();
    if (seq !== version || (paused && !force)) return;
    const old = reader.timeline;
    const changed = await reader.read(file, true, force);
    if (seq !== version) return;
    if (old !== reader.timeline) {
      run = run && reader.timeline.runs.get(run.id);
      selected = run?.items.find((i) => i.id === selected?.id);
      runCount = -1;
      rendered = "";
      if (!run) reset();
    }
    if (retry || force) {
      retry = false;
      issue();
      mode();
    }
    if (changed) draw(old !== reader.timeline);
  } catch {
    if (seq === version) {
      retry = true;
      mode();
      issue(
        automatic
          ? "Cannot reach the trace. Retrying automatically. Start npm run inspector if the voice CLI has stopped."
          : "Read interrupted. Retrying automatically. Reopen the file if it moved or access changed.",
      );
    }
  } finally {
    busy = false;
  }
}
let reopen = false;
function snapshot(refresh = false) {
  reopen = refresh;
  fileInput.value = "";
  fileInput.click();
}
async function choose() {
  if (!picker) return snapshot();
  try {
    const [source] = await picker.call(window, {
      multiple: false,
      types: [
        {
          description: "Daily traces",
          accept: { "text/plain": [".jsonl", ".ndjson", ".txt", ".json"] },
        },
      ],
    });
    await openFile(await source.getFile(), source);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return;
    issue("File following is unavailable. Choose a snapshot instead.");
    snapshot();
  }
}
fileInput.onchange = () => {
  const file = fileInput.files?.[0];
  if (file) void openFile(file, undefined, reopen);
};
button("choose").onclick = button("open").onclick = choose;
button("snapshot").hidden = !picker;
button("snapshot").onclick = () => snapshot();
button("reload").onclick = () =>
  handle || automatic ? poll(true) : snapshot(true);
button("pause").onclick = () => {
  paused = !paused;
  mode();
  if (!paused) void poll();
};
window.setInterval(() => void poll(), 1000);
document.ondragover = (e) => {
  e.preventDefault();
  $("drop").hidden = false;
};
document.ondragleave = (e) => {
  if (!e.relatedTarget) $("drop").hidden = true;
};
document.ondrop = (e) => {
  e.preventDefault();
  $("drop").hidden = true;
  const files = e.dataTransfer?.files;
  if (files?.length === 1) void openFile(files[0]);
  else issue("Drop one JSONL file at a time.");
};
runs.onchange = () => {
  step = -1;
  run = reader.timeline.runs.get(runs.value);
  pinned = true;
  selected = undefined;
  shown = 160;
  draw(true);
};
button("latest").onclick = () => {
  pinned = false;
  shown = 160;
  if (automatic) showAutomatic();
  else draw();
};
button("prev").onclick = () => {
  if (selected) select(visible[visible.indexOf(selected) - 1]);
};
button("next").onclick = () => {
  if (selected) select(visible[visible.indexOf(selected) + 1]);
};
list.onclick = (e) => {
  const b = (e.target as Element).closest("button");
  if (!b) return;
  if (b.id === "older") {
    const height = list.scrollHeight;
    shown += 160;
    pinned = true;
    draw();
    list.scrollTop += list.scrollHeight - height;
    return;
  }
  const item = visible.find((i) => String(i.id) === b.dataset.id);
  if (item) select(item);
};
inspector.onclick = (e) => {
  const target = (e.target as Element).closest<HTMLButtonElement>(
    "[data-step]",
  );
  if (target) {
    pinned = true;
    step = Number(target.dataset.step);
    applySelection();
    return;
  }
  const el = e.target as Element;
  const parent =
    el.closest("[data-session]") && selected
      ? run?.starts.get(selected.session)
      : el.closest("[data-parent]")
        ? selected?.parent
        : undefined;
  if (parent) {
    filter = "All";
    search.value = "";
    pinned = true;
    draw();
    select(parent);
  }
};
for (const f of filters) {
  const b = document.createElement("button");
  b.textContent = f;
  b.onclick = () => {
    filter = f;
    shown = 160;
    draw(true);
  };
  $("filters").append(b);
}
search.oninput = () => {
  shown = 160;
  draw(true);
};
for (const tab of ["json", "readable"])
  button(tab).onclick = () => {
    json = tab === "json";
    button("json").setAttribute("aria-pressed", String(json));
    button("readable").setAttribute("aria-pressed", String(!json));
    applySelection();
  };
button("copy").onclick = async () => {
  if (!selected) return;
  try {
    await navigator.clipboard.writeText(
      JSON.stringify(payload(selected, step), null, 2),
    );
    button("copy").textContent = "Copied";
    setTimeout(
      () => (button("copy").innerHTML = icon("copy") + "Copy JSON"),
      1500,
    );
  } catch {
    button("json").click();
    issue("Clipboard unavailable. Select the JSON to copy it manually.");
  }
};
button("prev").innerHTML = button("next").innerHTML = icon("arrow");
for (const id of ["choose", "open"])
  button(id).insertAdjacentHTML("afterbegin", icon("folder"));
button("copy").insertAdjacentHTML("afterbegin", icon("copy"));
button("readable").insertAdjacentHTML("afterbegin", icon("lines"));
button("json").insertAdjacentHTML("afterbegin", icon("json"));
document
  .querySelector(".search")!
  .insertAdjacentHTML("afterbegin", icon("search"));
$("privacy").insertAdjacentHTML("afterbegin", icon("lock"));
$("hint").textContent = picker
  ? "Choose a file to follow new lines automatically. Drops open as snapshots."
  : "This browser opens snapshots. Reopen the file to see changes.";
$("signal").innerHTML =
  '<svg viewBox="0 0 440 85" aria-hidden="true">' +
  Array.from({ length: 87 }, (_, i) => {
    const envelope = (c: number, w: number) => Math.exp(-(((i - c) / w) ** 2));
    const h =
      2 +
      Math.round(
        (envelope(24, 8) * 36 + envelope(45, 5) * 17 + envelope(62, 8) * 30) *
          (0.32 + 0.68 * Math.abs(Math.cos(i * 1.49))),
      );
    return `<path stroke="${i < 45 ? "#e7e7e7" : "#939393"}" opacity="${h < 5 ? 0.45 : 1}" stroke-width="2.8" stroke-linecap="round" d="M${5 + i * 5} ${42 - h}v${2 * h}"/>`;
  }).join("") +
  "</svg>";

if (automatic) {
  $("welcome").hidden = true;
  $("viewer").hidden = button("reload").hidden = button("open").hidden = false;
  $("source").textContent = "Local inspector · 127.0.0.1";
  mode();
  showAutomatic();
  void poll();
}
