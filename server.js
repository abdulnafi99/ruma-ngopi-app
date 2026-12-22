const path = require("path");
const express = require("express");
const pushHandler = require("./api/push");

const app = express();
const PORT = Number(process.env.PORT) || 3000;
const HOST = "0.0.0.0";
const ROOT = __dirname;

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

// Mount existing Vercel serverless function as an Express route
app.all("/api/push", (req, res) => {
  Promise.resolve(pushHandler(req, res)).catch((err) => {
    console.error("push handler error:", err);
    if (!res.headersSent) res.status(500).json({ error: "server-error" });
  });
});

// Service worker must not be aggressively cached (matches vercel.json)
app.get("/sw.js", (_req, res) => {
  res.setHeader("Cache-Control", "no-cache");
  res.sendFile(path.join(ROOT, "sw.js"));
});

// Rewrite /admin -> /admin.html (matches vercel.json)
app.get(["/admin", "/admin/"], (_req, res) => {
  res.sendFile(path.join(ROOT, "admin.html"));
});

// Serve only public frontend assets (avoid exposing server/config files)
const PUBLIC_FILES = [
  "index.html",
  "admin.html",
  "menu.js",
  "shop.js",
  "firebase-config.js",
  "firebase-sync.js",
  "firebase-media.js",
  "manifest.webmanifest",
];

for (const file of PUBLIC_FILES) {
  app.get(`/${file}`, (_req, res) => {
    res.sendFile(path.join(ROOT, file));
  });
}

app.use("/icons", express.static(path.join(ROOT, "icons")));

app.get("/", (_req, res) => {
  res.sendFile(path.join(ROOT, "index.html"));
});

app.use((_req, res) => {
  res.status(404).send("Not Found");
});

app.listen(PORT, HOST, () => {
  console.log(`RumaNgopi server running at http://${HOST}:${PORT}`);
});
