const byId = id => document.getElementById(id);
const report = byId("report");
const periodFields = { day: ["date"], month: ["month"], year: ["year"], custom: ["start", "end"] };
const dimensions = { host: "域名", process: "软件", node: "节点", policy: "策略组" };
let pending;

function fmt(bytes) {
  const units = ["B", "KB", "MB", "GB", "TB", "PB"];
  let index = 0;
  while (bytes >= 1024 && index < units.length - 1) {
    bytes /= 1024;
    index++;
  }
  return bytes.toFixed(index === 0 ? 0 : 2) + " " + units[index];
}

function share(bytes, total) {
  return "占总流量 " + (total ? (bytes / total * 100).toFixed(1) : "0") + "%";
}

async function getJson(url, signal) {
  const response = await fetch(url, { signal });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "无法读取流量统计。");
  return result;
}

function showStatus(message, isError = false) {
  const status = byId("status");
  status.hidden = !message;
  status.textContent = message;
  status.dataset.error = isError;
}

async function initializeDates() {
  let latest = new Date().toLocaleDateString("sv-SE");
  try {
    const { dates } = await getJson("/api/dates");
    if (dates.length) {
      latest = dates[0];
      const earliest = dates.at(-1);
      byId("coverage").textContent = "已有记录 " + (earliest === latest ? latest : earliest + " 至 " + latest);
    } else {
      byId("coverage").textContent = "暂无历史记录";
    }
  } catch {
    byId("coverage").textContent = "暂时无法读取历史记录范围";
  }
  byId("date").value ||= latest;
  byId("month").value ||= latest.slice(0, 7);
  byId("year").value ||= Number(latest.slice(0, 4));
  byId("start").value ||= latest.slice(0, 7) + "-01";
  byId("end").value ||= latest;
}

const selected = id => byId(id).querySelector('[aria-pressed="true"]').dataset.value;

async function load() {
  pending?.abort();
  report.removeAttribute("aria-busy");
  const period = selected("period");
  const fields = periodFields[period].map(byId);
  if (fields.some(field => !field.validity.valid)) {
    report.hidden = true;
    showStatus("请选择有效的日期、月份或年份。", true);
    return;
  }
  if (period === "custom" && byId("start").value > byId("end").value) {
    report.hidden = true;
    showStatus("开始日期不能晚于结束日期。", true);
    return;
  }
  const top = byId("top");
  if (!top.reportValidity()) return;

  const request = new AbortController();
  pending = request;
  report.setAttribute("aria-busy", "true");
  showStatus(report.hidden ? "正在读取流量统计…" : "");
  const dim = selected("dim");
  const query = new URLSearchParams({ period, dim, proxied: selected("proxied"), top: top.value || 30 });
  for (const field of fields) query.set(field.id, field.value);

  try {
    const data = await getJson("/api/top?" + query, request.signal);
    if (request.signal.aborted) return;
    render(data, dim);
    report.hidden = false;
    showStatus("");
  } catch (error) {
    if (!request.signal.aborted) {
      showStatus(error instanceof TypeError ? "无法连接 ProxyTrace，请检查程序是否仍在运行。" : error.message, true);
    }
  } finally {
    if (pending === request) {
      pending = undefined;
      report.removeAttribute("aria-busy");
    }
  }
}

function render({ start, end, summary, rows, trend }, dim) {
  const { download, upload, proxied_total: proxy, direct_total: direct, hosts } = summary;
  const total = download + upload;
  byId("range").textContent = start === end ? start : start + " 至 " + end;
  byId("total").textContent = fmt(total);
  byId("directions").textContent = "下行 " + fmt(download) + " · 上行 " + fmt(upload);
  byId("proxy-total").textContent = fmt(proxy);
  byId("proxy-share").textContent = share(proxy, total);
  byId("direct-total").textContent = fmt(direct);
  byId("direct-share").textContent = share(direct, total);
  byId("hosts").textContent = hosts + " 个";
  renderTrend(trend);
  byId("dimension").textContent = dimensions[dim];
  byId("ranking-table").hidden = !rows.length;
  byId("empty").hidden = !!rows.length;

  const max = rows[0]?.total || 1;
  byId("rows").replaceChildren(...rows.map((item, index) => renderRow(item, index, max, dim)));
}

function renderTrend({ unit, start, end, sparse, points }) {
  const plot = byId("trend-plot");
  const scroll = byId("trend-scroll");
  const detail = byId("trend-detail");
  const dateRange = start === end ? start : start + " 至 " + end;
  byId("trend-range").textContent = dateRange + (unit === "month" ? " · 按月" : " · 按日") +
    (sparse ? " · 仅显示有记录的月份" : "");
  const max = points.reduce((largest, [, proxy, direct]) => Math.max(largest, proxy + direct), 0);
  scroll.hidden = !max;
  if (!max) {
    plot.replaceChildren();
    detail.textContent = "这段时间暂无流量记录。";
    return;
  }

  detail.textContent = "最高 " + fmt(max) + " · 选择柱形可查看用量";
  plot.replaceChildren(...points.map(([date, proxy, direct]) => {
    const total = proxy + direct;
    const label = date + " · 合计 " + fmt(total) + " · 代理 " + fmt(proxy) + " · 直连 " + fmt(direct);
    const column = document.createElement("button");
    column.type = "button";
    column.className = "trend-column";
    column.title = label;
    column.setAttribute("aria-label", label);
    const track = document.createElement("span");
    track.className = "trend-track";
    for (const [name, bytes] of [["trend-proxy", proxy], ["trend-direct", direct]]) {
      const bar = document.createElement("span");
      bar.className = name;
      bar.style.height = (bytes / max * 100) + "%";
      track.append(bar);
    }
    const mark = document.createElement("span");
    mark.textContent = date.slice(start.slice(0, 4) === end.slice(0, 4) ? 5 : 0);
    column.append(track, mark);
    const showPoint = () => { detail.textContent = label; };
    column.addEventListener("focus", showPoint);
    column.addEventListener("click", showPoint);
    return column;
  }));
}

function renderRow(item, index, max, dim) {
  const row = document.createElement("tr");
  row.insertCell().textContent = index + 1;
  const key = row.insertCell();
  key.className = "key";
  key.textContent = key.title = item.key;

  const barCell = row.insertCell();
  barCell.className = "bar-cell";
  const bar = document.createElement("div");
  bar.className = "bar";
  bar.setAttribute("aria-hidden", "true");
  const fill = document.createElement("span");
  fill.style.width = (item.total / max * 100) + "%";
  bar.append(fill);
  barCell.append(bar);

  for (const field of ["download", "upload", "total"]) {
    const cell = row.insertCell();
    cell.className = field === "total" ? "number amount" : "number";
    cell.textContent = fmt(item[field]);
  }
  const exit = row.insertCell();
  if (dim !== "node") {
    const node = document.createElement("span");
    node.className = "node";
    node.textContent = node.title = item.node;
    const tag = document.createElement("span");
    const isProxy = item.proxied_bytes > 0 && item.proxied_bytes >= item.direct_bytes;
    tag.className = isProxy ? "tag proxy" : "tag direct";
    tag.textContent = isProxy ? "代理" : "直连";
    exit.append(node, tag);
  }
  return row;
}

for (const id of ["period", "dim", "proxied"]) {
  const buttons = byId(id).querySelectorAll("button");
  buttons.forEach(button => button.addEventListener("click", () => {
    buttons.forEach(option => option.setAttribute("aria-pressed", String(option === button)));
    if (id === "period") {
      document.querySelectorAll("[data-period]").forEach(fields => {
        fields.hidden = fields.dataset.period !== button.dataset.value;
      });
    }
    load();
  }));
}
for (const id of [...Object.values(periodFields).flat(), "top"]) {
  byId(id).addEventListener("change", load);
}

byId("stop").addEventListener("click", async () => {
  if (!confirm("确定要停止采集并退出程序吗？\n停止后将不再记录流量，网页也会失效。")) return;
  try {
    await getJson("/api/shutdown");
    byId("stopped").showModal();
  } catch {
    showStatus("停止请求失败，请检查 ProxyTrace 是否仍在运行。", true);
  }
});

initializeDates().then(load);
