// One-time setup: approve calendar access and write the three GOOGLE_OAUTH_*
// variables to .env.local. See "Booking calendar" in README.md.
//
//   node scripts/google-calendar-auth.mjs ~/Downloads/client_secret_XXX.json
//
// Run it again if Google ever reports `invalid_grant`.

import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";

const OWNER = "codegang0077@gmail.com";
const ENV_FILE = new URL("../.env.local", import.meta.url);
const SCOPES = [
  "https://www.googleapis.com/auth/calendar.events",
  "https://www.googleapis.com/auth/calendar.freebusy",
];

const file = process.argv[2];
if (!file) {
  console.error("Usage: node scripts/google-calendar-auth.mjs <client_secret.json>");
  process.exit(1);
}
const client = JSON.parse(await readFile(file, "utf8")).installed;
if (!client) {
  console.error('That is not a "Desktop app" OAuth client. Create one of that type.');
  process.exit(1);
}

const state = randomBytes(16).toString("hex");
const server = createServer();
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const redirect = `http://127.0.0.1:${server.address().port}`;

const url = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
  client_id: client.client_id,
  redirect_uri: redirect,
  response_type: "code",
  scope: SCOPES.join(" "),
  access_type: "offline",
  prompt: "consent",
  login_hint: OWNER,
  state,
})}`;
console.log(`Approve access as ${OWNER} in the browser. If it did not open:\n\n${url}\n`);
if (process.platform === "darwin") execFile("open", [url]);

const code = await new Promise((resolve, reject) => {
  server.on("request", (req, res) => {
    const q = new URL(req.url, redirect).searchParams;
    if (q.get("state") !== state) return res.writeHead(404).end();
    res.end("Done. You can close this tab and go back to the terminal.");
    if (q.get("code")) resolve(q.get("code"));
    else reject(new Error(`Google said: ${q.get("error")}`));
  });
});
server.close();
server.closeAllConnections();

const res = await fetch("https://oauth2.googleapis.com/token", {
  method: "POST",
  body: new URLSearchParams({
    client_id: client.client_id,
    client_secret: client.client_secret,
    code,
    grant_type: "authorization_code",
    redirect_uri: redirect,
  }),
});
const token = await res.json();
if (!res.ok || !token.refresh_token) {
  throw new Error(`No refresh token: ${token.error ?? "none returned"}`);
}
for (const scope of SCOPES) {
  if (!token.scope.split(" ").includes(scope)) {
    throw new Error("Tick every calendar checkbox on the approval screen, then run this again.");
  }
}

// Confirm the API is on and that it is the right person's calendar.
const check = await fetch(
  "https://www.googleapis.com/calendar/v3/calendars/primary/events?maxResults=1",
  { headers: { Authorization: `Bearer ${token.access_token}` } }
);
const calendar = await check.json();
if (!check.ok) throw new Error(`Calendar API: ${calendar.error?.message}`);

const vars = {
  GOOGLE_OAUTH_CLIENT_ID: client.client_id,
  GOOGLE_OAUTH_CLIENT_SECRET: client.client_secret,
  GOOGLE_OAUTH_REFRESH_TOKEN: token.refresh_token,
};
const existing = await readFile(ENV_FILE, "utf8").catch((e) => {
  if (e.code === "ENOENT") return "";
  throw e;
});
const kept = existing.split("\n").filter((l) => !(l.split("=")[0].trim() in vars));
const lines = Object.entries(vars).map(([k, v]) => `${k}=${v}`);
await writeFile(ENV_FILE, `${[...kept, ...lines].join("\n").trim()}\n`, { mode: 0o600 });
await chmod(ENV_FILE, 0o600);

console.log(`Connected to the calendar "${calendar.summary}".`);
if (calendar.summary !== OWNER) {
  console.log(`Expected ${OWNER}. If that is the wrong account, run this again.`);
}
console.log("Saved to .env.local. Add the same three variables in your hosting settings.");
