// Starts the game: main.js by its content hash (build.json), so a cache that
// kept an older one can't pair it with this build's game.
//
// An Isolated Web App serves every file from its signed web bundle, whose
// version is the app's own: the names carry no hash there, and the bundle's
// entries are the plain paths. Its CSP also refuses inline script, which is
// why this lives in a file of its own rather than in index.html.
const bundled = location.protocol === "isolated-app:";
if (bundled) {
    await import("./main.js");
} else {
    const files = await fetch("build.json", { cache: "no-store" }).then((r) => r.json()).catch(() => ({}));
    await import(files["main.js"] ? `./main.js?v=${files["main.js"]}` : "./main.js");
}
