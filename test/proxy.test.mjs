import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { once } from "node:events";

const listen = (server) =>
  new Promise((r) => server.listen(0, "127.0.0.1", () => r(server.address().port)));

// Dummy upstream that records requests and echoes its id.
function startUpstream(id) {
  const received = [];
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      received.push({ url: req.url, body: Buffer.concat(chunks).toString(), headers: req.headers });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id }));
    });
  });
  return listen(server).then((port) => ({ server, received, port }));
}

// Grab a free port then release it, for use as a proxy listen port.
async function freePort() {
  const s = createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
}

async function post(port, payload) {
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  return { status: res.status, json: await res.json() };
}

async function waitReady(port, tries = 50) {
  for (let i = 0; i < tries; i++) {
    try {
      await fetch(`http://127.0.0.1:${port}/v1/models`);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`proxy on :${port} never came up`);
}

function chat(text) {
  return { model: "m", messages: [{ role: "user", content: text }] };
}

function spawnProxy(listenPort, upPort, suffix = "", env = {}) {
  return spawn("node", ["llm-proxy.js"], {
    env: {
      ...process.env,
      ENDPOINTS: `${listenPort}:127.0.0.1:${upPort}${suffix}`,
      TZ: "UTC",
      ...env,
    },
    stdio: "inherit",
  });
}

test("ENDPOINTS routes each listen port to its host:port and injects date", async () => {
  const upA = await startUpstream("A");
  const upB = await startUpstream("B");
  const listenA = await freePort();
  const listenB = await freePort();

  const proxy = spawn("node", ["llm-proxy.js"], {
    env: {
      ...process.env,
      ENDPOINTS: `${listenA}:127.0.0.1:${upA.port},${listenB}:127.0.0.1:${upB.port}`,
      TZ: "UTC",
    },
    stdio: "inherit",
  });

  try {
    await waitReady(listenA);
    await waitReady(listenB);

    // waitReady's /v1/models probe is forwarded and recorded; discard it so the
    // counts below reflect only the chat requests.
    upA.received.length = 0;
    upB.received.length = 0;

    const rA = await post(listenA, chat("hello A"));
    const rB = await post(listenB, chat("hello B"));

    assert.equal(rA.json.id, "A");
    assert.equal(rB.json.id, "B");
    assert.equal(upA.received.length, 1);
    assert.equal(upB.received.length, 1);

    const sentToA = JSON.parse(upA.received[0].body);
    const userMsg = sentToA.messages.at(-1).content;
    assert.match(userMsg, /^Current date and time: /);
    assert.match(userMsg, /hello A$/);
  } finally {
    proxy.kill();
    await once(proxy, "exit");
    await new Promise((r) => upA.server.close(r));
    await new Promise((r) => upB.server.close(r));
  }
});

test("API_KEY overrides the Authorization header sent upstream", async () => {
  const up = await startUpstream("k");
  const listenPort = await freePort();

  const proxy = spawnProxy(listenPort, up.port, "", { API_KEY: "secret-key" });

  try {
    await waitReady(listenPort);
    up.received.length = 0; // discard waitReady's /v1/models probe

    await fetch(`http://127.0.0.1:${listenPort}/v1/chat/completions`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer client-wrong" },
      body: JSON.stringify(chat("hi")),
    });

    assert.equal(up.received.length, 1);
    assert.equal(up.received[0].headers.authorization, "Bearer secret-key");
  } finally {
    proxy.kill();
    await once(proxy, "exit");
    await new Promise((r) => up.server.close(r));
  }
});

test("day mode appends a date to every user message and replays byte-identically", async () => {
  const up = await startUpstream("d");
  const listenPort = await freePort();

  const proxy = spawnProxy(listenPort, up.port, ":day");

  try {
    await waitReady(listenPort);
    up.received.length = 0;

    const turn1 = { model: "m", messages: [
      { role: "user", content: "one" },
      { role: "assistant", content: "mid" },
      { role: "user", content: "two" },
    ] };
    await post(listenPort, turn1);

    // Turn 2: the client resends its RAW history; the proxy must reproduce
    // turn 1's stamped messages byte-identically (cache-prefix safe).
    await post(listenPort, { model: "m", messages: [
      ...turn1.messages,
      { role: "assistant", content: "answer" },
      { role: "user", content: "three" },
    ] });

    assert.equal(up.received.length, 2);
    const m1 = JSON.parse(up.received[0].body).messages;
    const m2 = JSON.parse(up.received[1].body).messages;

    assert.match(m1[0].content, /^one\n\nCurrent date: /);
    assert.match(m1[2].content, /^two\n\nCurrent date: /);
    assert.equal(m1[1].content, "mid"); // assistant messages untouched
    assert.match(m2[4].content, /^three\n\nCurrent date: /);
    assert.deepEqual(m2.slice(0, 3), m1); // replayed without divergence

    // No time component: the stamp is stable all day.
    assert.doesNotMatch(m1[0].content, /\d{1,2}:\d{2}/);
  } finally {
    proxy.kill();
    await once(proxy, "exit");
    await new Promise((r) => up.server.close(r));
  }
});

test("day mode appends the date as a text block for array content", async () => {
  const up = await startUpstream("c");
  const listenPort = await freePort();

  const proxy = spawnProxy(listenPort, up.port, ":day");

  try {
    await waitReady(listenPort);
    up.received.length = 0;

    await post(listenPort, { model: "m", messages: [
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ] });

    assert.equal(up.received.length, 1);
    const content = JSON.parse(up.received[0].body).messages[0].content;
    assert.deepEqual(content[0], { type: "text", text: "hello" }); // appended, not prepended
    assert.match(content.at(-1).text, /^Current date: /);
  } finally {
    proxy.kill();
    await once(proxy, "exit");
    await new Promise((r) => up.server.close(r));
  }
});

test("off mode forwards the chat body byte-for-byte", async () => {
  const up = await startUpstream("o");
  const listenPort = await freePort();

  const proxy = spawnProxy(listenPort, up.port, ":off");

  try {
    await waitReady(listenPort);
    up.received.length = 0;

    const payload = chat("hi");
    await post(listenPort, payload);

    assert.equal(up.received.length, 1);
    assert.equal(up.received[0].body, JSON.stringify(payload));
  } finally {
    proxy.kill();
    await once(proxy, "exit");
    await new Promise((r) => up.server.close(r));
  }
});

for (const [name, value] of [
  ["unset", ""],
  ["missing the port", "28080:localhost"],
  ["an unknown mode", "28080:localhost:8080:weekly"],
]) {
  test(`exits with usage message when ENDPOINTS is ${name}`, async () => {
    const proxy = spawn("node", ["llm-proxy.js"], {
      env: { ...process.env, ENDPOINTS: value },
      stdio: ["ignore", "ignore", "pipe"],
    });

    let stderr = "";
    proxy.stderr.on("data", (c) => (stderr += c));

    const [code] = await once(proxy, "exit");
    assert.equal(code, 1);
    assert.match(stderr, /Set ENDPOINTS/);
  });
}
