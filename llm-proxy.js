import { createServer, request } from "http";
const { ENDPOINTS = "", API_KEY, TZ = "UTC" } = process.env;

const fmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "long", year: "numeric", month: "long",
  day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false,
  timeZoneName: "short",
});

const fmtDay = new Intl.DateTimeFormat("en-CA", {
  timeZone: TZ, weekday: "long", year: "numeric", month: "long", day: "numeric",
});

const MODES = new Set(["time", "day", "off"]);

// Cache-safe injection: append a date-only stamp to every user message. The
// text is deterministic within a day, so a resent history replays byte-
// identically and a prompt-cache prefix tree keeps matching the whole past.
const appendDay = (messages) => {
  const stamp = `\n\nCurrent date: ${fmtDay.format(new Date())}`;
  let changed = false;
  for (const m of messages) {
    if (m.role !== "user") continue;
    if (typeof m.content === "string") { m.content += stamp; changed = true; }
    else if (Array.isArray(m.content)) { m.content.push({ type: "text", text: stamp.trim() }); changed = true; }
  }
  return changed;
};

const makeHandler = (host, port, mode) => (req, res) => {
  const chunks = [];
  req.on("data", c => chunks.push(c));
  req.on("end", () => {
    let body = Buffer.concat(chunks);
    try {
      const payload = JSON.parse(body);
      const messages = payload.messages;
      let changed = false;
      if (Array.isArray(messages) && mode !== "off") {
        if (mode === "day") {
          changed = appendDay(messages);
        } else {
          const msg = messages.findLast?.(m => m.role === "user");
          if (msg) {
            const prefix = `Current date and time: ${fmt.format(new Date())}\n\n`;
            if (typeof msg.content === "string") { msg.content = prefix + msg.content; changed = true; }
            else if (Array.isArray(msg.content)) { msg.content.unshift({ type: "text", text: prefix }); changed = true; }
          }
        }
      }
      if (changed) body = Buffer.from(JSON.stringify(payload));
    } catch {}

    const headers = { ...req.headers, host: `${host}:${port}`, "content-length": body.length };
    delete headers["transfer-encoding"];
    if (API_KEY) headers["authorization"] = `Bearer ${API_KEY}`;

    const upstream = request(`http://${host}:${port}${req.url}`,
      { method: req.method, headers, agent: false },
      r => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });

    upstream.on("error", e => { console.error(e.message); if (!res.headersSent) res.writeHead(502).end(); });
    res.on("close", () => { if (!res.writableEnded) upstream.destroy(); });
    upstream.end(body);
  });
};

const endpoints = ENDPOINTS.split(",").map(s => s.trim()).filter(Boolean).map(e => {
  const [listen, host, port, mode = "time"] = e.split(":").map(s => s.trim());
  return { listen: Number(listen), host, port: Number(port), mode };
});

const invalid = ({ listen, host, port, mode }) =>
  !Number.isInteger(listen) || !host || !Number.isInteger(port) || !MODES.has(mode);
if (!endpoints.length || endpoints.some(invalid)) {
  console.error('Set ENDPOINTS to comma-separated listen:host:port[:mode] entries (mode: time|day|off), e.g. ENDPOINTS="28080:localhost:8080,28001:spark:8001,28002:basalt:8080:day"');
  process.exit(1);
}

for (const { listen, host, port, mode } of endpoints)
  createServer(makeHandler(host, port, mode)).listen(listen, () => console.log(`:${listen} → ${host}:${port} [${mode}]`));
