// Starts the render image and draws a few tiles with it: the libraries load, EGL works, URLs in a style are fetched, and every output format is encoded.
// It does not compare the look of the tiles.
//   docker build -t kazamap-render render/ && node render/test/smoke.mjs [image]
// Needs Docker and Node (standard library only). The container fetches from this process, so the machine must be reachable from containers.

import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { createServer } from "node:http"
import { inflateSync } from "node:zlib"

const image = process.argv[2] ?? "kazamap-render"
const docker = (...args) => execFileSync("docker", args, { encoding: "utf8" }).trim()

// A square over the eastern half of the world, so that western tiles come out empty
const geojson = JSON.stringify({
    type: "Feature",
    properties: {},
    geometry: { type: "Polygon", coordinates: [[[0, -80], [180, -80], [180, 80], [0, 80], [0, -80]]] },
})
let fetched = 0
const origin = createServer((req, res) => {
    if (req.url !== "/east.geojson") { res.writeHead(404).end(); return }
    fetched++
    res.writeHead(200, { "Content-Type": "application/geo+json" }).end(geojson)
})
await new Promise((resolve, reject) => origin.once("error", reject).listen(0, "0.0.0.0", resolve))

const style = {
    version: 8,
    sources: { east: { type: "geojson", data: `http://host.docker.internal:${origin.address().port}/east.geojson` } },
    layers: [{ id: "east", type: "fill", source: "east", paint: { "fill-color": "#ff0000" } }],
}

/** Chunks of a PNG by name (IDAT joined). */
const pngChunks = png => {
    assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a", "PNG signature")
    const chunks = {}
    for (let at = 8; at < png.length;) {
        const length = png.readUInt32BE(at)
        const name = png.toString("latin1", at + 4, at + 8)
        chunks[name] = Buffer.concat([chunks[name] ?? Buffer.alloc(0), png.subarray(at + 8, at + 8 + length)])
        at += length + 12
    }
    return chunks
}

/** Checks the size and the color type, and that the pixel data has the length they give. */
const checkPng = (png, side, colorType) => {
    const { IHDR, IDAT, IEND } = pngChunks(png)
    assert.deepEqual([IHDR.readUInt32BE(0), IHDR.readUInt32BE(4), IHDR[8], IHDR[9]], [side, side, 8, colorType], "width, height, bit depth, color type")
    assert.equal(inflateSync(IDAT).length, side * (1 + side * (colorType === 6 ? 4 : 1)), "length of the pixel data")
    assert.ok(IEND, "IEND")
}

const checkWebp = webp => {
    assert.equal(webp.toString("latin1", 0, 4) + webp.toString("latin1", 8, 12), "RIFFWEBP", "WebP signature")
}

const CASES = [
    { name: "PNG", tile: { z: 1, x: 1, y: 0 }, type: "image/png", empty: "0", check: b => checkPng(b, 256, 6) },
    { name: "PNG at 2x", tile: { z: 1, x: 1, y: 0, ratio: 2 }, type: "image/png", empty: "0", check: b => checkPng(b, 512, 6) },
    { name: "PNG with 16 colors", tile: { z: 1, x: 1, y: 0, colors: 16 }, type: "image/png", empty: "0", check: b => checkPng(b, 256, 3) },
    { name: "WebP", tile: { z: 1, x: 1, y: 0, format: "webp" }, type: "image/webp", empty: "0", check: checkWebp },
    { name: "zoom 0", tile: { z: 0, x: 0, y: 0 }, type: "image/png", empty: "0", check: b => checkPng(b, 256, 6) },
    { name: "nothing to draw", tile: { z: 3, x: 1, y: 3 }, type: "image/png", empty: "1", check: b => checkPng(b, 256, 6) },
]

const container = docker("run", "-d", "--add-host", "host.docker.internal:host-gateway", "-p", "127.0.0.1::3040", image)
try {
    const base = `http://${docker("port", container, "3040/tcp").split("\n")[0]}`
    for (let i = 0; ; i++) {
        const ok = await fetch(`${base}/health`).then(r => r.ok, () => false)
        if (ok) { break }
        assert.ok(i < 60, "the worker did not start")
        await new Promise(r => setTimeout(r, 500))
    }
    for (const { name, tile, type, empty, check } of CASES) {
        const res = await fetch(`${base}/render`, {
            method: "POST",
            body: JSON.stringify({ style_key: "smoke", style, ...tile }),
            signal: AbortSignal.timeout(60_000),
        })
        const body = Buffer.from(await res.arrayBuffer())
        assert.equal(res.status, 200, `${name}: ${res.status} ${body.toString("utf8", 0, 500)}`)
        assert.equal(res.headers.get("content-type"), type, `${name}: Content-Type`)
        assert.equal(res.headers.get("x-render-empty"), empty, `${name}: X-Render-Empty`)
        check(body)
        console.log(`ok  ${name} (${body.length} bytes)`)
    }
    assert.ok(fetched > 0, "the GeoJSON of the style was not fetched")
} catch (e) {
    console.error(docker("logs", container))
    throw e
} finally {
    docker("rm", "-f", container)
    origin.close()
}
