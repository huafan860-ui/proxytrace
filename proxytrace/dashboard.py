"""本地网页面板：http.server 提供单页 HTML + JSON 接口，从 SQLite 只读查询。

可独立运行（python run.py dashboard），也可由 app 模式调用（带停止回调）。
"""

import calendar
import datetime
import json
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlparse, parse_qs

from .config import load_config, resolve_db_path
from .storage import Storage

WEB_DIR = Path(__file__).with_name("dashboard_web")
WEB_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/index.html": ("index.html", "text/html; charset=utf-8"),
    "/dashboard.css": ("dashboard.css", "text/css; charset=utf-8"),
    "/dashboard.js": ("dashboard.js", "text/javascript; charset=utf-8"),
    "/mascot-hero.webp": ("mascot-hero.webp", "image/webp"),
    "/mascot-empty.webp": ("mascot-empty.webp", "image/webp"),
}


def _parse_date(value):
    try:
        date = datetime.date.fromisoformat(value)
        if date.isoformat() == value:
            return date
    except ValueError:
        pass
    raise ValueError("请输入有效日期（YYYY-MM-DD）。")


def _date_range(query):
    """返回包含首尾的 ISO 日期，可直接查询已有的每日记录。"""
    today = datetime.date.today()
    period = query.get("period", ["day"])[0]
    if period == "day":
        start = end = _parse_date(query.get("date", [today.isoformat()])[0] or today.isoformat())
    elif period == "month":
        month = query.get("month", [today.isoformat()[:7]])[0]
        start = _parse_date(month + "-01")
        end = start.replace(day=calendar.monthrange(start.year, start.month)[1])
    elif period == "year":
        year = query.get("year", [str(today.year)])[0]
        if not year.isascii() or not year.isdecimal() or len(year) > 4 or int(year) == 0:
            raise ValueError("请输入 1 至 9999 之间的年份。")
        start, end = datetime.date(int(year), 1, 1), datetime.date(int(year), 12, 31)
    elif period == "custom":
        start = _parse_date(query.get("start", [""])[0])
        end = _parse_date(query.get("end", [""])[0])
        if start > end:
            raise ValueError("开始日期不能晚于结束日期。")
    else:
        raise ValueError("不支持的统计周期。")
    return start.isoformat(), end.isoformat()


def _traffic_trend(storage, start, end, period):
    first, last = map(datetime.date.fromisoformat, (start, end))
    if period == "day":
        first = datetime.date.fromordinal(max(1, last.toordinal() - 6))
    days = (last - first).days + 1
    monthly = period == "year" or days > 62
    points = {key: (proxy, direct) for key, proxy, direct in
              storage.query_trend(first.isoformat(), end, monthly=monthly)}
    sparse = False
    if monthly:
        month_from = (first.year - 1) * 12 + first.month - 1
        month_to = (last.year - 1) * 12 + last.month - 1
        sparse = month_to - month_from >= 120
        keys = points if sparse else (
            f"{month // 12 + 1:04d}-{month % 12 + 1:02d}"
            for month in range(month_from, month_to + 1)
        )
    else:
        keys = ((first + datetime.timedelta(days=i)).isoformat() for i in range(days))
    return {
        "unit": "month" if monthly else "day",
        "start": first.isoformat(),
        "end": end,
        "sparse": sparse,
        "points": [(key, *points.get(key, (0, 0))) for key in keys],
    }


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass  # 静默，避免刷屏

    def _send(self, body: bytes, ctype):
        self.send_response(200)
        self.send_header("Content-Type", ctype)
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _json(self, obj, status=200):
        body = json.dumps(obj, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        u = urlparse(self.path)
        db_path = self.server.db_path

        if u.path in WEB_FILES:
            name, content_type = WEB_FILES[u.path]
            self._send((WEB_DIR / name).read_bytes(), content_type)
            return

        if u.path == "/api/shutdown":
            self._json({"ok": True})
            cb = getattr(self.server, "on_shutdown", None)
            if cb:
                try:
                    cb()
                except Exception:
                    pass
            threading.Thread(target=self.server.shutdown, daemon=True).start()
            return

        if u.path == "/api/dates":
            st = Storage(db_path)
            try:
                self._json({"dates": st.available_dates()})
            finally:
                st.close()
            return

        if u.path == "/api/top":
            q = parse_qs(u.query, keep_blank_values=True)
            try:
                start, end = _date_range(q)
            except ValueError as exc:
                self._json({"error": str(exc)}, status=400)
                return
            dim = (q.get("dim") or ["host"])[0]
            try:
                top = int((q.get("top") or ["30"])[0])
            except ValueError:
                top = 30
            pr = (q.get("proxied") or ["all"])[0]
            proxied = True if pr == "1" else (False if pr == "0" else None)
            st = Storage(db_path)
            try:
                # 概览和排行共用同一个读取快照，避免采集线程写入时两处数字不一致。
                st.conn.execute("BEGIN")
                rows = st.query_top(start, end, dim=dim, top_n=top, proxied=proxied)
                summary = st.query_summary(start, end)
                trend = _traffic_trend(st, start, end, q.get("period", ["day"])[0])
            finally:
                st.close()
            self._json({"rows": rows, "summary": summary, "start": start, "end": end, "trend": trend})
            return

        self._json({"error": "not found"}, 404)


class TraceServer(ThreadingHTTPServer):
    daemon_threads = True
    # 关闭地址复用：Windows 上 SO_REUSEADDR 会让重复实例也能绑定同一端口而不报错，
    # 关掉后第二个实例 bind 会抛 OSError，从而被识别为「已在运行」。
    allow_reuse_address = False

    def __init__(self, addr, db_path, on_shutdown=None):
        super().__init__(addr, Handler)
        self.db_path = db_path
        self.on_shutdown = on_shutdown


def create_server(cfg, on_shutdown=None):
    """创建面板服务器；若端口被占用会抛 OSError（表示已有实例在运行）。"""
    db_path = resolve_db_path(cfg)
    port = int(cfg.get("dashboard_port", 8788))
    return TraceServer(("127.0.0.1", port), db_path, on_shutdown)


def run_server(server, open_browser=False):
    url = f"http://127.0.0.1:{server.server_address[1]}"
    print(f"[dashboard] 面板地址：{url}")
    if open_browser:
        threading.Timer(1.0, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n[dashboard] 正在停止……")
    finally:
        server.server_close()


def run(argv=None):
    cfg = load_config()
    server = create_server(cfg)
    run_server(server, open_browser=False)
