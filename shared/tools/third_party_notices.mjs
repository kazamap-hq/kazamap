// Builds the third-party notices (THIRD_PARTY_NOTICES.txt) shipped with the distribution.
//
// From the paths of modules the bundler actually included, it finds the npm packages and lists each package's LICENSE and NOTICE text.
// Only what went into the bundle is listed, not everything in package-lock.json (what was dropped unused is not distributed).
// Notices for things outside npm (the Debian and Alpine base images, GDAL, DuckDB extensions, fonts) are hand-written in SECTIONS below.
//
// It lives in shared because the Docker builders of api, tile-server and webui all have /shared,
// so each build can call it with the same relative path (../shared/tools/).
//
//   esbuild (bin/build.sh of api and tile-server): pass --metafile first, then
//     node ../shared/tools/third_party_notices.mjs --metafile dist/meta.json --target api --out dist/THIRD_PARTY_NOTICES.txt [--package <dir> ...]
//   vite (webui): a plugin in vite.config.ts calls ThirdPartyNotices directly

import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

// Overrides for packages whose package.json statement is missing or wrong, set to the result of checking (always give the reason). Shared with bin/license_inventory.mjs
export const LICENSE_OVERRIDES = {
    // The README's "License" section says MIT (package.json has no license)
    "combine-errors": "MIT",
    // Upstream zaach/jsonlint is MIT. The fork's package.json has no license
    "@mapbox/jsonlint-lines-primitives": "MIT",
    // Misspelling of "BDS-3-Clause". The LICENSE is BSD-3-Clause
    "splaytree-ts": "BSD-3-Clause",
    // Old form licenses: [{ type: "BSD" }]. Read from the number of clauses in the LICENSE
    "arc": "BSD-2-Clause",
    "@mapbox/sphericalmercator": "BSD-3-Clause",
}

export const NormalizeLicense = (lic) => {
    if (!lic) return null
    if (typeof lic === "string") return lic
    // Old forms ({ type } or [{ type }])
    const list = Array.isArray(lic) ? lic : [lic]
    return list.map(l => l.type ?? l).join(" OR ")
}

// LICENSE, LICENCE, COPYING, NOTICE (Apache-2.0 requires carrying NOTICE too). LICENSE-MIT, LICENSE.md and the like are picked up as well.
// Notices for other people's code inside a package (monaco-editor's ThirdPartyNotices.txt, arc's GDAL-LICENSE.md) are also picked up
const LICENSE_FILE = /^((licen[cs]e|copying|notice)([-._].*)?|third[-_]?party[-_]?(notices?|licen[cs]es?)(\.(md|txt))?|.+[-_]licen[cs]e(\.(md|txt))?)$/i

// Which license to distribute under when several are offered
const LICENSE_CHOICES = {
    "(EDL-1.0 OR EPL-1.0)": "EDL-1.0",
    "(MPL-2.0 OR Apache-2.0)": "Apache-2.0",
}

// Notices for things outside npm. TARGETS says which ones go in each target
const SECTIONS = {
    "debian-base": `The container image is based on the official Docker image "node:24-bookworm-slim"
(Debian GNU/Linux "bookworm"). Node.js is distributed under the MIT License
(https://github.com/nodejs/node/blob/main/LICENSE). The Debian packages in the
image are distributed under their own licenses, some of which are GPL/LGPL; the
license of each package is in /usr/share/doc/<package>/copyright inside the
image. The corresponding source code is available from the Debian project:
  https://sources.debian.org/
  https://snapshot.debian.org/ (exact versions)`,

    "debian-gdal": `The api image additionally installs the Debian package "gdal-bin" (GDAL 3.6,
MIT License) and its dependencies from the Debian "bookworm" repository. Some
of these dependencies are licensed under the GPL or LGPL, for example
libpoppler (GPL-2/GPL-3), libx265 (GPL-2+), libmariadb (GPL-2/LGPL),
libspatialite (MPL/GPL/LGPL), libde265 and libheif (LGPL-3+). kazamap runs
gdalinfo / gdal_translate as separate programs and does not link to them.
These packages are distributed unmodified; their licenses are in
/usr/share/doc/<package>/copyright and their source code is available from
https://sources.debian.org/ and https://snapshot.debian.org/.`,

    "alpine-nginx": `The container image is based on the official Docker image "nginx:1.27-alpine".
nginx is distributed under the 2-clause BSD License (https://nginx.org/LICENSE).
The Alpine Linux packages in the image are distributed under their own licenses,
some of which are GPL (for example BusyBox, GPL-2.0). The corresponding source
code is available from the Alpine Linux project:
  https://gitlab.alpinelinux.org/alpine/aports
  https://github.com/nginxinc/docker-nginx`,

    "duckdb-extensions": `DuckDB extensions (spatial, excel and others) are bundled as the official,
signed binaries downloaded unmodified from https://extensions.duckdb.org.
DuckDB and its extensions are distributed under the MIT License
(Copyright Stichting DuckDB Foundation).
  https://github.com/duckdb/duckdb
  https://github.com/duckdb/duckdb-spatial
  https://github.com/duckdb/duckdb-excel

The spatial extension statically links the following libraries:
  - GEOS, GNU Lesser General Public License v2.1 (LGPL-2.1-only)
      https://libgeos.org/  source: https://github.com/libgeos/geos
  - GDAL, MIT License       https://gdal.org/
  - PROJ, MIT License       https://proj.org/
  - SQLite, public domain   https://sqlite.org/
  - Expat, MIT License; zlib, zlib License; OpenSSL, Apache-2.0
    (and libcurl, curl License, outside the WebAssembly builds)
The exact versions and build recipes are in vcpkg.json and vcpkg_ports/ of the
duckdb-spatial repository at the tag matching the bundled DuckDB version. To
use a modified GEOS, rebuild the spatial extension from that source and replace
the extension file; kazamap loads it as a separate file.`,

    "fonts": `Map label glyphs (/fonts) are generated from the following fonts, licensed
under the SIL Open Font License, Version 1.1. The license text is served at
/fonts/OFL.txt.
  - Noto Sans (Regular, Bold): the glyphs packaged by the OpenMapTiles fonts
    project, v2.0. Copyright 2012 Google Inc. All Rights Reserved.
      https://github.com/openmaptiles/fonts
  - Noto Sans CJK (when a region pack that uses it is included):
    (c) 2014-2021 Adobe (http://www.adobe.com/).
      https://github.com/notofonts/noto-cjk`,
}

const TARGETS = {
    "api": ["debian-base", "debian-gdal", "duckdb-extensions"],
    "tile-server": ["debian-base"],
    "webui": ["alpine-nginx", "duckdb-extensions", "fonts"],
}

const SELF = ["kazamap-shared", "kazamap-plugin-api"]

// Root of the repository (in a Docker builder, /shared/tools/../.. = /; each Dockerfile puts LICENSE and NOTICE at /)
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..")

// Text attached to MIT packages that have no LICENSE file (the copyright holder is the author in package.json)
const MIT_TEXT = `Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.`

// Text attached to EDL-1.0 packages that have no LICENSE file (@turf/jsts; the content is BSD-3-Clause)
const EDL_TEXT = `Eclipse Distribution License - v 1.0

Copyright (c) 2007, Eclipse Foundation, Inc. and its licensors.

All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

  * Redistributions of source code must retain the above copyright notice,
    this list of conditions and the following disclaimer.
  * Redistributions in binary form must reproduce the above copyright notice,
    this list of conditions and the following disclaimer in the documentation
    and/or other materials provided with the distribution.
  * Neither the name of the Eclipse Foundation, Inc. nor the names of its
    contributors may be used to endorse or promote products derived from this
    software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS"
AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE
IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT OWNER OR CONTRIBUTORS BE LIABLE
FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL
DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR
SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER
CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY,
OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.`

const authorOf = (a) => typeof a === "string" ? a : a?.name

// The package directory from the last node_modules segment (also @scope/name)
const packageDirOf = (file) => {
    const parts = file.split(/[\\/]/)
    const i = parts.lastIndexOf("node_modules")
    if (i < 0 || i + 1 >= parts.length) return null
    const n = parts[i + 1].startsWith("@") ? 2 : 1
    return parts.slice(0, i + 1 + n).join("/")
}

const readPackage = (dir) => {
    const json = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"))
    const files = readdirSync(dir).filter(f => LICENSE_FILE.test(f)).sort()
    const repo = typeof json.repository === "string" ? json.repository : json.repository?.url
    return {
        name: json.name,
        version: json.version,
        license: LICENSE_OVERRIDES[json.name] ?? NormalizeLicense(json.license ?? json.licenses) ?? "(not stated)",
        url: json.homepage ?? repo,
        author: authorOf(json.author),
        texts: files.map(f => ({ file: f, text: readFileSync(path.join(dir, f), "utf8").trim() })),
    }
}

/**
 * Builds the notice text from the paths of modules in the bundle (absolute or relative to cwd; vite virtual modules and queries are ignored).
 * packageDirs are packages shipped outside the bundle (such as node_modules/@duckdb of api).
 * missing in the result lists packages whose LICENSE text was not found (MIT gets the standard text, Apache-2.0 points to the text at the end).
 */
export const ThirdPartyNotices = ({ moduleIds, packageDirs = [], target, cwd = process.cwd(), product = "kazamap" }) => {
    const dirs = new Set(packageDirs.map(d => path.resolve(cwd, d)))
    for (const id of moduleIds) {
        if (id.startsWith("\0")) continue
        const dir = packageDirOf(path.resolve(cwd, id.replace(/[?#].*$/, "")))
        if (dir) dirs.add(dir)
    }
    const pkgs = new Map()
    for (const dir of dirs) {
        if (!existsSync(path.join(dir, "package.json"))) continue
        const pkg = readPackage(dir)
        // kazamap itself (file: references; libraries from other repositories such as kazamap-draw are listed under their own license)
        if (SELF.includes(pkg.name)) continue
        pkgs.set(`${pkg.name}@${pkg.version}`, pkg)
    }
    const list = [...pkgs.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version))
    const sections = (TARGETS[target] ?? []).map(k => SECTIONS[k])
    const rule = "-".repeat(78)

    const read = (f) => existsSync(path.join(ROOT, f)) ? readFileSync(path.join(ROOT, f), "utf8").trim() : null
    const apache = read("LICENSE")
    const out = [
        `THIRD-PARTY SOFTWARE NOTICES (${product} ${target})`,
        "",
        read("NOTICE") ?? "kazamap is licensed under the Apache License, Version 2.0.",
        "",
        "This file lists the third-party software distributed with this component and",
        "their license notices. It is generated at build time from the modules actually",
        "included in the bundle. The full text of the Apache License, Version 2.0 is at",
        "the end of this file.",
        "",
    ]
    if (sections.length) {
        out.push("=".repeat(78), "Software outside npm", "=".repeat(78), "")
        for (const s of sections) out.push(s, "", rule, "")
    }
    out.push("=".repeat(78), `npm packages (${list.length})`, "=".repeat(78), "")
    for (const p of list) out.push(`  ${p.name}@${p.version}  ${p.license}`)
    out.push("")
    for (const p of list) {
        const chosen = LICENSE_CHOICES[p.license] ?? p.license
        out.push(rule, `${p.name}@${p.version}`, `License: ${p.license}${chosen === p.license ? "" : ` (distributed under ${chosen})`}`)
        if (p.url) out.push(`URL: ${p.url}`)
        out.push("")
        if (!p.texts.length) {
            if (chosen === "MIT") out.push(`Copyright (c) ${p.author ?? `the ${p.name} authors`}`, "", MIT_TEXT, "")
            else if (chosen === "Apache-2.0") out.push("(No license file is included in the package. Licensed under the Apache License, Version 2.0; see the end of this file.)", "")
            else if (chosen === "EDL-1.0") out.push(EDL_TEXT, "")
            else out.push("(No license file is included in the package. See the License field above.)", "")
        }
        for (const t of p.texts) out.push(`--- ${t.file} ---`, t.text, "")
    }
    if (apache) out.push("=".repeat(78), "Apache License, Version 2.0", "=".repeat(78), "", apache, "")
    return { text: out.join("\n"), count: list.length, missing: list.filter(p => !p.texts.length).map(p => `${p.name}@${p.version}`) }
}

// CLI (called from an esbuild build)
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const args = process.argv.slice(2)
    const opt = (name) => args[args.indexOf(name) + 1]
    const all = (name) => args.flatMap((a, i) => a === name ? [args[i + 1]] : [])
    const meta = JSON.parse(readFileSync(opt("--metafile"), "utf8"))
    // The keys of inputs in esbuild's metafile are paths relative to cwd
    const { text, count, missing } = ThirdPartyNotices({ moduleIds: Object.keys(meta.inputs), packageDirs: all("--package"), target: opt("--target") })
    writeFileSync(opt("--out"), text)
    console.info(`[notices] ${opt("--out")}: ${count} packages`)
    if (missing.length) console.warn(`[notices] no license file: ${missing.join(", ")}`)
}
